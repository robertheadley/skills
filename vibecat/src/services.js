'use strict';

/**
 * VibeCat's native services.
 *
 * VibeCat owns the project development loop only. There is **no VibeCat-owned
 * daemon and no websocket server**: all ScriptCat and browser communication is
 * delegated to the official `sctl` daemon (see src/sctl.js and src/sync.js).
 * This module keeps installation discovery, the local build/watch lifecycle and
 * `doctor`, all of which are project-side concerns.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { APP_ROOT } = require('./constants');
const { resolveProject } = require('./project');
const { detectEnvironment, normalizePath } = require('./paths');
const { readState, writeState, removeState, listStates, stateDir } = require('./state');
const { bundleProject } = require('./build');
const { extractMetadata } = require('./metadata');
const sctl = require('./sctl');
const { resolveTargets, selectInstance } = require('./sync');
const { VibeCatError } = require('./errors');

function candidate(pathValue, source) {
  if (!pathValue) return null;
  const resolved = path.resolve(pathValue);
  if (!fs.existsSync(path.join(resolved, 'package.json'))) return null;
  try {
    const value = JSON.parse(fs.readFileSync(path.join(resolved, 'package.json'), 'utf8'));
    return { path: resolved, source, version: value.version || null, complete: fs.existsSync(path.join(resolved, 'bin', 'vibecat.js')) && fs.existsSync(path.join(resolved, 'src', 'services.js')) };
  } catch { return { path: resolved, source, version: null, complete: false }; }
}

function selectInstallation(homes) {
  const unique = Array.from(new Map(homes.filter(Boolean).map((item) => [item.path.toLowerCase(), item])).values());
  const selected = unique.find((item) => item.path === APP_ROOT) || unique.find((item) => item.complete) || null;
  const completeVersions = new Set(unique.filter((item) => item.complete).map((item) => item.version).filter(Boolean));
  const divergent = unique.length > 1 && (completeVersions.size > 1 || unique.some((item) => !item.complete));
  return { selected: selected ? { ...selected, active: true } : null, candidates: unique.map((item) => ({ ...item, active: Boolean(selected) && item.path === selected.path })), divergent };
}

function locateInstallation() {
  const homes = [
    candidate(APP_ROOT, 'repository'), candidate(process.env.VIBECAT_HOME, 'environment'),
    candidate(path.join(os.homedir(), '.vibecat'), 'user-home'),
    candidate(path.join(os.homedir(), '.hermes', 'skills', 'vibecat'), 'hermes-skills'),
    candidate(path.join(os.homedir(), '.codex', 'skills', 'vibecat'), 'codex-skills'),
    candidate(path.join(os.homedir(), '.gemini', 'antigravity', 'skills', 'vibecat'), 'antigravity-skills'),
  ];
  return selectInstallation(homes);
}

function processExists(pid) { try { process.kill(pid, 0); return true; } catch { return false; } }

function processCommandLine(pid) {
  try {
    if (process.platform === 'win32') {
      const spawned = spawnSync('powershell.exe', ['-NoProfile', '-Command', `(Get-CimInstance Win32_Process -Filter "ProcessId=${Number(pid)}" -ErrorAction SilentlyContinue).CommandLine`], { encoding: 'utf8', windowsHide: true });
      return spawned.status === 0 ? spawned.stdout.trim() : null;
    }
    try { return fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' '); } catch { /* fall through */ }
    const spawned = spawnSync('ps', ['-p', String(Number(pid)), '-o', 'command='], { encoding: 'utf8' });
    return spawned.status === 0 ? spawned.stdout.trim() : null;
  } catch { return null; }
}

/** Verify a recorded watcher PID really is the VibeCat watch worker for this project. */
function verifiedOwnedProcess(state, kind = 'watcher') {
  const pid = kind === 'watcher' ? state && state.watcherPid : null;
  if (!pid || !processExists(pid)) return null;
  const commandLine = processCommandLine(pid);
  if (!commandLine || !commandLine.includes('watch-worker.js') || !commandLine.includes(state.projectPath)) {
    throw new VibeCatError('PROCESS_OWNERSHIP_MISMATCH', `PID ${pid} exists but is not the recorded VibeCat ${kind}.`, {
      evidence: { pid, kind }, retryable: false,
      nextActions: ['Run `vibecat doctor --json` and inspect the stale state warning.'],
    });
  }
  return { pid, commandLine };
}

function resolveContext(projectInput, cwd = process.cwd()) {
  if (projectInput) return resolveProject(projectInput, { cwd });
  try { return resolveProject(cwd, { cwd }); } catch (error) {
    const active = listStates().filter((state) => state.projectPath && state.watcherPid);
    if (active.length === 1) return resolveProject(active[0].projectPath);
    throw error;
  }
}

/**
 * Lifecycle for one project. sctl owns the daemon; VibeCat only tracks its own
 * watcher. States: READY, RUNNING (daemon reachable), CONNECTED (ScriptCat
 * online), WATCHING, STOPPED, ERROR.
 */
async function statusProject(project) {
  const state = readState(project.projectPath) || null;
  const warnings = [];
  let watcherOwned = false;
  try { watcherOwned = Boolean(verifiedOwnedProcess(state, 'watcher')); } catch (error) { warnings.push(error.toJSON()); }

  let daemon = { daemonRunning: false };
  let instances = [];
  let browsers = [];
  try {
    const targets = await resolveTargets();
    instances = targets.scriptcatInstances;
    browsers = targets.browsers;
    daemon = targets.status;
  } catch (error) { warnings.push(error.toJSON()); }

  let lifecycle = 'READY';
  if (watcherOwned) lifecycle = 'WATCHING';
  else if (daemon.daemonRunning && daemon.scriptcatConnected) lifecycle = 'CONNECTED';
  else if (daemon.daemonRunning) lifecycle = 'RUNNING';
  else if (state && state.state === 'STOPPED') lifecycle = 'STOPPED';
  else if (state && state.watcherPid && !watcherOwned) { lifecycle = 'ERROR'; warnings.push({ code: 'STALE_PID', message: `Recorded watcher PID ${state.watcherPid} is not running.` }); }

  return { lifecycle, state, watcherOwned, daemon, instances, browsers, warnings };
}

async function startSession(project, options = {}) {
  const targets = await resolveTargets();
  if (!targets.status.daemonRunning) {
    throw new VibeCatError('SCTL_DAEMON_UNREACHABLE', 'The sctl daemon is not reachable; VibeCat does not start or restart a shared service.', {
      retryable: true,
      nextActions: [
        'Start it yourself: `sctl serve`, or `sctl service start` when the background service is installed.',
        'Use `sctl service install` to run it at login; VibeCat never starts, stops or restarts a shared service for you.',
      ],
    });
  }
  selectInstance(targets.scriptcatInstances, options.scriptcat, 'scriptcat');
  return statusProject(project);
}

/** Stop VibeCat-owned processes only. The shared sctl service is never touched. */
async function stopSession(project) {
  const state = readState(project.projectPath);
  const stopped = [];
  if (!state) return { stopped, shutDownSctlService: false, idempotent: true };
  const owned = verifiedOwnedProcess(state, 'watcher');
  if (owned) {
    process.kill(owned.pid, 'SIGTERM');
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline && processExists(owned.pid)) await new Promise((resolve) => setTimeout(resolve, 100));
    if (processExists(owned.pid)) throw new VibeCatError('PROCESS_STOP_TIMEOUT', `Owned watcher PID ${owned.pid} did not stop within 5 seconds.`, { evidence: { pid: owned.pid }, retryable: true });
    stopped.push({ kind: 'watcher', pid: owned.pid });
  }
  const preserved = { projectPath: project.projectPath, state: 'STOPPED', stoppedAt: new Date().toISOString(), outputFile: state.outputFile, installed: state.installed || null };
  removeState(project.projectPath); writeState(project.projectPath, preserved);
  return { stopped, shutDownSctlService: false, idempotent: stopped.length === 0 };
}

async function runDoctor(project) {
  const checks = [];
  const add = (name, status, observed, why, remediation, retryable = true) => checks.push({ name, status, observed, why, remediation, retryable });
  add('node-runtime', Number(process.versions.node.split('.')[0]) >= 20 ? 'PASS' : 'FAIL', process.version, 'VibeCat requires a maintained Node.js runtime.', 'Install Node.js 20 or newer.');
  add('installation', fs.existsSync(path.join(APP_ROOT, 'bin', 'vibecat.js')) ? 'PASS' : 'FAIL', APP_ROOT, 'The canonical CLI must be complete.', 'Repair or reinstall VibeCat.');
  add('platform', 'PASS', { platform: process.platform, shell: detectEnvironment() }, 'Path conversion is environment-sensitive.', 'No action required.', false);
  add('native-path-conversion', normalizePath(project.projectPath) === project.projectPath ? 'PASS' : 'WARN', { input: project.projectPath, normalized: normalizePath(project.projectPath) }, 'All tools must agree on the native project path.', 'Reuse the returned canonical projectPath in later commands.');
  const located = locateInstallation();
  add('duplicate-installations', located.divergent ? 'WARN' : 'PASS', { selected: located.selected, candidates: located.candidates.map((item) => item.path), divergent: located.divergent }, 'Divergent copies can cause agents to execute a stale CLI.', 'Use the selected installation from `vibecat locate --json` and remove obsolete copies explicitly.');
  add('project-path', fs.existsSync(project.projectPath) ? 'PASS' : 'FAIL', project.projectPath, 'The source project must exist.', 'Pass a valid absolute project path.');
  let writable = true; try { fs.accessSync(project.projectPath, fs.constants.W_OK); } catch { writable = false; }
  add('project-writable', writable ? 'PASS' : 'FAIL', { writable }, 'Build and configuration output require write access.', 'Grant the current user write access to the project.');
  add('entry-point', fs.existsSync(project.entryPoint) ? 'PASS' : 'FAIL', project.entryPoint, 'A source entry is required.', 'Configure `entry` or create src/main.ts.');
  const esbuild = require('esbuild'); const ts = require('typescript');
  add('typescript', project.typed && !ts.version ? 'FAIL' : 'PASS', { requested: project.typed, version: ts.version }, 'TypeScript projects need compiler diagnostics.', 'Run npm install in the VibeCat installation.');
  add('esbuild', esbuild.version ? 'PASS' : 'FAIL', { version: esbuild.version }, 'Module bundling requires esbuild.', 'Run npm install in the VibeCat installation.');
  const metadata = extractMetadata(fs.readFileSync(project.entryPoint, 'utf8'));
  add('metadata', metadata.valid || Boolean(project.config.metadata) ? 'PASS' : 'FAIL', { errors: metadata.errors }, 'ScriptCat requires a valid first metadata block.', 'Add valid @name/@namespace/@version metadata or configuration metadata.');

  // sctl is the sole ScriptCat and browser backend.
  const executable = sctl.resolveSctl();
  add('sctl-executable', executable ? 'PASS' : 'FAIL', executable || { searched: sctl.sctlCandidates().slice(0, 12) }, 'Every ScriptCat and browser operation is delegated to the official sctl CLI.', 'Install sctl (https://github.com/scriptscat/sctl) or set SCTL_BIN to its absolute path.', false);
  let daemon = { daemonRunning: false };
  let instances = [];
  let browsers = [];
  if (executable) {
    try { const targets = await resolveTargets(); daemon = targets.status; instances = targets.scriptcatInstances; browsers = targets.browsers; } catch (error) { daemon = { daemonRunning: false, error: error.code }; }
    const version = await sctl.version();
    add('sctl-version', version ? 'PASS' : 'WARN', version || { unknown: true }, 'Feature support (run/logs/service/scriptcats) depends on the installed sctl version.', 'Upgrade sctl if a needed command is missing.', false);
    add('sctl-features', 'PASS', {
      service: await sctl.supportsCommand('service'),
      scriptcats: await sctl.supportsCommand('scriptcats'),
      run: await sctl.supportsCommand('run'),
      logs: await sctl.supportsCommand('logs'),
    }, 'VibeCat feature-detects optional sctl commands instead of assuming them.', 'Upgrade sctl to gain run/logs/service/scriptcats.', false);
  }
  add('sctl-daemon', daemon.daemonRunning ? 'PASS' : 'WARN', daemon.daemonRunning ? { daemonVersion: daemon.daemonVersion } : { running: false }, 'The sctl daemon relays every command to ScriptCat and the browser.', 'Start it yourself with `sctl serve` or `sctl service start`; VibeCat never starts or restarts a shared service.');
  add('scriptcat-instance', daemon.scriptcatConnected ? 'PASS' : 'WARN', { instances: instances.map((item) => ({ name: item.name, online: item.online })) }, 'Delivering a userscript needs an online, paired ScriptCat instance.', 'Enable external access in ScriptCat and pair it with a code from `sctl connect`.');
  add('browser-instance', browsers.some((item) => item.online !== false) ? 'PASS' : 'WARN', { browsers: browsers.map((item) => ({ name: item.name, online: item.online })) }, 'Live inspection and execution verification need a paired sctl Browser instance.', 'Install/pair the sctl Browser extension (`sctl connect`).');
  const current = readState(project.projectPath);
  if (current && current.watcherPid) {
    try { verifiedOwnedProcess(current, 'watcher'); add('watcher', 'PASS', { watching: true }, 'The watcher rebuilds and delivers on every save.', 'No action required.', false); }
    catch (error) { add('watcher', 'WARN', error.toJSON(), 'A stale watcher PID makes lifecycle state unreliable.', 'Run `vibecat stop --json` to clean owned state.'); }
  } else add('watcher', 'WARN', { watching: false }, 'The watcher rebuilds and delivers on every save.', 'Run `vibecat watch --push --reload --json`.');

  return {
    checks,
    coreReady: !checks.some((check) => check.status === 'FAIL' && check.name !== 'sctl-executable'),
    sctlReady: Boolean(executable) && daemon.daemonRunning && daemon.scriptcatConnected,
    browserReady: browsers.some((item) => item.online !== false),
  };
}

function startWatcher(project, options = {}) {
  const runtime = stateDir(project.projectPath); fs.mkdirSync(runtime, { recursive: true });
  const stdoutPath = path.join(runtime, 'watch.stdout.jsonl'); const stderrPath = path.join(runtime, 'watch.stderr.jsonl');
  const out = fs.openSync(stdoutPath, 'w'); const err = fs.openSync(stderrPath, 'w');
  const child = spawn(process.execPath, [path.join(APP_ROOT, 'src', 'watch-worker.js'), project.projectPath, ...(options.typecheck ? ['--typecheck'] : []), ...(options.push ? ['--push'] : []), ...(options.reload ? ['--reload'] : [])], {
    cwd: APP_ROOT, detached: true, stdio: ['ignore', out, err], windowsHide: true,
  });
  fs.closeSync(out); fs.closeSync(err); child.unref();
  writeState(project.projectPath, { state: 'WATCHING', watcherPid: child.pid, watcherStartedAt: new Date().toISOString(), watcherStdout: stdoutPath, watcherStderr: stderrPath, watcherPush: Boolean(options.push), watcherReload: Boolean(options.reload) });
  return { pid: child.pid, stdoutPath, stderrPath };
}

module.exports = {
  selectInstallation, locateInstallation, resolveContext, statusProject,
  startSession, stopSession, runDoctor, bundleProject, verifiedOwnedProcess, startWatcher, processExists,
};
