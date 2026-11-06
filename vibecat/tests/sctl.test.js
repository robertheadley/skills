'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const test = require('node:test');

const sctl = require('../src/sctl');

const CLI = path.resolve(__dirname, '..', 'bin', 'vibecat.js');
const FAKE = path.resolve(__dirname, 'helpers', 'fake-sctl.js');

function scratch(t, scenario = {}) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vibecat-sctl-test-'));
  const scenarioPath = path.join(directory, 'scenario.json');
  const logPath = path.join(directory, 'invocations.jsonl');
  fs.writeFileSync(scenarioPath, JSON.stringify(scenario));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const env = { ...process.env, SCTL_BIN: FAKE, FAKE_SCTL_SCENARIO: scenarioPath, FAKE_SCTL_LOG: logPath };
  const invocations = () => (fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).map((line) => JSON.parse(line)) : []);
  return { directory, scenarioPath, logPath, env, invocations };
}

/** Point the in-process sctl module at a fake scenario, restoring it afterwards. */
function applyFake(t, env) {
  const previous = { bin: process.env.SCTL_BIN, scenario: process.env.FAKE_SCTL_SCENARIO, log: process.env.FAKE_SCTL_LOG };
  process.env.SCTL_BIN = env.SCTL_BIN;
  process.env.FAKE_SCTL_SCENARIO = env.FAKE_SCTL_SCENARIO;
  process.env.FAKE_SCTL_LOG = env.FAKE_SCTL_LOG;
  sctl.resolveSctl({ refresh: true }); sctl.clearFeatureCache();
  t.after(() => {
    restore('SCTL_BIN', previous.bin); restore('FAKE_SCTL_SCENARIO', previous.scenario); restore('FAKE_SCTL_LOG', previous.log);
    sctl.resolveSctl({ refresh: true }); sctl.clearFeatureCache();
  });
}
function restore(name, value) { if (value === undefined) delete process.env[name]; else process.env[name] = value; }

/** Run the real vibecat CLI against the fake sctl. */
function vibecat(env, args, options = {}) {
  const child = spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', env, timeout: 30000, windowsHide: true, input: options.input });
  return { ...child, json: child.stdout && child.stdout.trim().startsWith('{') ? JSON.parse(child.stdout) : null };
}

// ---------------------------------------------------------------------------
// Transparent passthrough
// ---------------------------------------------------------------------------

test('passthrough forwards unknown commands and preserves exit code + stderr', (t) => {
  const { env, invocations } = scratch(t);
  const run = vibecat(env, ['sctl', 'definitely-not-a-real-command', '--weird-flag']);
  assert.equal(run.status, 3);
  assert.match(run.stderr, /unknown command "definitely-not-a-real-command"/);
  // The command reached sctl untouched — no VibeCat-side allowlist.
  assert.deepEqual(invocations()[0].argv, ['definitely-not-a-real-command', '--weird-flag']);
});

test('passthrough preserves argument boundaries, stdin and stdout byte-for-byte', (t) => {
  const { env, invocations } = scratch(t, { echoExit: 0 });
  const payload = 'line one\nline two "quoted"\n';
  const run = vibecat(env, ['sctl', 'echo', 'a b', '--', 'semi;colon', '$(whoami)'], { input: payload });
  assert.equal(run.status, 0);
  assert.equal(run.stdout, payload); // stdin -> stdout, uncaptured and unaltered
  assert.deepEqual(invocations()[0].argv, ['echo', 'a b', '--', 'semi;colon', '$(whoami)']);
});

test('passthrough forwards destructive-command flags verbatim (no added policy)', (t) => {
  const { env, invocations } = scratch(t, { responses: { 'cookies clear': { ok: true } } });
  const run = vibecat(env, ['sctl', 'cookies', 'clear', '--yes', '--domain', 'example.com']);
  assert.equal(run.status, 0);
  assert.deepEqual(invocations()[0].argv, ['cookies', 'clear', '--yes', '--domain', 'example.com']);
});

test('passthrough reports a missing sctl executable clearly', (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'vibecat-sctl-missing-'));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const env = { ...process.env, SCTL_BIN: path.join(directory, 'does-not-exist'), PATH: directory };
  const run = vibecat(env, ['sctl', 'status']);
  assert.notEqual(run.status, 0);
  assert.match(run.stderr, /sctl/i);
});

test('passthrough relays SIGTERM to the child (cancellation)', async (t) => {
  const { env } = scratch(t);
  const child = spawn(process.execPath, [CLI, 'sctl', 'sleep', '8000'], { env, windowsHide: true });
  await new Promise((resolve) => setTimeout(resolve, 400));
  const started = Date.now();
  child.kill('SIGTERM');
  const code = await new Promise((resolve) => child.once('close', (value) => resolve(value)));
  const elapsed = Date.now() - started;
  assert.notEqual(code, 0);
  assert.equal(elapsed < 6000, true, `expected cancellation well before the 8s sleep, got ${elapsed}ms`);
});

// ---------------------------------------------------------------------------
// JSON calls and error mapping
// ---------------------------------------------------------------------------

test('sctlJson appends -o json and parses the result document', async (t) => {
  const { env, invocations } = scratch(t, { responses: { status: { daemonVersion: '9.9.9', extConnected: true } } });
  applyFake(t, env);
  const { result } = await sctl.sctlJson(['status']);
  assert.equal(result.daemonVersion, '9.9.9');
  const argv = invocations().find((entry) => entry.argv[0] === 'status').argv;
  assert.deepEqual(argv, ['status', '-o', 'json']);
});

test('sctl maps rejected / voided / error exit codes to distinct states', async (t) => {
  const cases = [
    { exit: 1, code: 'DENIED', expected: 'SCTL_APPROVAL_REJECTED' },
    { exit: 2, code: 'EXPIRED', expected: 'SCTL_APPROVAL_VOIDED' },
    { exit: 3, code: 'NOT_FOUND', expected: 'SCTL_NOT_FOUND' },
  ];
  for (const item of cases) {
    const { env } = scratch(t, { errors: { install: { exit: item.exit, code: item.code, message: 'boom' } } });
    applyFake(t, env);
    await assert.rejects(() => sctl.install('/tmp/x.user.js'), (error) => error.code === item.expected);
  }
});

test('sctl surfaces an unreachable daemon as a distinct, retryable state via listBrowsers', async (t) => {
  const { env } = scratch(t, { errors: { browsers: { exit: 3, message: 'cannot connect to the sctl daemon; start it with `sctl serve`' } } });
  applyFake(t, env);
  await assert.rejects(() => sctl.listBrowsers(), (error) => error.code === 'SCTL_DAEMON_UNREACHABLE' && error.retryable === true);
});

test('sctl status never throws when the daemon is down', async (t) => {
  const { env } = scratch(t, { errors: { status: { exit: 3, message: 'cannot connect to the sctl daemon; start it with `sctl serve`' } } });
  applyFake(t, env);
  const status = await sctl.status();
  assert.equal(status.daemonRunning, false);
});

// ---------------------------------------------------------------------------
// Feature detection (installed sctl may predate run/logs/service/scriptcats)
// ---------------------------------------------------------------------------

test('feature detection reflects the installed sctl command set', async (t) => {
  const { env } = scratch(t, { supported: ['status', 'browsers', 'get'] });
  applyFake(t, env);
  assert.equal(await sctl.supportsCommand('run', { refresh: true }), false);
  assert.equal(await sctl.supportsCommand('logs', { refresh: true }), false);
  assert.equal(await sctl.supportsCommand('get', { refresh: true }), true);
});

test('run and logs fail with an actionable upgrade error when sctl lacks them', async (t) => {
  const { env } = scratch(t, { supported: ['status', 'browsers', 'get'] });
  applyFake(t, env);
  await assert.rejects(() => sctl.runScript('u1'), (error) => error.code === 'SCTL_RUN_UNSUPPORTED');
  await assert.rejects(() => sctl.scriptLogs('u1'), (error) => error.code === 'SCTL_LOGS_UNSUPPORTED');
});

test('run reports delivery-vs-runtime: an error run still exits 0 with a status', async (t) => {
  const { env } = scratch(t, { supported: ['status', 'run', 'logs'], responses: { run: { status: 'error', error: 'boom', logs: [] } } });
  applyFake(t, env);
  const payload = await sctl.runScript('u1');
  assert.equal(payload.status, 'error');
  assert.equal(payload.error, 'boom');
});

test('listScriptcats falls back to status when sctl has no scriptcats command', async (t) => {
  const { env } = scratch(t, { supported: ['status', 'browsers'], responses: { status: { extConnected: true, scriptcats: [{ name: 'scriptcat', online: true }] } } });
  applyFake(t, env);
  const listing = await sctl.listScriptcats();
  assert.equal(listing.supported, false);
  assert.equal(listing.instances.length, 1);
});

test('redactArgs hides values of credential-bearing flags', () => {
  const rendered = sctl.redactArgs(['edit', 'u1', '--replace', 'secret-old', '--with', 'secret-new']);
  assert.deepEqual(rendered, ['edit', 'u1', '--replace', '[REDACTED]', '--with', '[REDACTED]']);
});
