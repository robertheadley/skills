#!/usr/bin/env node
'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawnSync } = require('node:child_process');
const pkg = require('../package.json');
const { APP_ROOT } = require('../src/constants');
const { result, failedResult } = require('../src/result');
const { asVibeCatError, VibeCatError } = require('../src/errors');
const { normalizePath } = require('../src/paths');
const { resolveProject } = require('../src/project');
const { extractMetadata } = require('../src/metadata');
const { runEval } = require('../src/eval-sandbox');
const sctl = require('../src/sctl');
const inspect = require('../src/inspect');
const sync = require('../src/sync');
const {
  locateInstallation, resolveContext, statusProject, startSession, stopSession,
  runDoctor, bundleProject, startWatcher,
} = require('../src/services');

const HELP = `VibeCat ${pkg.version} — project development loop for ScriptCat userscripts.

VibeCat builds, watches, inspects and validates. Communication with ScriptCat and
the browser is delegated to the official \`sctl\` CLI (the \`vibecat sctl\` passthrough).

Core:       help, version, locate, init, install, update, uninstall, doctor, sctl
Lifecycle:  start, status, connect, stop
Build:      build, watch, push, edit, validate, run, logs
Inspect:    inspect page|landmarks|tree|element, query, query-xpath, events
Element:    attributes, text, styles, rect, highlight
Selectors:  selector suggest|test|compare
Mutations:  mutations start|read|clear|stop
Capture:    screenshot
Sandbox:    eval (userscript function, no browser), call (exposed function on the live page)

sctl passthrough:
  vibecat sctl <command> [args...]   Delegates to the installed sctl executable with
                                     full transparency: every current and future sctl
                                     command and flag passes through, output is not
                                     captured, and the exit status is preserved.

Common options:
  --project <absolute-path>  Target userscript project
  --tab <id>                 Target browser tab for inspection (default: the tab matching @match)
  --browser <name|id>        Target sctl Browser instance (default: the single online one)
  --scriptcat <name|id>      Target ScriptCat instance (default: the single online one)
  --reload                   Reload the intended tab after a delivered build (start, watch, push)
  --force                    Overwrite an installed script that changed outside VibeCat (push)
  --wait                     Wait for ScriptCat/a tab instead of failing (connect)
  --wait-timeout <seconds>   Connect wait window (default 60)
  --match <url-pattern>      Init scaffold @match (init)
  --name <display-name>      Init scaffold @name (init)
  --settings                 Scaffold an in-page settings menu with GM.getValue/GM.setValue grants (init)
  --expr <javascript>        Expression to evaluate in the sandbox (eval)
  --fn <name>                Exposed userscript function to invoke on the live page (call)
  --args <json>              JSON array of arguments for --fn (call)
  --replace <text> --with <text>  Content-anchored edit (edit; repeatable, maps to \`sctl edit\`)
  --limit <n>                Cap returned events or query results
  --level <levels>           Events level filter, comma-separated (debug,log,info,warn,error)
  --text <substring>         Events filter by text substring
  --json                     Emit one JSON result on stdout
  --help                     Show help
`;

// Scaffold appended by `vibecat init --settings` (unchanged from the bridge era:
// values live in GM storage and are read with await loadSettings()).
const INIT_SETTINGS_BODY = `  // Settings menu (scaffolded with --settings): add fields below, then read
  // saved values with await loadSettings().
  const SETTINGS_FIELDS = [
    // { key: 'api_key', label: 'API Key', type: 'password' },
  ];
  function settingsDialog() {
    const style = document.createElement('style');
    style.textContent = [
      '.vibecat-settings-btn{position:fixed;bottom:16px;right:16px;z-index:2147483647;width:40px;height:40px;border-radius:50%;border:1px solid rgba(0,0,0,.2);background:#111;color:#fff;font-size:20px;cursor:pointer;box-shadow:0 2px 10px rgba(0,0,0,.35)}',
      '.vibecat-settings{position:fixed;bottom:68px;right:16px;z-index:2147483647;background:#fff;color:#111;border:1px solid #ccc;border-radius:10px;padding:14px;font:13px/1.4 system-ui,sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.25);min-width:260px;display:none}',
      '.vibecat-settings.open{display:block}',
      '.vibecat-settings label{display:block;margin:8px 0 2px;font-weight:600}',
      '.vibecat-settings input{width:100%;box-sizing:border-box;padding:6px 8px;border:1px solid #aaa;border-radius:6px;font:13px system-ui,sans-serif}',
      '.vibecat-settings button{margin-top:10px;padding:6px 12px;border:0;border-radius:6px;background:#111;color:#fff;cursor:pointer}',
    ].join(' ');
    document.head.appendChild(style);
    const button = document.createElement('button');
    button.className = 'vibecat-settings-btn';
    button.textContent = '\\\\u2699';
    button.setAttribute('aria-label', 'Open userscript settings');
    const panel = document.createElement('div');
    panel.className = 'vibecat-settings';
    button.addEventListener('click', () => {
      if (panel.classList.contains('open')) { panel.classList.remove('open'); return; }
      panel.innerHTML = '';
      const title = document.createElement('div');
      title.style.fontWeight = '700'; title.style.marginBottom = '6px';
      title.textContent = 'Userscript settings';
      panel.appendChild(title);
      const inputs = {};
      for (const field of SETTINGS_FIELDS) {
        const label = document.createElement('label');
        label.textContent = field.label;
        const input = document.createElement('input');
        input.type = field.type || 'text';
        GM.getValue(field.key, '').then((value) => { input.value = value || ''; });
        label.appendChild(input);
        panel.appendChild(label);
        inputs[field.key] = input;
      }
      const save = document.createElement('button');
      save.textContent = 'Save';
      save.addEventListener('click', async () => {
        for (const field of SETTINGS_FIELDS) await GM.setValue(field.key, inputs[field.key].value);
        panel.classList.remove('open');
        log('settings saved');
      });
      panel.appendChild(save);
      panel.classList.add('open');
    });
    document.documentElement.appendChild(button);
    document.documentElement.appendChild(panel);
  }
  async function loadSettings() {
    const settings = {};
    for (const field of SETTINGS_FIELDS) settings[field.key] = await GM.getValue(field.key, '');
    return settings;
  }
  settingsDialog();
`;

const BOOLEAN_FLAGS = new Set(['json', 'plan', 'execute', 'force', 'typecheck', 'production', 'push', 'validate', 'browser', 'visible-only', 'minify', 'connect', 'reload', 'wait', 'settings', 'no-wait', 'full', 'yes', 'no-verify']);

function parseArgs(argv) {
  const options = {}; const positionals = [];
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index];
    if (!value.startsWith('--')) { positionals.push(value); continue; }
    const equal = value.indexOf('=');
    if (equal > 0) { options[value.slice(2, equal)] = value.slice(equal + 1); continue; }
    const name = value.slice(2);
    if (index + 1 < argv.length && !argv[index + 1].startsWith('--') && !BOOLEAN_FLAGS.has(name)) options[name] = argv[++index];
    else options[name] = true;
  }
  return { options, positionals };
}

function human(output) {
  const lines = [`VibeCat: ${output.state}`];
  if (output.prompt) lines.push(`ACTION NEEDED: ${output.prompt}`);
  if (output.projectPath) lines.push(`Project: ${output.projectPath}`);
  if (output.entryPoint) lines.push(`Entry: ${output.entryPoint}`);
  if (output.outputFile) lines.push(`Output: ${output.outputFile}`);
  if (output.sctl) lines.push(`sctl: ${output.sctl.executable || 'NOT FOUND'}${output.sctl.daemonRunning ? ' (daemon online)' : ' (daemon offline)'}`);
  if (output.deliveryState) lines.push(`Delivery: ${output.deliveryState}${output.uuid ? ` (uuid ${output.uuid})` : ''}`);
  if (output.reloadState) lines.push(`Reload: ${output.reloadState}`);
  if (output.executionState) lines.push(`Execution: ${output.executionState}`);
  if (output.browser) lines.push(`Browser: ${output.browser.instance || 'n/a'}${output.browser.matchState ? ` (${output.browser.matchState})` : ''}`);
  for (const event of output.events || []) {
    const at = event.timestamp ? ` ${String(event.timestamp).slice(11, 19)}` : '';
    const detail = String(event.message || event.text || JSON.stringify(event)).replace(/\s+/g, ' ').trim();
    lines.push(`  [${event.level || 'event'}${at}] ${detail.slice(0, 300)}`);
  }
  for (const error of output.errors || []) lines.push(`Error ${error.code}: ${error.message}`);
  for (const action of output.nextActions || []) lines.push(`Next: ${action}`);
  return lines.join('\n');
}
function emit(output, json) { process.stdout.write(`${json ? JSON.stringify(output) : human(output)}\n`); }
function projectFrom(options) {
  if (options.file) {
    const entry = normalizePath(String(options.file), { cwd: options.project ? normalizePath(String(options.project)) : process.cwd() });
    return resolveProject(options.project ? String(options.project) : path.dirname(entry), { entry });
  }
  return resolveContext(options.project && String(options.project));
}
function numeric(options, name, fallback) { return options[name] === undefined ? fallback : Number(options[name]); }

function browserOptions(options) {
  const out = {};
  if (options.tab !== undefined) out.tab = Number(options.tab);
  if (options.browser) out.browser = String(options.browser);
  if (options.activate) out.activate = true;
  return out;
}

/** The tab VibeCat should act on: explicit --tab, else the tab matching @match. */
async function targetTab(project, options) {
  const bopts = browserOptions(options);
  if (bopts.tab !== undefined) return bopts.tab;
  const file = fs.existsSync(project.outputFile) ? project.outputFile : project.entryPoint;
  const identity = sync.scriptIdentity(project, fs.readFileSync(file, 'utf8'));
  const { tab, tabs } = await sync.findIntendedTab(identity.matches, bopts);
  if (!tab) {
    throw new VibeCatError('BROWSER_NOT_CONNECTED', 'No connected tab matches the userscript @match patterns.', {
      evidence: { matches: identity.matches, tabs: tabs.map((item) => item.url) }, retryable: true,
      nextActions: ['Open the matched URL in the browser.', 'Or pass `--tab <id>` explicitly.', 'List tabs with `vibecat sctl tabs list`.'],
    });
  }
  return tab.tabId;
}

async function startWatcherFor(project, options) {
  if (!fs.existsSync(project.outputFile) || project.typed) {
    const initialBuild = await bundleProject(project, { typecheck: options.typecheck });
    require('../src/state').writeState(project.projectPath, { lastBuild: initialBuild });
  }
  const spawned = startWatcher(project, { typecheck: Boolean(options.typecheck), push: Boolean(options.push), reload: Boolean(options.reload) });
  const deadline = Date.now() + 8000;
  let status = await statusProject(project);
  while (Date.now() < deadline && !status.watcherOwned) { await new Promise((resolve) => setTimeout(resolve, 150)); status = await statusProject(project); }
  if (!status.watcherOwned) {
    const stderr = fs.existsSync(spawned.stderrPath) ? fs.readFileSync(spawned.stderrPath, 'utf8') : '';
    throw new VibeCatError('WATCH_START_FAILED', 'The VibeCat watch worker exited before becoming active.', { evidence: { stderr }, retryable: true });
  }
  return status;
}

function parseEditPairs(argv) {
  // Preserve sctl's ordered --replace/--with semantics for the anchored edit.
  /** @type {Array<{oldText: string, newText: string, replaceAll?: boolean}>} */
  const edits = [];
  for (let index = 0; index < argv.length; index += 1) {
    if (argv[index] === '--replace') { edits.push({ oldText: argv[++index], newText: '' }); }
    else if (argv[index] === '--with') { if (!edits.length) throw new VibeCatError('EDIT_INVALID', '--with must follow a --replace.', { retryable: false }); edits[edits.length - 1].newText = argv[index + 1] === undefined ? '' : argv[++index]; }
    else if (argv[index] === '--replace-all') { if (edits.length) edits[edits.length - 1].replaceAll = true; }
  }
  return edits;
}

async function execute(positionals, options, rawArgv = []) {
  const command = positionals[0] || 'help'; const subcommand = positionals[1];
  if (options.help || command === 'help') return result('help', { state: 'INSTALLED', text: HELP, version: pkg.version, nextActions: ['Run `vibecat locate --json`.'] });
  if (command === 'version') return result('version', { state: 'INSTALLED', version: pkg.version, sctl: await sctl.version(), nextActions: [] });
  if (command === 'locate') {
    const located = locateInstallation();
    return result('locate', { state: located.selected ? 'INSTALLED' : 'UNAVAILABLE', ...located, warnings: located.divergent ? [{ code: 'DUPLICATE_INSTALLATION', message: `${located.candidates.length} divergent VibeCat installations were detected.` }] : [], nextActions: located.selected ? [] : ['Run `vibecat install --from <path> --json`.'] });
  }
  if (['install', 'update'].includes(command)) {
    const action = copyInstallation(options.from || APP_ROOT, options.target || path.join(os.homedir(), '.vibecat'), options.force || command === 'update', !options['no-launcher']);
    return result(command, { state: 'INSTALLED', installation: action, evidence: { atomicStaging: true, launcherCreated: Boolean(action.launcher) }, warnings: action.launcher && !action.launcher.onPath ? [{ code: 'LAUNCHER_DIRECTORY_NOT_ON_PATH', message: `Launcher created at ${action.launcher.launcherPath}, but its directory is not present in this process PATH.` }] : [], nextActions: ['Run `vibecat locate --json` from an unrelated directory.', 'Run `vibecat doctor --project <path> --json`.'] });
  }
  if (command === 'uninstall') {
    const target = normalizePath(options.target || path.join(os.homedir(), '.vibecat'));
    if (target === APP_ROOT) throw new VibeCatError('UNINSTALL_ACTIVE_REPOSITORY_REFUSED', 'Refusing to remove the active source repository.', { retryable: false });
    if (!fs.existsSync(target)) return result('uninstall', { state: 'UNAVAILABLE', removed: false, nextActions: [] });
    if (!fs.existsSync(path.join(target, 'bin', 'vibecat.js'))) throw new VibeCatError('UNINSTALL_TARGET_INVALID', 'Refusing to remove a directory that is not a complete VibeCat installation.', { evidence: { target }, retryable: false });
    const launcher = launcherDescriptor(target).launcherPath;
    const launcherReferencesTarget = fs.existsSync(launcher) && fs.readFileSync(launcher, 'utf8').includes(path.join(target, 'bin', 'vibecat.js'));
    fs.rmSync(target, { recursive: true, force: true });
    if (launcherReferencesTarget) fs.rmSync(launcher, { force: true });
    return result('uninstall', { state: 'UNAVAILABLE', removed: true, target, launcherRemoved: launcherReferencesTarget, nextActions: [] });
  }
  if (command === 'init') {
    const target = normalizePath(options.project || options.dir || process.cwd(), { cwd: process.cwd() });
    const name = String(options.name || path.basename(target) || 'My Userscript');
    const match = String(options.match || 'https://example.com/*');
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'my-userscript';
    const entry = path.join(target, `${slug}.user.js`);
    if (fs.existsSync(entry)) throw new VibeCatError('INIT_TARGET_EXISTS', `A userscript already exists at ${entry}.`, { evidence: { entry }, retryable: true, nextActions: ['Choose another project directory or remove the existing file.'] });
    fs.mkdirSync(target, { recursive: true });
    const settingsGrants = options.settings ? '\n// @grant        GM.getValue\n// @grant        GM.setValue' : '';
    const settingsBody = options.settings ? INIT_SETTINGS_BODY : '';
    const content = `// ==UserScript==\n// @name         ${name}\n// @namespace    vibecat.${slug}\n// @version      1.0.0\n// @description  ${name} — generated by vibecat init; refine with vibecat inspect.\n// @match        ${match}\n// @inject-into  content\n// @run-at       document-idle${settingsGrants}\n// ==/UserScript==\n\n(function () {\n  'use strict';\n  const SLUG = '${slug}';\n  // Verbose diagnostics: every log() line lands in the tab console and is\n  // readable with 'vibecat events --project <path> --json' (sctl debug console).\n  const VERBOSE = true;\n  function log(...args) { if (VERBOSE) console.info('[' + SLUG + ']', ...args); }\n\n  document.documentElement.dataset.vibecatReady = 'ready';\n  document.documentElement.dataset.vibecatInit = 'ready';\n  log('init ready at', location.href);\n${settingsBody}})();\n`;
    fs.writeFileSync(entry, content);
    return result('init', { state: 'INSTALLED', projectPath: target, entryPoint: entry, match, settings: Boolean(options.settings), nextActions: ['Run `vibecat doctor --project <path> --json`.', 'Run `vibecat push --project <path> --json` (needs sctl + a paired ScriptCat).', 'Run `vibecat inspect landmarks --json`.'] });
  }

  const project = projectFrom(options);

  if (command === 'doctor') {
    const doctor = await runDoctor(project);
    return result('doctor', { ok: doctor.coreReady, state: doctor.coreReady ? 'READY' : 'ERROR', projectPath: project.projectPath, ...doctor, nextActions: doctor.coreReady ? (doctor.sctlReady ? ['Run `vibecat inspect landmarks --json`.'] : ['Start the sctl daemon and pair ScriptCat (`sctl serve`, `sctl connect`).']) : ['Resolve every FAIL check and rerun `vibecat doctor --json`.'] });
  }

  if (command === 'status') {
    const status = await statusProject(project);
    let match = 'no_tab'; let tabId = null; let tabUrl = null;
    try {
      const file = fs.existsSync(project.outputFile) ? project.outputFile : project.entryPoint;
      const identity = sync.scriptIdentity(project, fs.readFileSync(file, 'utf8'));
      const found = await sync.findIntendedTab(identity.matches, browserOptions(options));
      match = sync.matchStateFor(identity.matches, found.tab); tabId = found.tab && found.tab.tabId; tabUrl = found.tab && found.tab.url;
    } catch { /* no identity yet */ }
    return result('status', {
      state: status.lifecycle, projectPath: project.projectPath,
      sctl: { executable: sctl.resolveSctl(), daemonRunning: status.daemon.daemonRunning, daemonVersion: status.daemon.daemonVersion, scriptcatConnected: status.daemon.scriptcatConnected, supports: { service: await sctl.supportsCommand('service'), scriptcats: await sctl.supportsCommand('scriptcats'), run: await sctl.supportsCommand('run'), logs: await sctl.supportsCommand('logs') } },
      instances: { scriptcats: status.instances.map((item) => ({ name: item.name, id: item.id, online: item.online, product: item.product })), browsers: status.browsers.map((item) => ({ name: item.name, id: item.id, online: item.online })) },
      browser: { instance: null, matchState: match, tabId, url: tabUrl },
      build: status.state && status.state.lastBuild || { status: 'idle', entryPoint: project.entryPoint, outputFile: project.outputFile },
      installed: status.state && status.state.installed || null,
      warnings: status.warnings,
      nextActions: status.lifecycle === 'CONNECTED' || status.lifecycle === 'WATCHING' ? ['Run `vibecat inspect landmarks --json`.'] : ['Start the sctl daemon (`sctl serve`) and pair ScriptCat (`sctl connect`).'],
    });
  }

  if (command === 'eval') {
    if (!options.expr) throw new VibeCatError('EVAL_EXPR_REQUIRED', 'Pass an expression with --expr "<javascript>".', { retryable: false, nextActions: ['Example: vibecat eval --project <path> --expr "buildSearchUrl(site, performers)" --json'] });
    const file = fs.existsSync(project.outputFile) ? project.outputFile : project.entryPoint;
    if (!fs.existsSync(file)) throw new VibeCatError('BUNDLE_MISSING', `No evaluable userscript exists at ${file}.`, { retryable: true, nextActions: ['Run `vibecat build --json` first, or pass `--file <path>.user.js`.'] });
    const timeoutMs = Math.min(Math.max(Number(options['timeout-ms'] || 3000), 100), 30000);
    const evaluated = await runEval({ source: fs.readFileSync(file, 'utf8'), expr: String(options.expr), timeoutMs });
    return result('eval', { state: 'READY', projectPath: project.projectPath, entryPoint: file, ...evaluated, nextActions: ['Iterate on the expression; when the function is correct, push and verify on the real page.'] });
  }

  if (command === 'call') {
    if (!options.fn) throw new VibeCatError('CALL_FN_REQUIRED', 'Pass a function name with --fn "<name>".', { retryable: false, nextActions: ['The userscript must register it first: globalThis.__vibecatExposed = { "<name>": fn }.'] });
    const args = parseCallArgs(options.args);
    const tab = await targetTab(project, options);
    const body = `
    const exposed = globalThis.__vibecatExposed || {};
    const fn = exposed[${JSON.stringify(String(options.fn))}];
    if (typeof fn !== 'function') return emit({ error: 'EXPOSED_FUNCTION_NOT_FOUND' });
    const value = await fn(...${JSON.stringify(args)});
    return emit({ result: value === undefined ? null : value });`;
    const data = await inspect.evalInPage(project.projectPath, body, { tab, browser: options.browser });
    if (data && data.error) throw new VibeCatError(data.error, `The live page did not expose a function named ${options.fn}.`, { retryable: true, nextActions: ['Register it with globalThis.__vibecatExposed = { "<name>": fn } and reload the page.'] });
    return result('call', { state: 'CONNECTED', projectPath: project.projectPath, tabId: tab, function: String(options.fn), result: data && data.result, evidence: { live: true, capturedAt: new Date().toISOString() }, nextActions: ['Iterate on the function or run `vibecat validate --browser --json`.'] });
  }

  if (command === 'events') {
    const tab = await targetTab(project, options);
    const console = await sctl.debugConsole({ tab, browser: options.browser, limit: numeric(options, 'limit', 50), level: options.level, text: options.text });
    const events = console.records.map((record) => ({ level: record.level, message: record.text || record.message, timestamp: record.time || record.timestamp, source: record.source, location: record.location }));
    return result('events', { state: 'CONNECTED', projectPath: project.projectPath, tabId: tab, events, count: events.length, dropped: console.dropped, next: console.next, evidence: { source: 'sctl debug console', live: true }, nextActions: events.length ? [] : ['Add console logging to the userscript; the tab console is read through sctl.', 'Confirm the tab is attached: `vibecat sctl debug status`.'] });
  }

  if (command === 'run' || command === 'logs') {
    const uuid = positionals[1] || (options.uuid && String(options.uuid)) || null;
    const resolved = uuid || await installedUuid(project, options);
    if (!resolved) throw new VibeCatError('SCRIPT_UUID_REQUIRED', 'No script UUID was given and none is recorded for this project.', { retryable: true, nextActions: ['Pass a UUID, or run `vibecat push` first so the UUID is recorded.'] });
    if (command === 'run') {
      const payload = await sctl.runScript(resolved, { timeout: options.timeout, noWait: options['no-wait'] === true, scriptcat: options.scriptcat });
      const status = payload && payload.status || 'running';
      return result('run', { state: 'READY', projectPath: project.projectPath, uuid: resolved, runStatus: status, error: payload && payload.error, startedAt: payload && payload.startedAt, endedAt: payload && payload.endedAt, logs: payload && payload.logs || [], truncated: payload && payload.truncated, deliveryVsRuntime: 'the exit code reports the run request; the run outcome is runStatus', nextActions: status === 'error' ? ['Read the failure in `vibecat logs`.'] : [] });
    }
    const payload = await sctl.scriptLogs(resolved, { since: options.since, level: options.level, text: options.text, limit: numeric(options, 'limit', 100), scriptcat: options.scriptcat });
    return result('logs', { state: 'READY', projectPath: project.projectPath, uuid: resolved, logs: payload && payload.logs || [], truncated: payload && payload.truncated, nextActions: [] });
  }

  if (command === 'edit') {
    const edits = options.file ? JSON.parse(fs.readFileSync(normalizePath(String(options.file)), 'utf8')) : parseEditPairs(rawArgv);
    if (!edits.length) throw new VibeCatError('EDIT_INVALID', 'Provide edits with repeated --replace/--with pairs (or --file <json>).', { retryable: false, nextActions: ['Example: vibecat edit --project <path> --replace "const A = 1;" --with "const A = 2;" --json'] });
    const uuid = positionals[1] || await installedUuid(project, options);
    if (!uuid) throw new VibeCatError('SCRIPT_UUID_REQUIRED', 'No script UUID was given and none is recorded for this project.', { retryable: true, nextActions: ['Run `vibecat push` first, or pass a UUID.'] });
    await sctl.edit(uuid, edits, { scriptcat: options.scriptcat });
    return result('edit', { state: 'PUSHED', projectPath: project.projectPath, uuid, strategy: 'sctl edit', edits: edits.length, deliveryState: 'DELIVERED', nextActions: ['Run `vibecat push --json` to confirm execution, or reload the page and inspect.'] });
  }

  if (command === 'bootstrap') {
    const plan = { sctl: { required: true, daemon: 'sctl serve (not started by VibeCat)', pair: 'sctl connect' }, build: { output: project.outputFile }, delivery: { via: 'sctl install / sctl edit' } };
    if (options.plan || !options.execute) return result('bootstrap', { state: 'READY', projectPath: project.projectPath, plan, executed: false, nextActions: ['Review this plan, then run `vibecat bootstrap --execute --json`.'] });
    const build = await bundleProject(project, { typecheck: options.typecheck, production: options.production });
    require('../src/state').writeState(project.projectPath, { lastBuild: build });
    const status = await startSession(project, { scriptcat: options.scriptcat });
    return result('bootstrap', { state: status.lifecycle, projectPath: project.projectPath, plan, executed: true, build, sctl: { daemonRunning: status.daemon.daemonRunning, scriptcatConnected: status.daemon.scriptcatConnected }, nextActions: status.daemon.scriptcatConnected ? ['Run `vibecat push --json`.'] : ['Start sctl and pair ScriptCat, then `vibecat push --json`.'] });
  }

  if (command === 'start') {
    if (!fs.existsSync(project.outputFile) || project.typed) { const build = await bundleProject(project, { typecheck: options.typecheck }); require('../src/state').writeState(project.projectPath, { lastBuild: build }); }
    const status = await startSession(project, { scriptcat: options.scriptcat });
    return result('start', { state: status.lifecycle, projectPath: project.projectPath, sctl: { daemonRunning: status.daemon.daemonRunning, scriptcatConnected: status.daemon.scriptcatConnected }, instances: status.instances.map((item) => ({ name: item.name, online: item.online })), nextActions: status.daemon.scriptcatConnected ? ['Run `vibecat push --project <path> --json`.'] : ['Start the sctl daemon (`sctl serve`) and pair ScriptCat (`sctl connect`).'] });
  }

  if (command === 'connect') {
    const deadline = Date.now() + Number(options['wait-timeout'] || 60) * 1000;
    let status = await statusProject(project);
    while (options.wait && Date.now() < deadline && !status.daemon.scriptcatConnected) {
      await new Promise((resolve) => setTimeout(resolve, 500));
      status = await statusProject(project);
    }
    if (!status.daemon.daemonRunning) throw new VibeCatError('SCTL_DAEMON_UNREACHABLE', 'The sctl daemon is not reachable.', { retryable: true, nextActions: ['Start it yourself: `sctl serve` (VibeCat never starts or restarts a shared service).'] });
    if (!status.daemon.scriptcatConnected) throw new VibeCatError('SCRIPTCAT_NOT_CONNECTED', 'No ScriptCat instance is connected to the sctl daemon.', { evidence: { instances: status.instances }, retryable: true, nextActions: ['Enable external access in ScriptCat and pair it with a code from `sctl connect`.', options.wait ? 'Rerun when ScriptCat is online.' : 'Rerun with `--wait`.'] });
    return result('connect', { state: 'CONNECTED', projectPath: project.projectPath, instances: status.instances.map((item) => ({ name: item.name, id: item.id, online: item.online })), evidence: { daemon: true, scriptcat: true }, nextActions: ['Run `vibecat push --json`, then `vibecat inspect landmarks --json`.'] });
  }

  if (command === 'stop') {
    require('../src/state').writeState(project.projectPath, { state: 'STOPPING' });
    const stopped = await stopSession(project);
    return result('stop', { state: 'STOPPED', projectPath: project.projectPath, ...stopped, nextActions: [] });
  }

  if (command === 'build') {
    require('../src/state').writeState(project.projectPath, { state: 'BUILDING' });
    const build = await bundleProject(project, { typecheck: options.typecheck, production: options.production }); require('../src/state').writeState(project.projectPath, { state: 'READY', lastBuild: build });
    return result('build', { state: 'READY', projectPath: project.projectPath, ...build, nextActions: ['Run `vibecat push --json` to deliver through sctl.'] });
  }

  if (command === 'watch') {
    if (!options.push && !options.reload) {
      const status = await startWatcherFor(project, options);
      return result('watch', { state: 'WATCHING', projectPath: project.projectPath, watcher: { pid: status.state.watcherPid, startedAt: status.state.watcherStartedAt, push: false }, build: status.state.lastBuild, nextActions: ['Edit source; VibeCat rebuilds on every save.'] });
    }
    const status = await startWatcherFor(project, options);
    return result('watch', { state: 'WATCHING', projectPath: project.projectPath, watcher: { pid: status.state.watcherPid, startedAt: status.state.watcherStartedAt, push: Boolean(options.push), reload: Boolean(options.reload) }, build: status.state.lastBuild, nextActions: ['Edit source; every save rebuilds and delivers through sctl, then the page reloads.'] });
  }

  if (command === 'push') {
    require('../src/state').writeState(project.projectPath, { state: 'PUSHING' });
    const pushed = await sync.pushProject(project, { file: options.file ? normalizePath(String(options.file), { cwd: project.projectPath }) : undefined, reload: Boolean(options.reload), force: Boolean(options.force), scriptcat: options.scriptcat, browser: options.browser, hash: options.hash ? String(options.hash) : undefined });
    require('../src/state').writeState(project.projectPath, { state: 'PUSHED', lastPush: { uuid: pushed.uuid, hash: pushed.hash, scriptcat: pushed.scriptcat, timestamp: new Date().toISOString() } });
    return result('push', {
      state: 'PUSHED', projectPath: project.projectPath, ...pushed,
      pushed: true, browserAcknowledged: pushed.execution && pushed.execution.executed === true,
      nextActions: ['Run `vibecat validate --browser --json` for the full guarantee set.'],
    });
  }

  const inspectionMap = {
    'inspect:page': 'page', 'inspect:landmarks': 'landmarks', 'inspect:tree': 'tree', 'inspect:element': 'element',
    query: 'query', 'query-xpath': 'queryXPath', attributes: 'attributes', text: 'text', styles: 'styles', rect: 'rect', highlight: 'highlight',
    'selector:suggest': 'selectorSuggest', 'selector:test': 'selectorTest', 'selector:compare': 'selectorCompare',
    'mutations:start': 'mutationsStart', 'mutations:read': 'mutationsRead', 'mutations:clear': 'mutationsClear', 'mutations:stop': 'mutationsStop',
  };
  const key = ['inspect', 'selector', 'mutations'].includes(command) ? `${command}:${subcommand}` : command;

  if (command === 'screenshot') {
    const tab = await targetTab(project, options);
    const target = normalizePath(options.output || path.join(project.projectPath, '.vibecat', `screenshot-${Date.now()}.png`), { cwd: project.projectPath });
    const data = await sctl.pageScreenshot(target, { tab, browser: options.browser, full: options.full === true, selector: options.selector, format: options.format, ref: options.element });
    return result('screenshot', { state: 'CONNECTED', projectPath: project.projectPath, tabId: tab, data: data || { outputPath: target }, evidence: { live: true, capturedAt: new Date().toISOString() }, nextActions: [] });
  }

  if (inspectionMap[key]) {
    const tab = await targetTab(project, options);
    const args = { depth: numeric(options, 'depth', undefined), maxNodes: numeric(options, 'max-nodes', undefined), limit: numeric(options, 'limit', undefined), visibleOnly: options['visible-only'] === true };
    if (command === 'query') args.selector = positionals[1];
    if (command === 'query-xpath') args.xpath = positionals[1];
    if (['attributes', 'text', 'styles', 'rect', 'highlight'].includes(command)) args.handle = positionals[1];
    if (command === 'inspect' && subcommand === 'element') args.handle = positionals[2];
    if (command === 'selector' && subcommand === 'suggest') args.handle = positionals[2];
    if (command === 'selector' && subcommand === 'test') args.selector = positionals[2];
    if (command === 'selector' && subcommand === 'compare') args.handles = positionals.slice(2);
    const data = await inspect.inspectOperation(project.projectPath, inspectionMap[key], args, { tab, browser: options.browser });
    return result(key, { state: 'CONNECTED', projectPath: project.projectPath, tabId: tab, data, evidence: { live: true, capturedAt: new Date().toISOString() }, nextActions: command === 'inspect' && subcommand === 'page' ? ['Run `vibecat inspect landmarks --json`.'] : [] });
  }

  if (command === 'validate') {
    require('../src/state').writeState(project.projectPath, { state: 'VALIDATING' });
    const build = await bundleProject(project, { typecheck: options.typecheck || (project.config.validation && project.config.validation.requireTypecheck) });
    /** @type {Array<Record<string, any>>} */
    const checks = [{ name: 'build', status: 'PASS', evidence: { hash: build.hash } }, { name: 'metadata', status: 'PASS', evidence: build.metadata }, { name: 'syntax', status: 'PASS', evidence: { outputFile: build.outputFile } }];
    const status = await statusProject(project);
    const requireBrowser = options.browser || Boolean(project.config.browser || (project.config.validation && (project.config.validation.selectors || project.config.validation.assertions)));
    const verification = await sync.verifyExecution(project, { browser: options.browser, hash: build.hash });
    if (requireBrowser && verification.applicable !== false && !verification.executed) {
      throw new VibeCatError('BROWSER_EXECUTION_NOT_ACKNOWLEDGED', 'Browser validation was required but the exact build is not proven to be running in the intended tab.', { evidence: { buildHash: build.hash, ...verification }, retryable: true, nextActions: ['Run `vibecat push --json` and reload the intended tab.', 'Then rerun `vibecat validate --browser --json`.'] });
    }
    checks.push({ name: 'delivery', status: status.state && status.state.installed ? 'PASS' : 'WARN', evidence: status.state && status.state.installed || { installed: false } });
    if (verification.applicable !== false) {
      checks.push({ name: 'exact-build-execution', status: verification.executed ? 'PASS' : 'WARN', evidence: verification });
      if (!verification.executed) throw new VibeCatError('BROWSER_EXECUTION_NOT_ACKNOWLEDGED', 'The exact build was not acknowledged in the intended tab.', { evidence: verification, retryable: true, nextActions: ['Reload the intended tab and retry.'] });
      const tab = verification.tabId;
      for (const item of (project.config.validation && project.config.validation.selectors) || []) {
        const queried = await inspect.inspectOperation(project.projectPath, 'selectorTest', { selector: item.selector }, { tab, browser: options.browser });
        if (queried.matches < Number(item.minimumMatches || 1)) throw new VibeCatError('SELECTOR_ASSERTION_FAILED', `Selector ${item.selector} matched ${queried.matches} element(s).`, { evidence: { selector: item.selector, count: queried.matches }, retryable: true });
        checks.push({ name: `selector:${item.selector}`, status: 'PASS', evidence: { count: queried.matches } });
      }
      for (const assertion of (project.config.validation && project.config.validation.assertions) || []) {
        const queried = await inspect.inspectOperation(project.projectPath, 'query', { selector: assertion.selector, limit: 1 }, { tab, browser: options.browser });
        if (!queried.matches || !queried.matches.length) throw new VibeCatError('ASSERTION_TARGET_MISSING', `Assertion selector matched no elements: ${assertion.selector}`, { retryable: true });
        const handle = queried.matches[0].handle;
        if (assertion.type === 'attribute') { const attributes = (await inspect.inspectOperation(project.projectPath, 'attributes', { handle }, { tab, browser: options.browser })).attributes; if (!Object.hasOwn(attributes, assertion.attribute)) throw new VibeCatError('ATTRIBUTE_ASSERTION_FAILED', `Expected attribute ${assertion.attribute} was not observed.`, { evidence: { attributes }, retryable: true }); }
        if (assertion.type === 'style') { const styles = (await inspect.inspectOperation(project.projectPath, 'styles', { handle, properties: [assertion.property] }, { tab, browser: options.browser })).styles; if (styles[assertion.property] !== assertion.equals) throw new VibeCatError('STYLE_ASSERTION_FAILED', `Expected ${assertion.property} to equal ${assertion.equals}.`, { evidence: { observed: styles[assertion.property] }, retryable: true }); }
        checks.push({ name: `${assertion.type}:${assertion.selector}`, status: 'PASS', evidence: assertion });
      }
      const console = await sctl.debugConsole({ tab, browser: options.browser, level: 'error', limit: 50 });
      const fatal = console.records.filter((record) => record.source === 'exception' || /error/i.test(String(record.level || '')));
      if (fatal.length) throw new VibeCatError('BROWSER_RUNTIME_ERROR', `The intended tab reported ${fatal.length} fatal console record(s).`, { evidence: { records: fatal.slice(-10).map((record) => ({ level: record.level, text: String(record.text || '').slice(0, 300) })) }, retryable: true });
      checks.push({ name: 'runtime-errors', status: 'PASS', evidence: { fatal: 0 } });
    }
    require('../src/state').writeState(project.projectPath, { state: 'VALIDATED', lastValidation: { hash: build.hash, timestamp: new Date().toISOString(), checks } });
    return result('validate', { state: 'VALIDATED', projectPath: project.projectPath, build, checks, delivery: { installed: status.state && status.state.installed || null }, execution: verification, guarantees: { built: true, typechecked: build.typecheck.requested ? build.typecheck.passed : null, metadataValid: true, syntaxValid: true, delivered: Boolean(status.state && status.state.installed), exactBuildExecution: verification.applicable === false ? null : verification.executed, runtimeErrors: 0 }, nextActions: [] });
  }

  throw new VibeCatError('COMMAND_UNKNOWN', `Unknown VibeCat command: ${positionals.join(' ')}`, { evidence: { command, subcommand }, retryable: true, nextActions: ['Run `vibecat help`.'] });
}

async function installedUuid(project, options) {
  const state = require('../src/state').readState(project.projectPath) || {};
  if (options.uuid) return String(options.uuid);
  if (state.installed && state.installed.uuid) return state.installed.uuid;
  try {
    const identity = sync.scriptIdentity(project, fs.readFileSync(fs.existsSync(project.outputFile) ? project.outputFile : project.entryPoint, 'utf8'));
    const found = await sctl.findScript(identity, { scriptcat: options.scriptcat });
    return found && found.uuid || null;
  } catch { return null; }
}

function npmCliPath() {
  return [process.env.npm_execpath, path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'), path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js')].filter(Boolean).find(fs.existsSync);
}
function atomicText(target, content) {
  fs.mkdirSync(path.dirname(target), { recursive: true }); const temporary = `${target}.${process.pid}.${Date.now()}.tmp`; fs.writeFileSync(temporary, content); fs.renameSync(temporary, target);
}
function launcherDescriptor(installationPath) {
  const npmCli = npmCliPath();
  const prefixResult = npmCli ? spawnSync(process.execPath, [npmCli, 'prefix', '-g'], { encoding: 'utf8', windowsHide: true }) : null;
  const prefix = prefixResult && prefixResult.status === 0 ? prefixResult.stdout.trim() : null;
  const launcherDir = prefix ? (process.platform === 'win32' ? prefix : path.join(prefix, 'bin')) : path.join(os.homedir(), '.local', 'bin');
  const launcherPath = path.join(launcherDir, process.platform === 'win32' ? 'vibecat.cmd' : 'vibecat');
  const content = process.platform === 'win32'
    ? `@echo off\r\n"${process.execPath}" "${path.join(installationPath, 'bin', 'vibecat.js')}" %*\r\n`
    : `#!/bin/sh\nexec "${process.execPath}" "${path.join(installationPath, 'bin', 'vibecat.js')}" "$@"\n`;
  return { launcherDir, launcherPath, content };
}
function installLauncher(installationPath, force) {
  const { launcherDir, launcherPath, content } = launcherDescriptor(installationPath);
  if (fs.existsSync(launcherPath) && fs.readFileSync(launcherPath, 'utf8') !== content && !force) throw new VibeCatError('LAUNCHER_CONFLICT', `A different vibecat launcher already exists: ${launcherPath}`, { evidence: { launcherPath, installationPath }, retryable: true, nextActions: ['Inspect the existing launcher, then rerun update with `--force` if it is obsolete.'] });
  atomicText(launcherPath, content); if (process.platform !== 'win32') fs.chmodSync(launcherPath, 0o755);
  const pathEntries = (process.env.PATH || '').split(path.delimiter).map((entry) => path.resolve(entry).toLowerCase());
  return { launcherPath, onPath: pathEntries.includes(path.resolve(launcherDir).toLowerCase()) };
}
function copyInstallation(source, target, force, createLauncher = true) {
  const resolvedSource = normalizePath(source || APP_ROOT); const resolvedTarget = normalizePath(target || path.join(os.homedir(), '.vibecat'));
  if (resolvedSource === resolvedTarget) return { source: resolvedSource, target: resolvedTarget, changed: false };
  if (fs.existsSync(resolvedTarget) && !force) throw new VibeCatError('INSTALL_TARGET_EXISTS', `Installation target already exists: ${resolvedTarget}`, { retryable: true, nextActions: ['Rerun with `--force` only after confirming the target is a VibeCat installation.'] });
  if (createLauncher) {
    const planned = launcherDescriptor(resolvedTarget);
    if (fs.existsSync(planned.launcherPath) && fs.readFileSync(planned.launcherPath, 'utf8') !== planned.content && !force) throw new VibeCatError('LAUNCHER_CONFLICT', `A different vibecat launcher already exists: ${planned.launcherPath}`, { evidence: { launcherPath: planned.launcherPath }, retryable: true, nextActions: ['Inspect the existing launcher, then rerun with `--force` if it is obsolete.'] });
  }
  const parent = path.dirname(resolvedTarget); fs.mkdirSync(parent, { recursive: true });
  const staging = path.join(parent, `.${path.basename(resolvedTarget)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  fs.cpSync(resolvedSource, staging, { recursive: true, filter: (item) => !/[\\/](?:\.git|\.runtime|node_modules)(?:[\\/]|$)/.test(item) });
  if (!fs.existsSync(path.join(staging, 'bin', 'vibecat.js'))) { fs.rmSync(staging, { recursive: true, force: true }); throw new VibeCatError('INSTALL_SOURCE_INVALID', 'The installation source is incomplete.', { evidence: { source: resolvedSource }, retryable: false }); }
  const npmCli = npmCliPath();
  const installed = npmCli
    ? spawnSync(process.execPath, [npmCli, 'ci', '--omit=dev', '--ignore-scripts=false'], { cwd: staging, encoding: 'utf8', windowsHide: true })
    : spawnSync(process.platform === 'win32' ? path.join(path.dirname(process.execPath), 'npm.cmd') : 'npm', ['ci', '--omit=dev', '--ignore-scripts=false'], { cwd: staging, encoding: 'utf8', windowsHide: true, shell: false });
  if (installed.status !== 0 || !fs.existsSync(path.join(staging, 'node_modules', 'esbuild'))) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw new VibeCatError('INSTALL_DEPENDENCIES_FAILED', 'VibeCat dependencies could not be installed in the staged installation.', { evidence: { status: installed.status, error: installed.error && installed.error.message, stderr: installed.stderr && installed.stderr.slice(-2000) }, retryable: true, nextActions: ['Confirm npm can access the configured registry, then retry installation.'] });
  }
  if (fs.existsSync(resolvedTarget)) fs.rmSync(resolvedTarget, { recursive: true, force: true });
  fs.renameSync(staging, resolvedTarget);
  const launcher = createLauncher ? installLauncher(resolvedTarget, force) : null;
  return { source: resolvedSource, target: resolvedTarget, changed: true, launcher };
}

/**
 * `vibecat sctl <...>` — fully transparent delegation to the installed sctl
 * executable. Handled before VibeCat's own argument parsing so no flag is
 * consumed and no argument boundary is changed.
 */
async function runSctlPassthrough(args) {
  const { code, signal } = await sctl.passthrough(args);
  if (signal) {
    // Mirror the child's terminating signal on ourselves.
    try { process.kill(process.pid, signal); } catch { /* ignore */ }
    return 128 + (os.constants.signals[signal] || 0);
  }
  return code;
}

async function main(argv = process.argv.slice(2)) {
  if (argv[0] === 'sctl') return runSctlPassthrough(argv.slice(1));
  const { options, positionals } = parseArgs(argv); const json = options.json === true;
  try {
    /** @type {any} */
    const output = await execute(positionals, options, argv);
    if (output.text && !json) process.stdout.write(output.text); else emit(output, json);
    return 0;
  } catch (rawError) {
    const error = asVibeCatError(rawError); const command = positionals.slice(0, 2).join(' ') || 'unknown'; const context = {};
    const prompt = error.code === 'BROWSER_EXECUTION_NOT_ACKNOWLEDGED' ? 'Reload (or open) the matched URL in your browser, then retry.' : error.code === 'SCRIPTCAT_NOT_CONNECTED' ? 'Pair ScriptCat with sctl (`sctl connect`), then retry.' : error.code === 'SCTL_APPROVAL_REJECTED' ? 'Approve the request in the browser and retry.' : null;
    try { if (options.project) context.projectPath = normalizePath(String(options.project)); } catch { /* ignore */ }
    emit(failedResult(command, error, prompt ? { ...context, prompt } : context), json);
    return error.exitCode || 1;
  }
}

if (require.main === module) main().then((code) => { process.exitCode = code; });

// Normalize `vibecat call --args <json>` into a positional argument array.
function parseCallArgs(raw) {
  if (raw === undefined || raw === null) return [];
  let parsed;
  try { parsed = JSON.parse(String(raw)); }
  catch { throw new VibeCatError('CALL_ARGS_INVALID', '--args must be valid JSON.', { retryable: false, nextActions: ['Example: --args \'{"site":"x"}\' (single object) or --args \'["a", 1]\' (array spread positionally).'] }); }
  return Array.isArray(parsed) ? parsed : [parsed];
}

module.exports = { main, parseArgs, execute, parseCallArgs, parseEditPairs };
