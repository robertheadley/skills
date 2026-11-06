'use strict';

/**
 * The sctl-backed build/validate/sync loop.
 *
 * VibeCat owns the project development loop; sctl owns communication with
 * ScriptCat and the browser. This module implements the delivery and execution
 * verification stages on top of the sctl CLI and reports them as **distinct**
 * states:
 *
 *   build       -> a valid bundle exists (build.js)
 *   delivery    -> sctl accepted the install/edit (ScriptCat has it)
 *   approval    -> pending / rejected / voided in the browser
 *   reload      -> the intended tab was reloaded
 *   execution   -> the exact build ran in the intended tab
 *
 * A successful `sctl install`/`edit` proves delivery only; execution is proven
 * separately by reading a build marker out of the intended page (page scripts)
 * or by `sctl run` / `sctl logs` (background and scheduled scripts).
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const sctl = require('./sctl');
const { extractMetadata } = require('./metadata');
const { matchPatterns, matchState } = require('./match');
const { syntaxCheck } = require('./build');
const { readState, writeState, stateDir } = require('./state');
const { VibeCatError } = require('./errors');

// sctl frames are capped at 4 MiB (docs/protocol.md); keep a small margin.
const SCTL_FRAME_LIMIT = 4 * 1024 * 1024;
const INSTALL_SAFE_LIMIT = SCTL_FRAME_LIMIT - 64 * 1024;
const MARKER_GLOBAL = '__vibecatBuildHash';

function sha256(content) { return crypto.createHash('sha256').update(content).digest('hex'); }

// ---------------------------------------------------------------------------
// Identity
// ---------------------------------------------------------------------------

/** The stable ScriptCat identity: `@name` + `@namespace`, plus the script type. */
function scriptIdentity(project, source) {
  const metadata = extractMetadata(source);
  if (!metadata.valid) {
    throw new VibeCatError('METADATA_INVALID', 'Cannot determine the script identity: metadata is invalid.', {
      evidence: { errors: metadata.errors }, retryable: true,
    });
  }
  const fields = metadata.fields;
  const name = (fields.name && fields.name[0]) || null;
  const namespace = (fields.namespace && fields.namespace[0]) || null;
  const type = fields.background ? 'background' : fields.crontab ? 'scheduled' : 'page';
  return {
    name, namespace, type,
    version: (fields.version && fields.version[0]) || null,
    matches: matchPatterns(fields.match, project.config.browser && project.config.browser.urlPattern),
  };
}

// ---------------------------------------------------------------------------
// Instance selection
// ---------------------------------------------------------------------------

function normaliseInstance(instance) {
  if (!instance) return null;
  return {
    id: instance.id || instance.instanceId || null,
    name: instance.name || instance.instanceName || null,
    online: instance.online === undefined ? Boolean(instance.online) : Boolean(instance.online),
    product: instance.product || null,
    version: instance.version || instance.productVersion || null,
  };
}

/**
 * Choose the ScriptCat instance a write targets. With exactly one online and no
 * explicit target, that one is used. With several online and no target the
 * caller must disambiguate, mirroring sctl's own SCRIPTCAT_AMBIGUOUS rule.
 */
function selectInstance(instances, explicit, kind) {
  const all = instances.map(normaliseInstance).filter(Boolean);
  const online = all.filter((item) => item.online !== false);
  if (explicit) return { target: explicit, instance: online.find((item) => item.name === explicit || item.id === explicit) || null };
  if (online.length === 1) return { target: null, instance: online[0] };
  if (online.length === 0) {
    throw new VibeCatError(kind === 'browser' ? 'BROWSER_NOT_CONNECTED' : 'SCRIPTCAT_NOT_CONNECTED',
      kind === 'browser'
        ? 'No sctl Browser instance is online, so page operations are unavailable.'
        : 'No ScriptCat instance is connected to the sctl daemon.', {
        evidence: { instances: all }, retryable: true,
        nextActions: kind === 'browser'
          ? ['Install/pair the sctl Browser extension (`sctl connect`), then open the intended page.']
          : ['Enable external access in ScriptCat and pair it with a code from `sctl connect`.'],
      });
  }
  throw new VibeCatError(kind === 'browser' ? 'BROWSER_AMBIGUOUS' : 'SCRIPTCAT_AMBIGUOUS',
    `${online.length} ${kind} instances are online; identify the intended one explicitly.`, {
    evidence: { online: online.map((item) => ({ name: item.name, id: item.id, product: item.product })) }, retryable: true,
    nextActions: kind === 'browser'
      ? ['Pass `--browser <name>` (or set SCTL_BROWSER).', 'List instances with `vibecat sctl browsers`.', 'VibeCat never guesses among several paired instances.']
      : ['Pass `--scriptcat <name>` (or set SCTL_SCRIPTCAT).', 'List instances with `vibecat sctl scriptcats` (or `vibecat sctl status`).'],
  });
}

async function resolveTargets(options = {}) {
  const status = await sctl.status();
  if (!status.daemonRunning) {
    throw new VibeCatError('SCTL_DAEMON_UNREACHABLE', 'The sctl daemon is not running, so ScriptCat and the browser are unreachable.', {
      retryable: true,
      nextActions: [
        'Start the daemon: `sctl serve`, or `sctl service start` when the background service is installed.',
        'Run `vibecat doctor --project <path> --json` for the full diagnosis.',
      ],
    });
  }
  let scriptcatInstances = [];
  let scriptcatSupported = false;
  try {
    const listing = await sctl.listScriptcats();
    scriptcatInstances = listing.instances;
    scriptcatSupported = listing.supported;
  } catch (error) {
    if (error.code !== 'SCTL_SCRIPTSCATS_UNSUPPORTED') throw error;
  }
  let browsers = [];
  try { browsers = await sctl.listBrowsers(); } catch { browsers = []; }
  return { status, scriptcatInstances, scriptcatSupported, browsers };
}

// ---------------------------------------------------------------------------
// Tabs and match state
// ---------------------------------------------------------------------------

async function findIntendedTab(matches, options = {}) {
  const tabs = await sctl.enumerateTabs(options.browser);
  const candidate = tabs.find((tab) => {
    if (options.tabId !== undefined && options.tabId !== null) return Number(tab.tabId) === Number(options.tabId);
    return matchState(tab.url, matches) === 'matched';
  }) || null;
  return { tab: candidate, tabs };
}

function matchStateFor(matches, tab, context = {}) {
  if (!matches || !matches.length) return 'no_patterns';
  if (tab) return matchState(tab.url, matches);
  return context.tabCount > 0 ? 'mismatched' : 'no_tab';
}

// ---------------------------------------------------------------------------
// Delivery
// ---------------------------------------------------------------------------

function markerFooter(hash) {
  // A delivery-only marker appended to page scripts so execution of the EXACT
  // build can be proven from the page. It never overwrites an existing marker
  // and does not change the on-disk output.
  return `\n;try{globalThis.${MARKER_GLOBAL}=${JSON.stringify(hash)};}catch(e){}\n`;
}

async function readInstalledSource(uuid, options = {}) {
  try { return await sctl.getSource(uuid, options); } catch (error) {
    // A first source read needs browser approval; a rejection is not fatal to a
    // push that has no baseline to compare against.
    if (['SCTL_APPROVAL_REJECTED', 'SCTL_APPROVAL_VOIDED'].includes(error.code)) return null;
    throw error;
  }
}

/**
 * Deliver the current bundle to the intended ScriptCat instance through sctl.
 * Tracks the installed UUID and a source baseline so VibeCat can tell its own
 * writes from edits made elsewhere, and refuses to overwrite a conflicting
 * source silently.
 */
async function deliver(project, options = {}) {
  const filePath = options.file ? path.resolve(options.file) : project.outputFile;
  if (!fs.existsSync(filePath)) {
    throw new VibeCatError('BUNDLE_MISSING', `No bundle to deliver at ${filePath}.`, {
      retryable: true, nextActions: ['Run `vibecat build --json` first.'],
    });
  }
  const source = fs.readFileSync(filePath, 'utf8');
  const metadata = extractMetadata(source);
  if (!metadata.valid) throw new VibeCatError('METADATA_INVALID', 'Bundle metadata is invalid.', { evidence: { errors: metadata.errors }, retryable: true });
  syntaxCheck(source, filePath);

  const identity = scriptIdentity(project, source);
  const bytes = Buffer.byteLength(source);

  const targets = await resolveTargets(options);
  const selected = selectInstance(targets.scriptcatInstances, options.scriptcat, 'scriptcat');
  const scriptcat = selected.target || (selected.instance && selected.instance.name) || null;

  const state = readState(project.projectPath) || {};
  const installed = state.installed || null;

  // External-edit / conflict detection: compare the installed source to the
  // baseline VibeCat last delivered. A mismatch means someone edited the script
  // in ScriptCat (or another tool) since VibeCat delivered it.
  let existing = null;
  try { existing = await sctl.findScript(identity, { scriptcat }); } catch (error) { if (error.code !== 'SCRIPTCAT_NOT_CONNECTED') throw error; }
  let conflict = null;
  if (existing && installed && installed.uuid && existing.uuid === installed.uuid && !options.force) {
    const installedSource = await readInstalledSource(existing.uuid, { scriptcat });
    if (installedSource !== null) {
      const installedHash = sha256(installedSource);
      if (installed.sourceHash && installedHash !== installed.sourceHash) {
        conflict = { installedHash, baselineHash: installed.sourceHash, uuid: existing.uuid };
      }
    }
  }
  if (conflict) {
    throw new VibeCatError('SOURCE_CONFLICT', 'The installed script changed outside VibeCat since its last delivery.', {
      evidence: conflict, retryable: true,
      nextActions: [
        'Review the external edit in ScriptCat; reinstall it or reconcile the change.',
        'Re-run with `--force` to overwrite the external edit deliberately.',
      ],
    });
  }

  // Size limits: the full install crosses one sctl protocol frame (4 MiB). Use
  // the bounded `sctl edit` strategy when a baseline allows it; otherwise fail
  // with an actionable error rather than a truncated delivery.
  let strategy = 'install';
  if (bytes > INSTALL_SAFE_LIMIT) {
    if (options.edits && options.edits.length && existing && existing.uuid) {
      strategy = 'edit';
    } else {
      throw new VibeCatError('SCTL_BUNDLE_TOO_LARGE', `The bundle is ${bytes} bytes, above the ${INSTALL_SAFE_LIMIT}-byte single-install limit sctl can transfer in one frame.`, {
        evidence: { bytes, limit: INSTALL_SAFE_LIMIT, outputFile: filePath }, retryable: true,
        nextActions: [
          'Deliver a targeted change with `vibecat edit --replace "<old>" --with "<new>"` (maps to `sctl edit`), which sends only the edits.',
          'Or reduce the bundle size (minify with `--production`, split resources).',
        ],
      });
    }
  }

  let uuid = existing && existing.uuid ? existing.uuid : null;
  let delivered;
  if (strategy === 'edit') {
    await sctl.edit(uuid, options.edits, { scriptcat });
    delivered = { strategy: 'edit', uuid };
  } else {
    const wirePath = path.join(stateDir(project.projectPath), `delivery-${Date.now()}.user.js`);
    fs.mkdirSync(path.dirname(wirePath), { recursive: true });
    const wireSource = identity.type === 'page' ? source + markerFooter(options.hash || sha256(source)) : source;
    fs.writeFileSync(wirePath, wireSource);
    try {
      const installed2 = await sctl.install(wirePath, { scriptcat });
      uuid = installed2.uuid || uuid;
      delivered = { strategy: 'install', uuid, name: installed2.name, enabled: installed2.enabled };
    } finally {
      try { fs.rmSync(wirePath, { force: true }); } catch { /* best effort */ }
    }
  }

  const deliveredHash = sha256(source);
  writeState(project.projectPath, {
    installed: { uuid, name: identity.name, namespace: identity.namespace, type: identity.type, sourceHash: deliveredHash, deliveredAt: new Date().toISOString(), scriptcat },
    lastDelivery: { uuid, hash: deliveredHash, scriptcat, strategy: delivered.strategy, timestamp: new Date().toISOString() },
  });
  return { identity, uuid, hash: deliveredHash, bytes, strategy: delivered.strategy, scriptcat, delivery: delivered };
}

// ---------------------------------------------------------------------------
// Execution verification (distinct from delivery)
// ---------------------------------------------------------------------------

/**
 * Prove the exact delivered build ran in the intended tab. For a page script
 * this reads the delivery marker from the page; background/scheduled scripts
 * are verified by `sctl run` / `sctl logs` instead.
 */
async function verifyExecution(project, options = {}) {
  const identity = options.identity || scriptIdentity(project, fs.readFileSync(project.outputFile, 'utf8'));

  if (identity.type !== 'page') {
    return { applicable: false, type: identity.type, executed: null,
      note: 'Background and scheduled scripts are verified with `vibecat run` / `vibecat logs`, not a page marker.' };
  }

  const { tab, tabs } = await findIntendedTab(identity.matches, options);
  const state = matchStateFor(identity.matches, tab, { tabCount: tabs.length });
  if (!tab) {
    return { applicable: true, executed: false, matchState: state, tabId: null, expectedHash: options.hash,
      reason: state === 'mismatched' ? 'Every connected tab is on a URL outside the userscript @match pattern.' : state === 'no_patterns' ? 'The userscript declares no @match patterns.' : 'No browser tab is connected.' };
  }

  let observed = null;
  let readError = null;
  try {
    const doc = await sctl.pageEval(`JSON.stringify({__vibecat: String(globalThis.${MARKER_GLOBAL} || '')})`, { tab: tab.tabId, browser: options.browser, timeoutMs: 15000 });
    observed = extractStringResult(doc) || null;
  } catch (error) { readError = error; }

  const expected = options.hash || (readState(project.projectPath) || {}).installed?.sourceHash;
  const executed = Boolean(observed) && (!expected || observed === expected);
  return {
    applicable: true, executed, matchState: state, tabId: tab.tabId, url: tab.url, expectedHash: expected, observedHash: observed, readError: readError && readError.code,
  };
}

/**
 * Pull a plain string value out of a sctl page-eval envelope. The page returns
 * `JSON.stringify({__vibecat: ...})`, so prefer that marker before any other
 * string in the envelope.
 */
function extractStringResult(doc) {
  const seen = new Set();
  let marker;
  const walk = (value, depth) => {
    if (depth > 8 || value == null) return undefined;
    if (typeof value === 'string') {
      if (marker === undefined && value.includes('__vibecat')) {
        try { const parsed = JSON.parse(value); if (parsed && Object.prototype.hasOwnProperty.call(parsed, '__vibecat')) marker = String(parsed.__vibecat); } catch { /* not our marker */ }
      }
      return undefined;
    }
    if (typeof value !== 'object' || seen.has(value)) return undefined;
    seen.add(value);
    for (const key of Object.keys(value)) walk(value[key], depth + 1);
    return undefined;
  };
  walk(doc, 0);
  return marker;
}

// ---------------------------------------------------------------------------
// Push orchestration (distinct delivery / reload / execution states)
// ---------------------------------------------------------------------------

async function pushProject(project, options = {}) {
  const delivery = await deliver(project, options);
  const result = {
    deliveryState: 'DELIVERED', uuid: delivery.uuid, hash: delivery.hash, strategy: delivery.strategy,
    scriptcat: delivery.scriptcat, identity: delivery.identity, bytes: delivery.bytes,
  };

  // Reload is an explicit, separate state. It refreshes the intended tab so the
  // new build is picked up; it does not itself prove execution.
  let reloadState = 'NOT_REQUESTED';
  if (options.reload) {
    try {
      const { tab } = await findIntendedTab(delivery.identity.matches, options);
      if (tab) { await sctl.pageReload({ tab: tab.tabId, browser: options.browser }); reloadState = 'RELOADED'; result.tabId = tab.tabId; }
      else reloadState = 'NO_TAB';
    } catch (error) { reloadState = `FAILED:${error.code || 'ERROR'}`; result.reloadError = error.code || 'ERROR'; }
  }
  result.reloadState = reloadState;

  const verification = await verifyExecution(project, { ...options, identity: delivery.identity, hash: delivery.hash });
  result.execution = verification;
  result.executionState = verification.applicable === false ? 'NOT_APPLICABLE'
    : verification.executed ? 'EXECUTED'
      : 'NOT_ACKNOWLEDGED';

  if (verification.applicable !== false && !verification.executed && !options.noVerify) {
    const reason = verification.matchState === 'mismatched'
      ? 'Every connected tab is on a URL outside the userscript @match pattern.'
      : verification.matchState === 'no_tab'
        ? 'No matching tab is connected.'
        : verification.observedHash
          ? 'The intended tab is running a different build.'
          : 'The intended tab has not executed the delivered build yet.';
    throw new VibeCatError('BROWSER_EXECUTION_NOT_ACKNOWLEDGED', `ScriptCat received the build, but page execution of the exact build was not acknowledged: ${reason}`, {
      evidence: { delivery: result.deliveryState, matchState: verification.matchState, expectedHash: verification.expectedHash, observedHash: verification.observedHash, tabId: verification.tabId, readError: verification.readError },
      retryable: true,
      nextActions: verification.matchState === 'mismatched'
        ? ['Open the matched URL in the browser, then run `vibecat push --json` again.']
        : verification.matchState === 'no_tab'
          ? ['Open (or reload) the matched URL so ScriptCat executes the updated userscript.', 'Run `vibecat push --json` again.']
          : ['Reload the intended tab (`vibecat push --reload --json`) and retry; delivery succeeded, only execution is unproven.'],
    });
  }
  return result;
}

module.exports = {
  SCTL_FRAME_LIMIT, INSTALL_SAFE_LIMIT, MARKER_GLOBAL,
  sha256, scriptIdentity, selectInstance, normaliseInstance, resolveTargets,
  findIntendedTab, matchStateFor, deliver, verifyExecution, pushProject, readInstalledSource, markerFooter,
};
