'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');

const inspect = require('../src/inspect');
const sctl = require('../src/sctl');
const { resolveProject } = require('../src/project');

const FAKE = path.resolve(__dirname, 'helpers', 'fake-sctl.js');

function fixture(t, responses = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vibecat-inspect-'));
  const runtime = fs.mkdtempSync(path.join(os.tmpdir(), 'vibecat-inspect-runtime-'));
  fs.writeFileSync(path.join(directory, 'demo.user.js'), `// ==UserScript==\n// @name Demo\n// @namespace vibecat.demo\n// @version 1.0.0\n// @match https://example.com/*\n// ==/UserScript==\nconsole.log('demo');\n`);
  const scenarioPath = path.join(directory, 'scenario.json');
  fs.writeFileSync(scenarioPath, JSON.stringify({ supported: ['status', 'page'], responses: { 'tabs list': { tabs: [{ tabId: 7, url: 'https://example.com/' }] }, 'page eval': { result: JSON.stringify({ __vibecat: null }), tabId: 7 }, ...responses } }));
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
  return { directory, project: resolveProject(directory), scenarioPath };
}

function envelope(payload) { return { result: JSON.stringify({ __vibecat: payload }), tabId: 7, contentTrust: 'untrusted-page-content' }; }
function setPageResult(f, payload) { fs.writeFileSync(f.scenarioPath, JSON.stringify({ supported: ['status', 'page'], responses: { 'page eval': envelope(payload) } })); }

test('extractPageValue deep-searches the sctl envelope for the page marker', () => {
  assert.deepEqual(inspect.extractPageValue({ result: JSON.stringify({ __vibecat: { url: 'x' } }) }), { url: 'x' });
  assert.deepEqual(inspect.extractPageValue({ data: { nested: [JSON.stringify({ __vibecat: 42 })] } }), 42);
  assert.throws(() => inspect.extractPageValue({ result: 'not a marker' }), (error) => error.code === 'PAGE_RESULT_UNRECOGNIZED');
});

test('wrapPage is a self-contained expression that emits a marker', () => {
  const wrapped = inspect.wrapPage('return emit({ ok: true });');
  assert.equal(wrapped.startsWith('(function () {'), true);
  assert.equal(wrapped.includes('__vibecat'), true);
  assert.equal(wrapped.includes('return emit({ ok: true });'), true);
});

test('query registers element handles that later operations can resolve', async (t) => {
  const f = fixture(t);
  setPageResult(f, { count: 1, matches: [{ tag: 'a', selector: '#one', index: 0, text: 'One' }] });
  const data = await inspect.inspectOperation(f.project.projectPath, 'query', { selector: '#one', limit: 5 });
  assert.equal(data.count, 1);
  assert.equal(typeof data.matches[0].handle, 'string');
  const stored = inspect.resolveHandle(f.project.projectPath, data.matches[0].handle);
  assert.equal(stored.selector, '#one');
});

test('resolution of an unknown handle fails with STALE_ELEMENT_HANDLE', (t) => {
  const f = fixture(t);
  assert.throws(() => inspect.resolveHandle(f.project.projectPath, 'h_nope'), (error) => error.code === 'STALE_ELEMENT_HANDLE');
});

test('a page that reports a stale element surfaces STALE_ELEMENT_HANDLE', async (t) => {
  const f = fixture(t);
  const handle = inspect.rememberHandle(f.project.projectPath, { selector: '#gone', index: 0 });
  setPageResult(f, { stale: true });
  await assert.rejects(() => inspect.inspectOperation(f.project.projectPath, 'text', { handle }), (error) => error.code === 'STALE_ELEMENT_HANDLE');
});

test('an invalid selector from the page surfaces SELECTOR_INVALID', async (t) => {
  const f = fixture(t);
  setPageResult(f, { error: 'SyntaxError' });
  await assert.rejects(() => inspect.inspectOperation(f.project.projectPath, 'query', { selector: ':::' }), (error) => error.code === 'SELECTOR_INVALID');
});

test('unknown inspection operations are rejected without touching the page', async (t) => {
  const f = fixture(t);
  await assert.rejects(() => inspect.inspectOperation(f.project.projectPath, 'nope', {}), (error) => error.code === 'INSPECTION_UNKNOWN');
});

test('the inspection runtime redacts credential-like attributes and never mutates the DOM for reads', (t) => {
  const f = fixture(t);
  const handle = inspect.rememberHandle(f.project.projectPath, { selector: '#a', index: 0 });
  const attributesBody = inspect.OPERATIONS.attributes({ handle }, { projectPath: f.project.projectPath });
  assert.equal(attributesBody.includes('safeAttributes'), true);
  assert.equal(inspect.OPERATIONS.query({ selector: '#a' }, {}).includes('setAttribute'), false);
  assert.equal(inspect.OPERATIONS.element({ handle }, { projectPath: f.project.projectPath }).includes('setAttribute'), false);
  // Only highlight is allowed to touch the page.
  assert.equal(inspect.OPERATIONS.highlight({ handle }, { projectPath: f.project.projectPath }).includes('outline'), true);
  assert.equal(inspect.OPERATIONS.mutationsStart({}, {}).includes('MutationObserver'), true);
});
