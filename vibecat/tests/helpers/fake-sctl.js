#!/usr/bin/env node
'use strict';

/**
 * A fake `sctl` executable for VibeCat's tests.
 *
 * Point `SCTL_BIN` at this file and VibeCat runs it with its own Node binary
 * (see src/sctl.js `sctlInvocation`). Behaviour is driven by two environment
 * variables:
 *
 *   FAKE_SCTL_LOG       append one JSON line per invocation ({ argv, stdin })
 *   FAKE_SCTL_SCENARIO  path to a JSON scenario (see DEFAULT below)
 *
 * It never touches a real browser or ScriptCat.
 */

const fs = require('node:fs');

const argv = process.argv.slice(2);
if (process.env.FAKE_SCTL_LOG) fs.appendFileSync(process.env.FAKE_SCTL_LOG, `${JSON.stringify({ argv })}\n`);

const DEFAULT = {
  supported: ['status', 'browsers', 'get', 'grep', 'install', 'edit', 'enable', 'disable', 'delete', 'tabs', 'windows', 'page', 'debug', 'cdp', 'cookies'],
  responses: {},
  errors: {},
};
const scenario = readScenario();
function readScenario() {
  const target = process.env.FAKE_SCTL_SCENARIO;
  if (!target) return {};
  try { return JSON.parse(fs.readFileSync(target, 'utf8')); } catch { return {}; }
}
const config = { ...DEFAULT, ...scenario, responses: { ...DEFAULT.responses, ...(scenario.responses || {}) }, errors: { ...DEFAULT.errors, ...(scenario.errors || {}) } };

function done(code, stdout, stderr) {
  if (stdout !== undefined && stdout !== null) process.stdout.write(stdout);
  if (stderr !== undefined && stderr !== null) process.stderr.write(stderr);
  process.exit(code);
}
const json = (value) => `${JSON.stringify(value)}\n`;

const cmd = argv[0];
const sub = argv[1];

// Pseudo-commands used by passthrough tests.
if (cmd === 'echo') {
  let input = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => { input += chunk; });
  process.stdin.on('end', () => done(config.echoExit || 0, input, config.echoStderr));
  return;
}
if (cmd === 'sleep') {
  setTimeout(() => done(0, 'awake\n'), Number(sub) || 1000);
  return;
}

if (cmd === 'version' || argv.includes('--version')) {
  done(0, json(config.version || { version: '0.2.0', commit: 'fake', platform: 'test', jsonrpc: '2.0' }));
}

if (argv.includes('--help')) {
  if (cmd && config.supported.includes(cmd)) done(0, `Usage: sctl ${cmd}\n`);
  done(3, null, `error: unknown command "${cmd}" for "sctl"\n`);
}

if (!cmd) done(3, null, 'error: a command is required\n');
if (!config.supported.includes(cmd)) done(3, null, `error: unknown command "${cmd}" for "sctl"\n`);

// Explicit failure injection per command (used to exercise exit-code mapping).
if (config.errors[cmd]) {
  const failure = config.errors[cmd];
  const text = failure.code ? `error: ${failure.code}: ${failure.message || 'failed'}` : `error: ${failure.message || 'failed'}`;
  done(failure.exit === undefined ? 3 : failure.exit, failure.stdout || null, `${text}\n`);
}

const sig = cmd === 'page' || cmd === 'debug' || cmd === 'tabs' ? `${cmd} ${sub}` : cmd;
const response = Object.prototype.hasOwnProperty.call(config.responses, sig) ? config.responses[sig] : config.responses[cmd];

switch (sig) {
  case 'status':
    done(0, json(response || { daemonVersion: '0.2.0', extConnected: true, securityCount: 0 }));
    break;
  case 'browsers':
    done(0, json(response || []));
    break;
  case 'scriptcats':
    done(0, json(response || []));
    break;
  case 'get':
    if (argv.includes('source')) done(0, config.responses.source === undefined ? '' : String(config.responses.source));
    else done(0, json(response || []));
    break;
  case 'install':
    done(0, json(response || { uuid: 'uuid-fake', name: 'Fake', enabled: true }));
    break;
  case 'edit':
  case 'enable':
  case 'disable':
  case 'delete':
    done(0, json(response || { ok: true }));
    break;
  case 'tabs list':
    done(0, json(response || { tabs: [] }));
    break;
  case 'tabs open':
    done(0, json(response || { tabId: 1 }));
    break;
  case 'page eval':
    done(0, json(response === undefined ? { result: null, tabId: 1, contentTrust: 'untrusted-page-content' } : response));
    break;
  case 'page reload':
  case 'page snapshot':
    done(0, typeof response === 'string' ? response : json(response || { tabId: 1, url: 'https://example.com/' }));
    break;
  case 'debug console':
    done(0, json(response || { records: [], next: 0, dropped: 0 }));
    break;
  case 'debug start':
  case 'debug stop':
    done(0, json(response || { ok: true }));
    break;
  case 'run':
    done(0, json(response || { status: 'complete', logs: [] }));
    break;
  case 'logs':
    done(0, json(response || { logs: [] }));
    break;
  default:
    done(0, json(response === undefined ? { ok: true } : response));
}

module.exports = { DEFAULT };
