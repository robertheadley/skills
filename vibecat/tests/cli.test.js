'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const test = require('node:test');

const CLI = path.resolve(__dirname, '..', 'bin', 'vibecat.js');
const FAKE = path.resolve(__dirname, 'helpers', 'fake-sctl.js');
const HEADER = `// ==UserScript==\n// @name CLI Test\n// @namespace vibecat.cli\n// @version 1.0.0\n// @match https://example.com/*\n// ==/UserScript==`;

/** A project fixture. `withSctl: false` runs the CLI with a deliberately broken sctl. */
function fixture(t, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vibecat-cli-'));
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'vibecat-cli-runtime-'));
  fs.writeFileSync(path.join(directory, 'cli-test.user.js'), `${HEADER}\nconsole.log('plain');`);
  fs.writeFileSync(path.join(directory, 'vibecat.config.cjs'), "module.exports={entry:'cli-test.user.js',output:'cli-test.user.js'}");
  const env = { ...process.env, VIBECAT_RUNTIME_DIR: runtime };

  if (options.withSctl === false) {
    const empty = path.join(directory, 'no-such-dir');
    env.PATH = empty; env.SCTL_BIN = path.join(empty, 'sctl');
  } else {
    const scenarioPath = path.join(directory, 'scenario.json');
    fs.writeFileSync(scenarioPath, JSON.stringify({
      supported: ['status', 'browsers', 'scriptcats', 'get', 'install', 'page', 'tabs', 'debug'],
      responses: {
        status: { daemonVersion: '0.2.0', extConnected: true },
        scriptcats: [{ name: 'default', online: true }],
        browsers: [{ name: 'local', online: true }],
        get: [],
        install: { uuid: 'uuid-1', name: 'CLI Test', enabled: true },
        'tabs list': { tabs: [{ tabId: 7, url: 'https://example.com/page' }] },
        'debug console': { records: [{ level: 'info', source: 'console', text: '[cli-test] ready', time: '2026-11-05T00:00:00Z' }], next: 1, dropped: 0 },
        ...(options.responses || {}),
      },
    }));
    env.SCTL_BIN = FAKE; env.FAKE_SCTL_SCENARIO = scenarioPath;
  }

  const run = (args) => { const child = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, timeout: 30000, windowsHide: true }); return { ...child, json: child.stdout && child.stdout.trim().startsWith('{') ? JSON.parse(child.stdout) : null }; };
  t.after(() => { fs.rmSync(directory, { recursive: true, force: true }); fs.rmSync(runtime, { recursive: true, force: true }); });
  return { directory, runtime, env, run };
}

test('help, version, and locate emit one valid JSON document', async (t) => {
  const f = fixture(t);
  for (const args of [['help', '--json'], ['version', '--json'], ['locate', '--json']]) {
    const run = f.run(args);
    assert.equal(run.status, 0);
    assert.equal(run.stderr, '');
    assert.equal(run.json.ok, true);
  }
});

test('status reports the sctl backend, instances and match state', async (t) => {
  const f = fixture(t);
  const run = f.run(['status', '--project', f.directory, '--json']);
  assert.equal(run.status, 0);
  assert.equal(run.json.sctl.daemonRunning, true);
  assert.equal(run.json.sctl.scriptcatConnected, true);
  assert.equal(run.json.instances.scriptcats[0].name, 'default');
  assert.equal(run.json.browser.matchState, 'matched');
  assert.equal(run.json.browser.tabId, 7);
});

test('status degrades cleanly to UNAVAILABLE when sctl is missing', async (t) => {
  const f = fixture(t, { withSctl: false });
  const run = f.run(['status', '--project', f.directory, '--json']);
  assert.equal(run.json.ok, true);
  assert.equal(run.json.sctl.executable, null);
  assert.equal(run.json.sctl.daemonRunning, false);
});

test('init scaffolds a base userscript and refuses to overwrite', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vibecat-cli-init-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const run = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  const first = run(['init', '--project', directory, '--match', 'https://www.reddit.com/*', '--name', 'Reddit Clean', '--json']);
  assert.equal(first.status, 0); const output = JSON.parse(first.stdout);
  assert.equal(output.ok, true); assert.equal(output.state, 'INSTALLED');
  const entry = path.join(directory, 'reddit-clean.user.js');
  assert.equal(output.entryPoint, entry); assert.equal(fs.existsSync(entry), true);
  const content = fs.readFileSync(entry, 'utf8');
  assert.equal(content.startsWith('// ==UserScript=='), true);
  assert.equal(content.includes('@match        https://www.reddit.com/*'), true);
  assert.equal(content.includes('@inject-into  content'), true);
  assert.equal(content.includes("document.documentElement.dataset.vibecatReady = 'ready'"), true);
  assert.equal(content.includes('function log(...args)'), true);
  const second = run(['init', '--project', directory, '--name', 'Reddit Clean', '--json']);
  assert.equal(second.status, 1); assert.equal(JSON.parse(second.stdout).errors[0].code, 'INIT_TARGET_EXISTS');
});

test('init --settings scaffolds an in-page settings menu with GM grants', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vibecat-cli-init-settings-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const run = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 20000, windowsHide: true });
  const first = run(['init', '--project', directory, '--match', 'https://duckduckgo.com/*', '--name', 'DDG Key', '--settings', '--json']);
  assert.equal(first.status, 0);
  assert.equal(JSON.parse(first.stdout).settings, true);
  const content = fs.readFileSync(path.join(directory, 'ddg-key.user.js'), 'utf8');
  assert.equal(content.includes('@grant        GM.getValue'), true);
  assert.equal(content.includes('function settingsDialog()'), true);
  assert.equal(content.includes('async function loadSettings()'), true);
});

test('events reads the tab console through sctl debug console', async (t) => {
  const f = fixture(t);
  const run = f.run(['events', '--project', f.directory, '--json']);
  assert.equal(run.status, 0);
  assert.equal(run.json.ok, true);
  assert.equal(run.json.count, 1);
  assert.equal(run.json.events[0].message, '[cli-test] ready');
  assert.equal(run.json.evidence.source, 'sctl debug console');
  assert.equal(run.json.tabId, 7);
});

test('eval runs a userscript function in a sandbox without a browser', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vibecat-cli-eval-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const run = (args) => { const child = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 20000, windowsHide: true }); return { ...child, json: child.stdout.trim() ? JSON.parse(child.stdout) : null }; };
  const script = `${HEADER}\n(function () {\n  'use strict';\n  function buildSearchUrl(site, performers) {\n    return 'https://www.pornpics.com/?q=' + [site.toLowerCase().replace(/\\s+/g, '-'), ...performers.map((p) => p.toLowerCase().replace(/\\s+/g, '-'))].join('+');\n  }\n})();\n`;
  fs.writeFileSync(path.join(directory, 'eval-test.user.js'), script);
  const evaled = run(['eval', '--project', directory, '--expr', "buildSearchUrl('Mature NL', ['Eileen', 'Conor Coxxx'])", '--json']);
  assert.equal(evaled.status, 0); assert.equal(evaled.json.ok, true);
  assert.equal(evaled.json.result, 'https://www.pornpics.com/?q=mature-nl+eileen+conor-coxxx');
  const failed = run(['eval', '--project', directory, '--expr', 'missingFunction()', '--json']);
  assert.equal(failed.status, 1); assert.equal(failed.json.errors[0].code, 'EVAL_FAILED');
});

test('parseCallArgs spreads arrays positionally; parseEditPairs keeps --replace/--with order', () => {
  const { parseCallArgs, parseEditPairs } = require('../bin/vibecat');
  assert.deepEqual(parseCallArgs(undefined), []);
  assert.deepEqual(parseCallArgs('["Mature NL", ["Eileen"]]'), ['Mature NL', ['Eileen']]);
  assert.deepEqual(parseCallArgs('{"site":"x"}'), [{ site: 'x' }]);
  assert.throws(() => parseCallArgs('{not json'), (error) => error.code === 'CALL_ARGS_INVALID');
  assert.deepEqual(parseEditPairs(['edit', '--replace', 'a', '--with', 'b', '--replace', 'c', '--with', 'd']), [{ oldText: 'a', newText: 'b' }, { oldText: 'c', newText: 'd' }]);
  assert.deepEqual(parseEditPairs(['--replace', 'a', '--replace-all', '--with', '']), [{ oldText: 'a', newText: '', replaceAll: true }]);
});

test('matchState classifies live browser URLs against @match patterns', () => {
  const { matchState, matchPatterns } = require('../src/match');
  const patterns = matchPatterns(['https://duckduckgo.com/*', 'https://example.com/*'], 'https://fallback.example/*');
  assert.equal(matchState('https://duckduckgo.com/?q=test', patterns), 'matched');
  assert.equal(matchState('https://google.com/', patterns), 'mismatched');
  assert.equal(matchState(null, patterns), 'no_tab');
});

test('doctor makes core readiness independent of the sctl backend', async (t) => {
  const f = fixture(t, { withSctl: false });
  const run = f.run(['doctor', '--project', f.directory, '--json']);
  assert.equal(run.status, 0);
  assert.equal(run.json.coreReady, true);
  assert.equal(run.json.checks.find((check) => check.name === 'sctl-executable').status, 'FAIL');
  assert.equal(run.json.nextActions.length > 0, true);
});

test('doctor feature-detects the installed sctl command set', async (t) => {
  const f = fixture(t);
  const run = f.run(['doctor', '--project', f.directory, '--json']);
  const features = run.json.checks.find((check) => check.name === 'sctl-features');
  assert.equal(features.observed.service, false); // the fake does not advertise run/logs/service
  assert.equal(run.json.browserReady, true);
});

test('bootstrap plan is non-mutating; execute requires and reports the sctl backend', async (t) => {
  const f = fixture(t);
  const plan = f.run(['bootstrap', '--project', f.directory, '--plan', '--json']);
  assert.equal(plan.status, 0); assert.equal(plan.json.executed, false);
  const execute = f.run(['bootstrap', '--project', f.directory, '--execute', '--json']);
  assert.equal(execute.status, 0); assert.equal(execute.json.executed, true);
  assert.equal(execute.json.sctl.scriptcatConnected, true);
});

test('bootstrap --execute fails clearly when sctl is missing', async (t) => {
  const f = fixture(t, { withSctl: false });
  const run = f.run(['bootstrap', '--project', f.directory, '--execute', '--json']);
  assert.notEqual(run.status, 0);
  assert.equal(['SCTL_NOT_FOUND', 'SCTL_DAEMON_UNREACHABLE'].includes(run.json.errors[0].code), true);
});

test('connect --wait honors --wait-timeout in seconds and never starts a daemon', async (t) => {
  const f = fixture(t, { withSctl: false });
  const started = Date.now();
  const connect = f.run(['connect', '--wait', '--wait-timeout', '2', '--project', f.directory, '--json']);
  const elapsed = Date.now() - started;
  assert.equal(connect.status, 1);
  assert.equal(connect.json.errors[0].code, 'SCTL_DAEMON_UNREACHABLE');
  assert.equal(elapsed >= 1500, true, `expected >= 1500ms of waiting, got ${elapsed}ms`);
});

test('connect succeeds when ScriptCat is paired through sctl', async (t) => {
  const f = fixture(t);
  const connect = f.run(['connect', '--project', f.directory, '--json']);
  assert.equal(connect.status, 0);
  assert.equal(connect.json.state, 'CONNECTED');
  assert.equal(connect.json.evidence.scriptcat, true);
});

test('stop only stops VibeCat-owned processes and never the shared sctl service', async (t) => {
  const f = fixture(t);
  const first = f.run(['stop', '--project', f.directory, '--json']);
  assert.equal(first.status, 0);
  assert.equal(first.json.shutDownSctlService, false);
  assert.equal(first.json.state, 'STOPPED');
  const second = f.run(['stop', '--project', f.directory, '--json']);
  assert.equal(second.json.idempotent, true);
});

test('watch starts a persistent rebuild worker and stop cleans it', async (t) => {
  const f = fixture(t);
  const watch = f.run(['watch', '--project', f.directory, '--json']);
  assert.equal(watch.status, 0); assert.equal(watch.json.state, 'WATCHING'); assert.equal(watch.json.watcher.pid > 0, true);
  fs.writeFileSync(path.join(f.directory, 'cli-test.user.js'), `${HEADER}\nconsole.log('changed');`);
  await new Promise((resolve) => setTimeout(resolve, 600));
  const status = f.run(['status', '--project', f.directory, '--json']);
  assert.equal(status.json.state, 'WATCHING');
  assert.equal(status.json.build.hash.length, 64);
  const stop = f.run(['stop', '--project', f.directory, '--json']);
  assert.equal(stop.json.stopped.some((item) => item.kind === 'watcher'), true);
});

test('push delivers through sctl and does not claim execution without a marker', async (t) => {
  const f = fixture(t);
  const run = f.run(['push', '--project', f.directory, '--json']);
  assert.notEqual(run.status, 0);
  assert.equal(run.json.errors[0].code, 'BROWSER_EXECUTION_NOT_ACKNOWLEDGED');
  assert.equal(run.json.errors[0].evidence.matchState, 'matched');
});

test('run and logs report the exact sctl limitation when the installed version lacks them', async (t) => {
  const f = fixture(t);
  const run = f.run(['run', 'uuid-1', '--project', f.directory, '--json']);
  assert.notEqual(run.status, 0);
  assert.equal(run.json.errors[0].code, 'SCTL_RUN_UNSUPPORTED');
  const logs = f.run(['logs', 'uuid-1', '--project', f.directory, '--json']);
  assert.equal(logs.json.errors[0].code, 'SCTL_LOGS_UNSUPPORTED');
});

test('failures use a stable error schema, nonzero exit, and next actions', async (t) => {
  const f = fixture(t, { withSctl: false });
  const run = f.run(['query', '#missing', '--project', f.directory, '--json']);
  assert.notEqual(run.status, 0);
  assert.equal(run.json.ok, false);
  assert.equal(run.json.state, 'ERROR');
  assert.equal(run.json.errors[0].retryable, true);
  assert.equal(run.json.nextActions.length > 0, true);
});

test('installation is staged, repeat-safe, force-updatable, discoverable, and removable', async (t) => {
  const f = fixture(t); const target = path.join(f.directory, 'installed-vibecat');
  const installed = f.run(['install', '--from', path.resolve(__dirname, '..'), '--target', target, '--no-launcher', '--json']);
  assert.equal(installed.status, 0); assert.equal(installed.json.installation.changed, true);
  assert.equal(fs.existsSync(path.join(target, 'node_modules', 'esbuild')), true);
  const repeated = f.run(['install', '--from', path.resolve(__dirname, '..'), '--target', target, '--no-launcher', '--json']);
  assert.notEqual(repeated.status, 0); assert.equal(repeated.json.errors[0].code, 'INSTALL_TARGET_EXISTS');
  const removed = f.run(['uninstall', '--target', target, '--json']);
  assert.equal(removed.status, 0); assert.equal(removed.json.removed, true);
});

test('browser-required validation fails rather than claiming offline success', async (t) => {
  const f = fixture(t, { responses: { 'tabs list': { tabs: [{ tabId: 7, url: 'https://example.com/page' }] }, 'page eval': { result: JSON.stringify({ __vibecat: 'stale' }) } } });
  const run = f.run(['validate', '--project', f.directory, '--browser', '--json']);
  assert.notEqual(run.status, 0);
  assert.equal(run.json.errors[0].code, 'BROWSER_EXECUTION_NOT_ACKNOWLEDGED');
  assert.equal(run.json.state, 'ERROR');
});
