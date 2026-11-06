'use strict';

/**
 * sctl integration.
 *
 * sctl (https://github.com/scriptscat/sctl) owns all communication with ScriptCat
 * and with the browser: the bridge daemon (`sctl serve`), userscript management
 * (`get/install/edit/enable/disable/delete/run/logs`), page automation
 * (`page`), page debugging (`debug`), raw CDP (`cdp`) and browser data
 * (`tabs/windows/cookies/...`). VibeCat owns the project development loop
 * (build, watch, validate) and delegates every ScriptCat/browser operation to
 * the installed official `sctl` executable.
 *
 * Two rules shape this module:
 *
 *  - We never invoke sctl through a shell. Argument boundaries, quoting and
 *    stream semantics are preserved by passing an argv array to `spawn`.
 *  - We never reimplement or bypass sctl's own approval, confirmation and
 *    destructive-action semantics. Exit codes 1 (rejected) and 2 (voided) are
 *    surfaced as distinct states, not collapsed into a generic failure.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { VibeCatError } = require('./errors');

const DEFAULT_TIMEOUT_MS = 120000;

// ---------------------------------------------------------------------------
// Executable discovery
// ---------------------------------------------------------------------------

let cachedExecutable;

function executableNames() {
  return process.platform === 'win32' ? ['sctl.exe', 'sctl.cmd', 'sctl.bat', 'sctl'] : ['sctl'];
}

function installDirectories() {
  const home = os.homedir();
  const dirs = [
    // Documented installer defaults (sctl scripts/install.sh and install.ps1).
    path.join(home, '.local', 'bin'),
    path.join(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'), 'sctl', 'bin'),
  ];
  if (process.env.SCTL_INSTALL_DIR) dirs.unshift(process.env.SCTL_INSTALL_DIR);
  return dirs;
}

function pathSegments() {
  return String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
}

/**
 * Resolve the sctl executable. An explicit `SCTL_BIN` (or the legacy `VIBECAT_SCTL`)
 * wins; otherwise PATH is searched, then the documented install directories.
 * Returns absolute paths in priority order (first existing wins in `resolveSctl`).
 */
function sctlCandidates() {
  const explicit = process.env.SCTL_BIN || process.env.VIBECAT_SCTL;
  if (explicit) return [explicit];
  const names = executableNames();
  const dirs = [...pathSegments(), ...installDirectories()];
  const out = [];
  for (const dir of dirs) for (const name of names) out.push(path.join(dir, name));
  return out;
}

function isExecutableFile(candidate) {
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
  } catch { return false; }
  if (process.platform !== 'win32') {
    try { fs.accessSync(candidate, fs.constants.X_OK); return true; } catch { return false; }
  }
  return true;
}

/**
 * @param {{refresh?: boolean}} [options]
 * @returns {string|null} absolute path to the sctl executable, or null
 */
function resolveSctl(options = {}) {
  if (!options.refresh && cachedExecutable !== undefined) return cachedExecutable;
  const explicit = process.env.SCTL_BIN || process.env.VIBECAT_SCTL;
  cachedExecutable = sctlCandidates().find(isExecutableFile) || null;
  if (!cachedExecutable && explicit) cachedExecutable = null;
  return cachedExecutable;
}

function sctlNotFoundError() {
  const searched = sctlCandidates();
  return new VibeCatError('SCTL_NOT_FOUND', 'The official `sctl` executable could not be found.', {
    evidence: { searched: searched.slice(0, 24), pathEnv: Boolean(process.env.PATH) },
    retryable: true,
    nextActions: [
      'Install sctl: https://github.com/scriptscat/sctl (one-line installer per platform).',
      'Or set SCTL_BIN to the absolute path of the sctl executable.',
      'Run `vibecat doctor --project <path> --json` to see the resolved state.',
    ],
  });
}

// ---------------------------------------------------------------------------
// Low-level invocation (never through a shell)
// ---------------------------------------------------------------------------

/**
 * @typedef {Object} SctlRunResult
 * @property {number|null} code    exit code (null when the process died by signal)
 * @property {string|null} signal  terminating signal, if any
 * @property {string} stdout
 * @property {string} stderr
 */

/**
 * Build the concrete (command, argv) for a sctl invocation. An explicit
 * `SCTL_BIN` may point at a Node script (`.js`/`.cjs`/`.mjs`): VibeCat then runs
 * it with its own Node binary. Auto-discovered executables are always run
 * directly. This keeps every spawn shell-free and makes the integration
 * testable with a fake sctl on every platform.
 */
function sctlInvocation(args) {
  const executable = resolveSctl();
  if (!executable) return null;
  const explicit = process.env.SCTL_BIN || process.env.VIBECAT_SCTL;
  if (explicit === executable && /\.(?:c|m)?js$/i.test(executable)) return { command: process.execPath, args: [executable, ...args] };
  return { command: executable, args };
}

/**
 * Spawn sctl directly (no shell). By default both streams are captured; pass
 * `inherit: true` to wire the parent's stdio straight through (used by the
 * transparent passthrough so nothing is captured or logged).
 *
 * @param {string[]} args
 * @param {{capture?: boolean, inherit?: boolean, cwd?: string, env?: object, timeoutMs?: number, input?: string, signal?: AbortSignal}} [options]
 * @returns {Promise<SctlRunResult>}
 */
function runSctl(args, options = {}) {
  return new Promise((resolve, reject) => {
    const invocation = sctlInvocation(args);
    if (!invocation) { reject(sctlNotFoundError()); return; }
    const inherit = options.inherit === true;
    const child = spawn(invocation.command, invocation.args, {
      cwd: options.cwd || process.cwd(),
      env: options.env ? { ...process.env, ...options.env } : process.env,
      windowsHide: true,
      stdio: inherit ? 'inherit' : ['pipe', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    if (!inherit) {
      child.stdout.setEncoding('utf8');
      child.stderr.setEncoding('utf8');
      child.stdout.on('data', (chunk) => { stdout += chunk; });
      child.stderr.on('data', (chunk) => { stderr += chunk; });
      if (options.input !== undefined) { child.stdin.on('error', () => {}); child.stdin.end(options.input); }
      else child.stdin.end();
    }

    let settled = false;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (options.signal) options.signal.removeEventListener('abort', onAbort);
      if (killTimer) clearTimeout(killTimer);
    };
    let killTimer = null;
    const onAbort = () => {
      try { child.kill('SIGTERM'); } catch { /* already gone */ }
      killTimer = setTimeout(() => { try { child.kill('SIGKILL'); } catch { /* gone */ } }, 3000);
      killTimer.unref?.();
    };
    const finish = (value) => { if (settled) return; settled = true; cleanup(); resolve(value); };
    const fail = (error) => { if (settled) return; settled = true; cleanup(); reject(error); };

    let timer = null;
    if (options.timeoutMs) {
      timer = setTimeout(() => {
        try { child.kill('SIGTERM'); } catch { /* gone */ }
        fail(new VibeCatError('SCTL_TIMEOUT', `sctl ${args[0] || ''} did not finish within ${options.timeoutMs} ms.`, {
          evidence: { args: redactArgs(args), timeoutMs: options.timeoutMs }, retryable: true,
          nextActions: ['Re-run the command, or raise the timeout.'],
        }));
      }, options.timeoutMs);
    }
    if (options.signal) options.signal.addEventListener('abort', onAbort, { once: true });

    child.on('error', (error) => {
      const errno = /** @type {{code?: string, message: string}} */ (error);
      if (errno && errno.code === 'ENOENT') fail(sctlNotFoundError());
      else fail(new VibeCatError('SCTL_SPAWN_FAILED', errno.message, { evidence: { code: errno.code }, retryable: true }));
    });
    child.on('close', (code, signal) => finish({ code, signal: signal || null, stdout, stderr }));
  });
}

// Arguments can carry secrets (cookie values, tokens). Keep evidence bounded and
// drop anything that looks like a credential-bearing flag value.
function redactArgs(args) {
  const secretFlags = new Set(['--with', '--replace', '--text', '--value', '--secret']);
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (secretFlags.has(args[i - 1]) || /^--(with|replace|text|value|secret)=/.test(arg)) { out.push('[REDACTED]'); continue; }
    out.push(arg.length > 120 ? `${arg.slice(0, 60)}…[${arg.length}]` : arg);
  }
  return out.slice(0, 24);
}

// ---------------------------------------------------------------------------
// Exit-code semantics (docs/cli.md "Exit codes")
// ---------------------------------------------------------------------------

const EXIT_REJECTED = 1;
const EXIT_VOIDED = 2;
const EXIT_ERROR = 3;

function parseSctlError(stderr) {
  const text = String(stderr || '').trim();
  if (/cannot connect to the sctl daemon/i.test(text)) {
    return { code: 'SCTL_DAEMON_UNREACHABLE', message: 'The sctl daemon is not running; start it with `sctl serve`.' };
  }
  const line = text.split(/\r?\n/).reverse().find((entry) => entry.startsWith('error:')) || text;
  const match = line.match(/^error:\s*([A-Z0-9_]+):\s*(.*)$/);
  if (match) return { code: match[1], message: match[2].trim() };
  return { code: null, message: line || 'sctl reported an error.' };
}

function daemonUnreachable() {
  return new VibeCatError('SCTL_DAEMON_UNREACHABLE', 'The sctl daemon is not reachable.', {
    retryable: true,
    nextActions: [
      'Start the daemon: `sctl serve`, or `sctl service start` when the background service is installed.',
      'Install the service with `sctl service install` to start it at login.',
      'Do not start a second daemon: it fights the user\'s service for the port.',
    ],
  });
}

/**
 * Map a failed sctl run onto a typed VibeCatError, preserving sctl's distinct
 * rejected / voided / error states. `what` is a short human label.
 */
function sctlError(result, what) {
  const parsed = parseSctlError(result.stderr);
  const label = what || 'sctl';
  if (parsed.code === 'SCTL_DAEMON_UNREACHABLE') return daemonUnreachable();
  if (result.code === EXIT_REJECTED) {
    return new VibeCatError('SCTL_APPROVAL_REJECTED', `${label} was rejected in the browser.`, {
      evidence: { sctlCode: parsed.code, sctlMessage: parsed.message }, retryable: false,
      nextActions: ['Approve the request in the browser and retry, or tell the user why it is needed.'],
    });
  }
  if (result.code === EXIT_VOIDED) {
    return new VibeCatError('SCTL_APPROVAL_VOIDED', `${label} was not decided in time, was cancelled, or the extension disconnected.`, {
      evidence: { sctlCode: parsed.code, sctlMessage: parsed.message, signal: result.signal }, retryable: true,
      nextActions: ['Retry the command; the approval window may still be open in the browser.'],
    });
  }
  return new VibeCatError(parsed.code ? `SCTL_${parsed.code}` : 'SCTL_COMMAND_FAILED', `${label} failed: ${parsed.message}`, {
    evidence: { exitCode: result.code, sctlCode: parsed.code }, retryable: true,
    nextActions: ['Run `vibecat sctl <command> --help` for the exact usage, then retry.'],
  });
}

// ---------------------------------------------------------------------------
// JSON calls
// ---------------------------------------------------------------------------

function parseJsonStdout(stdout, args) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try { return JSON.parse(text); } catch {
    throw new VibeCatError('SCTL_OUTPUT_NOT_JSON', `sctl ${args[0] || ''} did not return a JSON document.`, {
      evidence: { head: text.slice(0, 200) }, retryable: false,
    });
  }
}

/**
 * Run sctl with `-o json` appended and parse its result document.
 * @param {string[]} args
 * @param {{timeoutMs?: number, cwd?: string, input?: string, tolerate?: (result: SctlRunResult) => boolean}} [options]
 */
async function sctlJson(args, options = {}) {
  const jsonArgs = args.includes('-o') || args.includes('--output') ? args : [...args, '-o', 'json'];
  const result = await runSctl(jsonArgs, {
    cwd: options.cwd, timeoutMs: options.timeoutMs, input: options.input,
  });
  if (result.code !== 0) {
    if (options.tolerate && options.tolerate(result)) return { result: parseJsonStdout(result.stdout, args), raw: result, ok: false };
    throw sctlError(result, `sctl ${args.slice(0, 2).join(' ')}`);
  }
  return { result: parseJsonStdout(result.stdout, args), raw: result, ok: true };
}

// ---------------------------------------------------------------------------
// Transparent passthrough
// ---------------------------------------------------------------------------

let activePassthrough = null;

/**
 * Delegate to the installed sctl executable with complete transparency:
 * argv is forwarded untouched, stdio is inherited (nothing captured or logged),
 * the exit status is returned, and forwarding signals are relayed so the child
 * dies with the parent. No command allowlist is applied — every current and
 * future sctl command and flag passes through.
 *
 * @param {string[]} args  the sctl argv (without the leading `sctl`)
 * @param {{cwd?: string}} [options]
 * @returns {Promise<{code: number, signal: string|null}>}
 */
async function passthrough(args, options = {}) {
  const invocation = sctlInvocation(args);
  if (!invocation) throw sctlNotFoundError();

  const child = spawn(invocation.command, invocation.args, {
    cwd: options.cwd || process.cwd(),
    env: process.env,
    windowsHide: true,
    stdio: 'inherit',
  });
  activePassthrough = child;

  const forward = (signal) => {
    // Only forward while the child is alive; if it already exited, re-raise on
    // ourselves so the parent's exit status mirrors the signal.
    if (child.exitCode === null && child.signalCode === null) {
      try { child.kill(signal); } catch { /* gone */ }
    } else {
      process.kill(process.pid, signal);
    }
  };
  const signals = ['SIGINT', 'SIGTERM', 'SIGHUP'];
  for (const signal of signals) process.on(signal, forward);

  try {
    return await new Promise((resolve, reject) => {
      child.on('error', (error) => {
        const errno = /** @type {{code?: string, message: string}} */ (error);
        if (errno && errno.code === 'ENOENT') reject(sctlNotFoundError());
        else reject(new VibeCatError('SCTL_SPAWN_FAILED', errno.message, { retryable: true }));
      });
      child.on('close', (code, signal) => resolve({ code: code === null ? 1 : code, signal: signal || null }));
    });
  } finally {
    for (const signal of signals) process.removeListener(signal, forward);
    activePassthrough = null;
  }
}

function abortPassthrough() {
  if (activePassthrough && activePassthrough.exitCode === null) {
    try { activePassthrough.kill('SIGTERM'); } catch { /* gone */ }
  }
}

// ---------------------------------------------------------------------------
// Feature detection (installed sctl can be older than the docs)
// ---------------------------------------------------------------------------

const featureCache = new Map();

/** True when the installed sctl knows this command (e.g. `run`, `logs`, `service`). */
async function supportsCommand(name, options = {}) {
  if (!options.refresh && featureCache.has(name)) return featureCache.get(name);
  const executable = resolveSctl();
  if (!executable) return false;
  const result = await runSctl([name, '--help'], { timeoutMs: 10000 });
  const supported = result.code === 0 && !/unknown command/i.test(result.stderr || '');
  featureCache.set(name, supported);
  return supported;
}

async function version() {
  try {
    const { result } = await sctlJson(['version'], { timeoutMs: 10000 });
    return result;
  } catch { return null; }
}

/** Clear the in-process feature cache (used by tests that swap the fake sctl). */
function clearFeatureCache() { featureCache.clear(); }

// ---------------------------------------------------------------------------
// High-level operations used by VibeCat's own workflow
// ---------------------------------------------------------------------------

function pickArray(value, keys) {
  if (Array.isArray(value)) return value;
  if (value && typeof value === 'object') {
    for (const key of keys) if (Array.isArray(value[key])) return value[key];
  }
  return [];
}

/** `sctl status -o json` — daemon + connection status. Never throws for "not running". */
async function status() {
  const result = await runSctl(['status', '-o', 'json'], { timeoutMs: 15000 });
  if (result.code !== 0) {
    if (/cannot connect to the sctl daemon/i.test(result.stderr || '')) return { daemonRunning: false, raw: null };
    throw sctlError(result, 'sctl status');
  }
  const raw = parseJsonStdout(result.stdout, ['status']);
  return {
    daemonRunning: true,
    daemonVersion: raw && raw.daemonVersion || null,
    scriptcatConnected: Boolean(raw && (raw.extConnected || (Array.isArray(raw.scriptcats) && raw.scriptcats.some((item) => item.online)))),
    raw,
  };
}

/** Paired sctl Browser instances. */
async function listBrowsers() {
  const { result } = await sctlJson(['browsers']);
  return pickArray(result, ['browsers', 'instances', 'items']);
}

/**
 * Paired ScriptCat instances. Newer sctl exposes `scriptcats`; older sctl has
 * only the single legacy instance, described by `status -o json`.
 */
async function listScriptcats() {
  if (await supportsCommand('scriptcats')) {
    const { result } = await sctlJson(['scriptcats'], { tolerate: () => false });
    return { supported: true, instances: pickArray(result, ['scriptcats', 'instances', 'items']) };
  }
  const statusResult = await status();
  const legacy = statusResult.raw && Array.isArray(statusResult.raw.scriptcats) ? statusResult.raw.scriptcats : [];
  return { supported: false, instances: legacy };
}

/** Installed scripts (merged across online instances by newer sctl). */
async function listScripts(options = {}) {
  const args = ['get'];
  if (options.scriptcat) args.push('--scriptcat', options.scriptcat);
  const { result } = await sctlJson(args);
  return pickArray(result, ['scripts', 'items', 'list']);
}

/**
 * Locate an installed script by its stable identity. `@name` + `@namespace`
 * identify a script (see the ScriptCat userscript skill); the UUID is stable
 * across updates.
 */
function matchInstalled(scripts, identity) {
  const name = identity.name;
  const namespace = identity.namespace;
  return scripts.find((script) => {
    const f = script && (script.metadata || script);
    const scriptName = f && (f.name || f['@name']);
    const scriptNamespace = f && (f.namespace || f['@namespace']);
    if (scriptName !== name) return false;
    if (namespace && scriptNamespace && scriptNamespace !== namespace) return false;
    return true;
  }) || null;
}

async function findScript(identity, options = {}) {
  const scripts = await listScripts(options);
  return matchInstalled(scripts, identity);
}

/**
 * Install a local userscript file. Reinstalling with the same @name/@namespace
 * updates the script in place (same UUID, stored values preserved) — see the
 * ScriptCat skill dev-loop.
 * @returns {Promise<{uuid: string|null, name: string|null, enabled: boolean|null, raw: any}>}
 */
async function install(file, options = {}) {
  const args = ['install', file];
  if (options.scriptcat) args.push('--scriptcat', options.scriptcat);
  if (options.browser) args.push('--browser', options.browser);
  const { result } = await sctlJson(args, { timeoutMs: options.timeoutMs || 300000 });
  const doc = result || {};
  return { uuid: doc.uuid || null, name: doc.name || null, enabled: doc.enabled === undefined ? null : doc.enabled, raw: doc };
}

/**
 * Content-anchored edit. Each OLD must occur exactly once unless `replaceAll`.
 * @param {Array<{oldText: string, newText: string, replaceAll?: boolean}>} edits
 */
async function edit(uuid, edits, options = {}) {
  const args = ['edit', uuid];
  if (options.scriptcat) args.push('--scriptcat', options.scriptcat);
  const { result } = await sctlJson(args, {
    timeoutMs: options.timeoutMs || 300000,
    input: JSON.stringify(edits),
  });
  return { raw: result, ok: true };
}

/** Read one script's raw source (`sctl get <uuid> -o source`). */
async function getSource(uuid, options = {}) {
  const args = ['get', uuid, '-o', 'source'];
  if (options.scriptcat) args.push('--scriptcat', options.scriptcat);
  const result = await runSctl(args, { timeoutMs: options.timeoutMs || 300000 });
  if (result.code !== 0) throw sctlError(result, 'sctl get <uuid> -o source');
  return result.stdout;
}

async function enumerateTabs(browser) {
  const args = ['tabs', 'list'];
  if (browser) args.push('--browser', browser);
  const { result } = await sctlJson(args);
  return pickArray(result, ['tabs', 'items', 'list']);
}

async function openTab(url, options = {}) {
  const args = ['tabs', 'open', url];
  if (options.background) args.push('--background');
  if (options.browser) args.push('--browser', options.browser);
  const { result } = await sctlJson(args, { timeoutMs: options.timeoutMs || 60000 });
  return { tabId: result && result.tabId, raw: result };
}

function tabArgs(browser) { return browser ? ['--browser', browser] : []; }

/** Evaluate a JavaScript expression in a tab's page (sctl page eval). */
async function pageEval(expression, options = {}) {
  const args = ['page', 'eval', expression, ...(options.ref ? [options.ref] : [])];
  if (options.tab !== undefined && options.tab !== null) args.push('--tab', String(options.tab));
  args.push(...tabArgs(options.browser));
  if (options.activate) args.push('--activate');
  const { result } = await sctlJson(args, { timeoutMs: options.timeoutMs || 30000 });
  return result;
}

async function pageReload(options = {}) {
  const args = ['page', 'reload'];
  if (options.tab !== undefined && options.tab !== null) args.push('--tab', String(options.tab));
  args.push(...tabArgs(options.browser));
  if (options.timeout) args.push('--timeout', options.timeout);
  const { result } = await sctlJson(args, { timeoutMs: options.timeoutMs || 60000 });
  return result;
}

async function pageSnapshot(options = {}) {
  const args = ['page', 'snapshot'];
  if (options.root) args.push('--root', options.root);
  if (options.tab !== undefined && options.tab !== null) args.push('--tab', String(options.tab));
  args.push(...tabArgs(options.browser));
  const result = await runSctl(args, { timeoutMs: options.timeoutMs || 30000 });
  if (result.code !== 0) throw sctlError(result, 'sctl page snapshot');
  return result.stdout;
}

async function pageScreenshot(outputPath, options = {}) {
  const args = ['page', 'screenshot', '-f', outputPath];
  if (options.full) args.push('--full');
  if (options.ref) args.push(options.ref);
  if (options.selector) args.push('--selector', options.selector);
  if (options.format) args.push('--format', options.format);
  if (options.tab !== undefined && options.tab !== null) args.push('--tab', String(options.tab));
  args.push(...tabArgs(options.browser));
  const { result } = await sctlJson(args, { timeoutMs: options.timeoutMs || 60000 });
  return result;
}

async function debugStart(options = {}) {
  const args = ['debug', 'start'];
  if (options.tab !== undefined && options.tab !== null) args.push('--tab', String(options.tab));
  args.push(...tabArgs(options.browser));
  await sctlJson(args, { timeoutMs: options.timeoutMs || 30000 });
}

async function debugStop(options = {}) {
  const args = ['debug', 'stop'];
  if (options.all) args.push('--all');
  else if (options.tab !== undefined && options.tab !== null) args.push('--tab', String(options.tab));
  args.push(...tabArgs(options.browser));
  await sctlJson(args, { timeoutMs: options.timeoutMs || 30000 });
}

/**
 * Read a tab's console / exception / browser records. Returns the normalised
 * `{ records, next, dropped }` shape regardless of the raw document layout.
 */
async function debugConsole(options = {}) {
  const args = ['debug', 'console'];
  if (options.level) args.push('--level', options.level);
  if (options.text) args.push('--text', options.text);
  if (options.after !== undefined && options.after !== null) args.push('--after', String(options.after));
  if (options.limit) args.push('--limit', String(options.limit));
  if (options.tab !== undefined && options.tab !== null) args.push('--tab', String(options.tab));
  args.push(...tabArgs(options.browser));
  const { result } = await sctlJson(args, { timeoutMs: options.timeoutMs || 30000 });
  return {
    records: pickArray(result, ['records', 'console', 'messages', 'items']),
    next: result && (result.next !== undefined ? result.next : null),
    dropped: result && (result.dropped || 0),
    raw: result,
  };
}

async function debugNetwork(options = {}) {
  const args = ['debug', 'network'];
  if (options.url) args.push('--url', options.url);
  if (options.type) args.push('--type', options.type);
  if (options.failed) args.push('--failed');
  if (options.limit) args.push('--limit', String(options.limit));
  if (options.tab !== undefined && options.tab !== null) args.push('--tab', String(options.tab));
  args.push(...tabArgs(options.browser));
  const { result } = await sctlJson(args, { timeoutMs: options.timeoutMs || 30000 });
  return { records: pickArray(result, ['requests', 'records', 'items']), raw: result };
}

async function detachPage(options = {}) {
  const args = ['page', 'detach'];
  if (options.all) args.push('--all');
  else if (options.tab !== undefined && options.tab !== null) args.push('--tab', String(options.tab));
  args.push(...tabArgs(options.browser));
  await sctlJson(args, { timeoutMs: options.timeoutMs || 30000 });
}

/**
 * Run a background or scheduled script once. Requires a newer sctl.
 * Delivery-vs-runtime: a run ending in `error` still exits 0 (the exit code
 * reports the request, not the script) — the status is in the payload.
 */
async function runScript(uuid, options = {}) {
  if (!(await supportsCommand('run'))) {
    throw new VibeCatError('SCTL_RUN_UNSUPPORTED', 'The installed sctl has no `run` command (it is newer than this version).', {
      retryable: false,
      nextActions: ['Upgrade sctl, or run the script from ScriptCat for this case.'],
    });
  }
  const args = ['run', uuid];
  if (options.timeout) args.push('--timeout', options.timeout);
  if (options.noWait) args.push('--no-wait');
  if (options.scriptcat) args.push('--scriptcat', options.scriptcat);
  const { result } = await sctlJson(args, { timeoutMs: options.timeoutMs || 300000 });
  return result;
}

async function scriptLogs(uuid, options = {}) {
  if (!(await supportsCommand('logs'))) {
    throw new VibeCatError('SCTL_LOGS_UNSUPPORTED', 'The installed sctl has no `logs` command (it is newer than this version).', {
      retryable: false,
      nextActions: ['Upgrade sctl, or read the script\'s log in ScriptCat.'],
    });
  }
  const args = ['logs', uuid];
  if (options.since) args.push('--since', options.since);
  if (options.level) args.push('--level', options.level);
  if (options.text) args.push('--text', options.text);
  if (options.limit) args.push('--limit', String(options.limit));
  if (options.scriptcat) args.push('--scriptcat', options.scriptcat);
  const { result } = await sctlJson(args, { timeoutMs: options.timeoutMs || 60000 });
  return result;
}

module.exports = {
  // discovery / invocation
  resolveSctl, sctlCandidates, runSctl, sctlJson, redactArgs, sctlError, parseSctlError,
  // passthrough
  passthrough, abortPassthrough,
  // feature detection
  supportsCommand, version, clearFeatureCache,
  // workflow operations
  status, listBrowsers, listScriptcats, listScripts, matchInstalled, findScript,
  install, edit, getSource,
  enumerateTabs, openTab,
  pageEval, pageReload, pageSnapshot, pageScreenshot, debugStart, debugStop, debugConsole, debugNetwork, detachPage,
  runScript, scriptLogs,
};
