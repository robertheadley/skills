'use strict';

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const sctl = require('../src/sctl');
const sync = require('../src/sync');
const { resolveProject } = require('../src/project');
const { writeState, readState } = require('../src/state');

const FAKE = path.resolve(__dirname, 'helpers', 'fake-sctl.js');
const sha256 = (text) => crypto.createHash('sha256').update(text).digest('hex');

function bundle({ name = 'Demo', namespace = 'vibecat.demo', type = 'page', body = "console.log('demo');" } = {}) {
  const typeLine = type === 'background' ? '// @background\n' : type === 'scheduled' ? '// @crontab * * * * *\n' : '';
  return `// ==UserScript==\n// @name         ${name}\n// @namespace    ${namespace}\n// @version      1.0.0\n${typeLine}// @match        https://example.com/*\n// ==/UserScript==\n${body}\n`;
}

function fixture(t, scenario = {}, options = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vibecat-sync-'));
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'vibecat-sync-runtime-'));
  const source = options.source || bundle(options.bundle);
  fs.writeFileSync(path.join(directory, 'demo.user.js'), source);
  fs.writeFileSync(path.join(directory, 'vibecat.config.cjs'), "module.exports={entry:'demo.user.js',output:'demo.user.js'}");
  const scenarioPath = path.join(directory, 'scenario.json');
  const full = {
    supported: ['status', 'browsers', 'scriptcats', 'get', 'install', 'edit', 'page', 'tabs', 'debug'],
    ...scenario,
    responses: {
      status: { daemonVersion: '0.2.0', extConnected: true },
      scriptcats: [{ name: 'default', online: true, product: 'ScriptCat' }],
      browsers: [{ name: 'local', online: true }],
      get: [],
      install: { uuid: 'uuid-1', name: 'Demo', enabled: true },
      'tabs list': { tabs: [{ tabId: 7, url: 'https://example.com/page' }] },
      ...(scenario.responses || {}),
    },
  };
  fs.writeFileSync(scenarioPath, JSON.stringify(full));

  const previous = { bin: process.env.SCTL_BIN, scenario: process.env.FAKE_SCTL_SCENARIO, runtime: process.env.VIBECAT_RUNTIME_DIR };
  process.env.SCTL_BIN = FAKE; process.env.FAKE_SCTL_SCENARIO = scenarioPath; process.env.VIBECAT_RUNTIME_DIR = runtime;
  sctl.resolveSctl({ refresh: true }); sctl.clearFeatureCache();
  t.after(() => {
    if (previous.bin === undefined) delete process.env.SCTL_BIN; else process.env.SCTL_BIN = previous.bin;
    if (previous.scenario === undefined) delete process.env.FAKE_SCTL_SCENARIO; else process.env.FAKE_SCTL_SCENARIO = previous.scenario;
    if (previous.runtime === undefined) delete process.env.VIBECAT_RUNTIME_DIR; else process.env.VIBECAT_RUNTIME_DIR = previous.runtime;
    sctl.resolveSctl({ refresh: true }); sctl.clearFeatureCache();
    fs.rmSync(directory, { recursive: true, force: true }); fs.rmSync(runtime, { recursive: true, force: true });
  });
  return { directory, project: resolveProject(directory), source };
}

// ---------------------------------------------------------------------------
// Identity and instance selection
// ---------------------------------------------------------------------------

test('scriptIdentity reads the stable @name/@namespace and the script type', (t) => {
  const f = fixture(t);
  const page = sync.scriptIdentity(f.project, f.source);
  assert.deepEqual({ name: page.name, namespace: page.namespace, type: page.type }, { name: 'Demo', namespace: 'vibecat.demo', type: 'page' });
  const background = sync.scriptIdentity(f.project, bundle({ type: 'background' }));
  assert.equal(background.type, 'background');
  const scheduled = sync.scriptIdentity(f.project, bundle({ type: 'scheduled' }));
  assert.equal(scheduled.type, 'scheduled');
});

test('selectInstance auto-selects one online instance, refuses to guess among several, and reports none', () => {
  assert.throws(() => sync.selectInstance([], null, 'scriptcat'), (error) => error.code === 'SCRIPTCAT_NOT_CONNECTED');
  const single = sync.selectInstance([{ name: 'only', online: true }], null, 'scriptcat');
  assert.equal(single.instance.name, 'only');
  assert.throws(() => sync.selectInstance([{ name: 'a', online: true }, { name: 'b', online: true }], null, 'scriptcat'), (error) => error.code === 'SCRIPTCAT_AMBIGUOUS' && error.nextActions.some((action) => action.includes('--scriptcat')));
  const explicit = sync.selectInstance([{ name: 'a', online: true }, { name: 'b', online: true }], 'b', 'scriptcat');
  assert.equal(explicit.target, 'b');
});

test('matchStateFor classifies a tab URL against @match patterns', () => {
  assert.equal(sync.matchStateFor(['https://example.com/*'], { url: 'https://example.com/x' }), 'matched');
  assert.equal(sync.matchStateFor(['https://example.com/*'], { url: 'https://other.test/' }), 'mismatched');
  assert.equal(sync.matchStateFor(['https://example.com/*'], null), 'no_tab');
  assert.equal(sync.matchStateFor(['https://example.com/*'], null, { tabCount: 2 }), 'mismatched');
  assert.equal(sync.matchStateFor([], null), 'no_patterns');
});

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

test('deliver installs the bundle and records the UUID + source baseline', async (t) => {
  const f = fixture(t);
  const delivered = await sync.deliver(f.project, {});
  assert.equal(delivered.uuid, 'uuid-1');
  assert.equal(delivered.strategy, 'install');
  assert.equal(delivered.identity.type, 'page');
  assert.equal(delivered.hash, sha256(f.source));
  const state = readState(f.project.projectPath);
  assert.equal(state.installed.uuid, 'uuid-1');
  assert.equal(state.installed.sourceHash, sha256(f.source));
  assert.equal(state.installed.type, 'page');
});

test('deliver refuses to overwrite an installed script that changed outside VibeCat', async (t) => {
  const f = fixture(t, { responses: { get: [{ uuid: 'uuid-1', name: 'Demo', namespace: 'vibecat.demo' }], source: "// ==UserScript==\n// @name Demo\n// @namespace vibecat.demo\n// @version 2.0.0\n// ==/UserScript==\n// edited in ScriptCat\n" } });
  writeState(f.project.projectPath, { installed: { uuid: 'uuid-1', name: 'Demo', namespace: 'vibecat.demo', sourceHash: 'baseline-that-does-not-match', type: 'page' } });
  await assert.rejects(() => sync.deliver(f.project, {}), (error) => error.code === 'SOURCE_CONFLICT' && error.evidence.uuid === 'uuid-1');
});

test('deliver --force overwrites a conflicting installed script deliberately', async (t) => {
  const f = fixture(t, { responses: { get: [{ uuid: 'uuid-1', name: 'Demo', namespace: 'vibecat.demo' }], source: 'externally edited' } });
  writeState(f.project.projectPath, { installed: { uuid: 'uuid-1', name: 'Demo', namespace: 'vibecat.demo', sourceHash: 'different', type: 'page' } });
  const delivered = await sync.deliver(f.project, { force: true });
  assert.equal(delivered.uuid, 'uuid-1');
});

test('deliver reports a bundle above the single-install frame limit with actionable guidance', async (t) => {
  const padding = 'x'.repeat(sync.INSTALL_SAFE_LIMIT + 1024);
  const f = fixture(t, {}, { source: bundle({ body: `// ${padding}\nconsole.log('big');` }) });
  await assert.rejects(() => sync.deliver(f.project, {}), (error) => error.code === 'SCTL_BUNDLE_TOO_LARGE' && error.nextActions.some((action) => action.includes('vibecat edit')));
});

test('deliver uses the bounded sctl edit strategy for an oversized change when edits are supplied', async (t) => {
  const padding = 'x'.repeat(sync.INSTALL_SAFE_LIMIT + 1024);
  const f = fixture(t, { responses: { get: [{ uuid: 'uuid-1', name: 'Demo', namespace: 'vibecat.demo' }], source: 'old source' } }, { source: bundle({ body: `// ${padding}\nconsole.log('big');` }) });
  writeState(f.project.projectPath, { installed: { uuid: 'uuid-1', name: 'Demo', namespace: 'vibecat.demo', sourceHash: sha256('old source'), type: 'page' } });
  const delivered = await sync.deliver(f.project, { edits: [{ oldText: 'console.log(1)', newText: 'console.log(2)' }] });
  assert.equal(delivered.strategy, 'edit');
});

// ---------------------------------------------------------------------------
// Delivery is not execution
// ---------------------------------------------------------------------------

test('pushProject reports delivery, reload and execution as distinct states', async (t) => {
  const f = fixture(t);
  const hash = sha256(f.source);
  fs.writeFileSync(path.join(f.directory, 'scenario.json'), JSON.stringify({
    supported: ['status', 'browsers', 'scriptcats', 'get', 'install', 'page', 'tabs'],
    responses: {
      status: { extConnected: true }, scriptcats: [{ name: 'default', online: true }], browsers: [{ name: 'local', online: true }],
      get: [], install: { uuid: 'uuid-1', name: 'Demo', enabled: true },
      'tabs list': { tabs: [{ tabId: 7, url: 'https://example.com/page' }] },
      'page eval': { result: JSON.stringify({ __vibecat: hash }), tabId: 7 },
      'page reload': { tabId: 7 },
    },
  }));
  const pushed = await sync.pushProject(f.project, { reload: true });
  assert.equal(pushed.deliveryState, 'DELIVERED');
  assert.equal(pushed.reloadState, 'RELOADED');
  assert.equal(pushed.executionState, 'EXECUTED');
  assert.equal(pushed.tabId, 7);
});

test('pushProject does not claim execution when the intended tab runs a different build', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.directory, 'scenario.json'), JSON.stringify({
    supported: ['status', 'browsers', 'scriptcats', 'get', 'install', 'page', 'tabs'],
    responses: {
      status: { extConnected: true }, scriptcats: [{ name: 'default', online: true }], browsers: [{ name: 'local', online: true }],
      get: [], install: { uuid: 'uuid-1', name: 'Demo', enabled: true },
      'tabs list': { tabs: [{ tabId: 7, url: 'https://example.com/page' }] },
      'page eval': { result: JSON.stringify({ __vibecat: 'a-different-hash' }), tabId: 7 },
    },
  }));
  await assert.rejects(() => sync.pushProject(f.project, {}), (error) => error.code === 'BROWSER_EXECUTION_NOT_ACKNOWLEDGED' && error.evidence.matchState === 'matched' && error.evidence.observedHash === 'a-different-hash');
});

test('pushProject distinguishes a mismatched tab from no tab at all', async (t) => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.directory, 'scenario.json'), JSON.stringify({
    supported: ['status', 'browsers', 'scriptcats', 'get', 'install', 'page', 'tabs'],
    responses: {
      status: { extConnected: true }, scriptcats: [{ name: 'default', online: true }], browsers: [{ name: 'local', online: true }],
      get: [], install: { uuid: 'uuid-1', name: 'Demo', enabled: true },
      'tabs list': { tabs: [{ tabId: 9, url: 'https://elsewhere.test/' }] },
    },
  }));
  await assert.rejects(() => sync.pushProject(f.project, {}), (error) => error.code === 'BROWSER_EXECUTION_NOT_ACKNOWLEDGED' && error.evidence.matchState === 'mismatched');
});

test('a background script is not verified through a page marker', async (t) => {
  const f = fixture(t, {}, { source: bundle({ type: 'background' }) });
  const verification = await sync.verifyExecution(f.project, {});
  assert.equal(verification.applicable, false);
  assert.equal(verification.type, 'background');
});

test('multiple online ScriptCat instances require an explicit target', async (t) => {
  const f = fixture(t, { responses: { scriptcats: [{ name: 'chrome', online: true }, { name: 'edge', online: true }] } });
  await assert.rejects(() => sync.deliver(f.project, {}), (error) => error.code === 'SCRIPTCAT_AMBIGUOUS');
});
