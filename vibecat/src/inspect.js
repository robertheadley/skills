'use strict';

/**
 * Live page inspection over sctl.
 *
 * VibeCat keeps its bounded DOM inspection capability, but it no longer runs an
 * injected websocket bridge: every read is a `sctl page eval` of a small,
 * self-contained function that runs in the page and returns a JSON string. The
 * sctl daemon attaches the debugger to the tab itself, so the ["debugger
 * attached"] page behaves as visible/focused and background tabs are readable.
 *
 * Element handles are opaque ids persisted per project under `.vibecat/`, each
 * mapping to a robust CSS selector + match index captured at query time. No DOM
 * mutation is used to tag elements (only the explicit `highlight` overlay).
 * A handle goes stale when the page navigates or the element is removed —
 * re-query to replace it (`STALE_ELEMENT_HANDLE`).
 *
 * Everything a page returns is untrusted page content; it is passed through as
 * structured data and never executed or treated as instructions.
 */

const fs = require('node:fs');
const path = require('node:path');
const sctl = require('./sctl');
const { VibeCatError } = require('./errors');
const { stateDir } = require('./state');

// ---------------------------------------------------------------------------
// Handle registry (persisted across CLI invocations)
// ---------------------------------------------------------------------------

function handlesPath(projectPath) { return path.join(stateDir(projectPath), 'handles.json'); }

function readHandles(projectPath) {
  try { return JSON.parse(fs.readFileSync(handlesPath(projectPath), 'utf8')); } catch { return {}; }
}

function writeHandles(projectPath, handles) {
  const target = handlesPath(projectPath);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, JSON.stringify(handles, null, 2), { mode: 0o600 });
}

function nextHandleId(size) { return `h_${(size + 1).toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`; }

function rememberHandle(projectPath, descriptor) {
  const handles = readHandles(projectPath);
  const id = nextHandleId(Object.keys(handles).length);
  handles[id] = { ...descriptor, createdAt: new Date().toISOString() };
  // Bounded: keep the newest 500 handles.
  const ids = Object.keys(handles);
  if (ids.length > 500) for (const extra of ids.slice(0, ids.length - 500)) delete handles[extra];
  writeHandles(projectPath, handles);
  return id;
}

function resolveHandle(projectPath, id) {
  const handles = readHandles(projectPath);
  const entry = handles[id];
  if (!entry) {
    throw new VibeCatError('STALE_ELEMENT_HANDLE', `Element handle ${id} is not known (page changed or project state was cleared).`, {
      retryable: true, nextActions: ['Repeat the CSS/XPath query and use the new handle.'],
    });
  }
  return entry;
}

// ---------------------------------------------------------------------------
// Page-side runtime (runs inside the tab via sctl page eval)
// ---------------------------------------------------------------------------

const PAGE_HELPERS = `
  const limit = (n, d) => Math.max(1, Math.min(Number(n) || d, 2000));
  const isVisible = (el) => {
    if (!el || !el.getBoundingClientRect) return false;
    const r = el.getBoundingClientRect();
    if (r.width <= 0 && r.height <= 0) return false;
    const s = el.ownerDocument.defaultView.getComputedStyle(el);
    return s.display !== 'none' && s.visibility !== 'hidden' && s.opacity !== '0';
  };
  const cssPath = (el) => {
    if (!el || el.nodeType !== 1) return null;
    if (el.id) return '#' + (window.CSS && CSS.escape ? CSS.escape(el.id) : el.id);
    const parts = [];
    let node = el;
    let depth = 0;
    while (node && node.nodeType === 1 && node !== document.documentElement && depth < 8) {
      let part = node.nodeName.toLowerCase();
      const parent = node.parentElement;
      if (parent) {
        const sibs = Array.from(parent.children).filter((c) => c.nodeName === node.nodeName);
        if (sibs.length > 1) part += ':nth-of-type(' + (sibs.indexOf(node) + 1) + ')';
      }
      parts.unshift(part);
      if (node.parentElement && node.parentElement.id) { parts.unshift('#' + (window.CSS && CSS.escape ? CSS.escape(node.parentElement.id) : node.parentElement.id)); break; }
      node = node.parentElement; depth += 1;
    }
    return parts.join(' > ');
  };
  const redactName = (name) => /pass|secret|token|auth|api[-_]?key|cookie|session|credit|card|cvv|cvc|ssn/i.test(name);
  const redactValue = (value) => {
    const text = String(value == null ? '' : value);
    if (text.length > 60) return text.slice(0, 12) + '[REDACTED]';
    return '[REDACTED]';
  };
  const safeAttributes = (el) => {
    const out = {};
    for (const attr of Array.from(el.attributes || [])) {
      if (redactName(attr.name) || /^(?:type|value)$/i.test(attr.name) && el.type === 'password') out[attr.name] = redactValue(attr.value);
      else out[attr.name] = attr.value.length > 500 ? attr.value.slice(0, 500) + '…' : attr.value;
    }
    return out;
  };
  const describe = (el) => ({
    tag: el.nodeName.toLowerCase(), id: el.id || null, classes: (el.className && String(el.className).split(/\\s+/).filter(Boolean).slice(0, 8)) || [],
    role: el.getAttribute && el.getAttribute('role') || null, name: (el.getAttribute && (el.getAttribute('aria-label') || el.getAttribute('name'))) || null,
    text: (el.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 200), selector: cssPath(el), visible: isVisible(el),
  });
  const rectOf = (el) => { const r = el.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height), top: Math.round(r.top), left: Math.round(r.left) }; };
  const byDescriptor = (d) => {
    if (!d || !d.selector) return null;
    let list; try { list = document.querySelectorAll(d.selector); } catch { return null; }
    return list[d.index || 0] || null;
  };
  const emit = (payload) => JSON.stringify({ __vibecat: payload });
`;

function wrapPage(body) {
  return `(function () { ${PAGE_HELPERS}\n${body}\n})()`;
}

/** Deep-search a sctl JSON envelope for the page's `{__vibecat: ...}` marker. */
function extractPageValue(doc) {
  const seen = new Set();
  const walk = (value, depth) => {
    if (depth > 6 || value == null) return undefined;
    if (typeof value === 'string') {
      const text = value.trim();
      if (text.startsWith('{') && text.includes('__vibecat')) {
        try { const parsed = JSON.parse(text); if (parsed && Object.prototype.hasOwnProperty.call(parsed, '__vibecat')) return parsed.__vibecat; } catch { /* not our marker */ }
      }
      return undefined;
    }
    if (typeof value !== 'object' || seen.has(value)) return undefined;
    seen.add(value);
    for (const key of Object.keys(value)) { const found = walk(value[key], depth + 1); if (found !== undefined) return found; }
    return undefined;
  };
  const found = walk(doc, 0);
  if (found === undefined) {
    throw new VibeCatError('PAGE_RESULT_UNRECOGNIZED', 'The page did not return a VibeCat marker value.', {
      evidence: { envelopeType: typeof doc }, retryable: true,
      nextActions: ['Confirm the tab is connected with `vibecat sctl status`, then retry.'],
    });
  }
  return found;
}

async function evalInPage(projectPath, body, options = {}) {
  const doc = await sctl.pageEval(wrapPage(body), {
    tab: options.tab, browser: options.browser, timeoutMs: options.timeoutMs, activate: options.activate,
  });
  return extractPageValue(doc);
}

// ---------------------------------------------------------------------------
// Operations
// ---------------------------------------------------------------------------

const OPERATIONS = {
  page: () => `
    return emit({
      url: location.href, title: document.title, readyState: document.readyState,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      scroll: { x: Math.round(window.scrollX), y: Math.round(window.scrollY) },
      userAgent: navigator.userAgent,
    });`,

  landmarks: (args) => `
    const root = document.body || document.documentElement;
    if (!root) return emit({ landmarks: [] });
    const nodes = Array.from(root.querySelectorAll('header, nav, main, aside, footer, form, section, [role], h1, h2, h3'));
    const landmarks = nodes.slice(0, limit(${JSON.stringify(args && args.maxNodes)}, 200)).map((el) => ({ ...describe(el), level: el.nodeName.match(/^H([1-3])$/) ? Number(el.nodeName[1]) : null }));
    return emit({ landmarks });`,

  tree: (args) => {
    const depth = Number(args && args.depth) || 3;
    const maxNodes = Number(args && args.maxNodes) || 200;
    return `
    const depthLimit = ${depth}; const maxNodes = limit(${maxNodes}, 200);
    const out = []; const queue = [{ el: document.documentElement, d: 0 }];
    while (queue.length && out.length < maxNodes) {
      const { el, d } = queue.shift();
      out.push({ depth: d, tag: el.nodeName.toLowerCase(), id: el.id || null, role: el.getAttribute && el.getAttribute('role') || null });
      if (d < depthLimit && el.children) for (const child of Array.from(el.children)) queue.push({ el: child, d: d + 1 });
    }
    return emit({ nodes: out });`;
  },

  element: (args, ctx) => {
    const handle = resolveHandle(ctx.projectPath, args.handle);
    return `
    const el = byDescriptor(${JSON.stringify(handle)});
    if (!el) return emit({ stale: true });
    return emit({ element: { ...describe(el), attributes: safeAttributes(el), rect: rectOf(el) } });`;
  },

  query: (args, ctx) => {
    const selector = args.selector;
    return `
    let list; try { list = Array.from(document.querySelectorAll(${JSON.stringify(String(selector))})); } catch (e) { return emit({ error: String(e && e.message || e) }); }
    const visibleOnly = ${args.visibleOnly ? 'true' : 'false'};
    const matches = list.filter((el) => !visibleOnly || isVisible(el)).slice(0, limit(${JSON.stringify(args.limit)}, 50));
    return emit({ count: list.length, matches: matches.map((el) => ({ ...describe(el), attributes: safeAttributes(el), rect: rectOf(el) })) });`;
  },

  queryXPath: (args) => `
    let snapshot; try { snapshot = document.evaluate(${JSON.stringify(String(args.xpath))}, document, null, XPathResult.ORDERED_NODE_SNAPSHOT_TYPE, null); } catch (e) { return emit({ error: String(e && e.message || e) }); }
    const matches = []; const total = snapshot.snapshotLength;
    for (let i = 0; i < total && matches.length < limit(${JSON.stringify(args.limit)}, 50); i += 1) { const el = snapshot.snapshotItem(i); if (el && el.nodeType === 1) matches.push({ ...describe(el), attributes: safeAttributes(el), rect: rectOf(el) }); }
    return emit({ count: total, matches });`,

  attributes: (args, ctx) => {
    const handle = resolveHandle(ctx.projectPath, args.handle);
    return `
    const el = byDescriptor(${JSON.stringify(handle)});
    if (!el) return emit({ stale: true });
    return emit({ attributes: safeAttributes(el) });`;
  },

  text: (args, ctx) => {
    const handle = resolveHandle(ctx.projectPath, args.handle);
    const limitChars = Math.max(1, Math.min(Number(args.limit) || 2000, 20000));
    return `
    const el = byDescriptor(${JSON.stringify(handle)});
    if (!el) return emit({ stale: true });
    const text = (el.innerText != null ? el.innerText : el.textContent) || '';
    return emit({ text: text.slice(0, ${limitChars}), truncated: text.length > ${limitChars}, length: text.length });`;
  },

  styles: (args, ctx) => {
    const handle = resolveHandle(ctx.projectPath, args.handle);
    const wanted = Array.isArray(args.properties) ? args.properties : [];
    return `
    const el = byDescriptor(${JSON.stringify(handle)});
    if (!el) return emit({ stale: true });
    const computed = el.ownerDocument.defaultView.getComputedStyle(el);
    const wanted = ${JSON.stringify(wanted)};
    const styles = {};
    if (wanted.length) for (const prop of wanted) styles[prop] = computed.getPropertyValue(prop);
    else for (let i = 0; i < computed.length && i < 60; i += 1) { const prop = computed[i]; styles[prop] = computed.getPropertyValue(prop); }
    return emit({ styles });`;
  },

  rect: (args, ctx) => {
    const handle = resolveHandle(ctx.projectPath, args.handle);
    return `
    const el = byDescriptor(${JSON.stringify(handle)});
    if (!el) return emit({ stale: true });
    return emit({ rect: rectOf(el), visible: isVisible(el) });`;
  },

  highlight: (args, ctx) => {
    const handle = resolveHandle(ctx.projectPath, args.handle);
    return `
    const el = byDescriptor(${JSON.stringify(handle)});
    if (!el) return emit({ stale: true });
    el.scrollIntoView({ block: 'center', inline: 'center' });
    const prev = el.style.outline;
    el.style.outline = '3px solid #ff3b30';
    setTimeout(() => { try { el.style.outline = prev || ''; } catch (e) {} }, 1500);
    return emit({ highlighted: true, rect: rectOf(el) });`;
  },

  selectorSuggest: (args, ctx) => {
    const handle = resolveHandle(ctx.projectPath, args.handle);
    return `
    const el = byDescriptor(${JSON.stringify(handle)});
    if (!el) return emit({ stale: true });
    const candidates = [];
    if (el.id) candidates.push({ selector: '#' + el.id, stable: true, reason: 'id' });
    for (const attr of ['data-testid', 'data-test', 'name', 'aria-label', 'role']) { const v = el.getAttribute && el.getAttribute(attr); if (v) candidates.push({ selector: el.nodeName.toLowerCase() + '[' + attr + '="' + v + '"]', stable: true, reason: attr }); }
    const cls = (el.className && String(el.className).split(/\\s+/).filter(Boolean)) || [];
    const stableCls = cls.filter((c) => !/[0-9a-f]{6,}|^css-|__/.test(c)).slice(0, 2);
    if (stableCls.length) candidates.push({ selector: el.nodeName.toLowerCase() + '.' + stableCls.join('.'), stable: true, reason: 'class' });
    candidates.push({ selector: cssPath(el), stable: false, reason: 'structural path' });
    return emit({ candidates });`;
  },

  selectorTest: (args) => `
    let count = 0; let error = null;
    try { count = document.querySelectorAll(${JSON.stringify(String(args.selector))}).length; } catch (e) { error = String(e && e.message || e); }
    return emit({ selector: ${JSON.stringify(String(args.selector))}, matches: count, error });`,

  selectorCompare: (args, ctx) => {
    const a = resolveHandle(ctx.projectPath, args.handles[0]);
    const b = resolveHandle(ctx.projectPath, args.handles[1]);
    return `
    const elA = byDescriptor(${JSON.stringify(a)}); const elB = byDescriptor(${JSON.stringify(b)});
    if (!elA || !elB) return emit({ stale: true });
    const attrsA = safeAttributes(elA); const attrsB = safeAttributes(elB);
    const keys = Array.from(new Set([...Object.keys(attrsA), ...Object.keys(attrsB)]));
    const differences = keys.filter((k) => attrsA[k] !== attrsB[k]).map((k) => ({ attribute: k, a: attrsA[k] === undefined ? null : attrsA[k], b: attrsB[k] === undefined ? null : attrsB[k] }));
    return emit({ a: describe(elA), b: describe(elB), differences });`;
  },

  // Mutation observation is implemented with a page-side MutationObserver that
  // VibeCat installs, reads and removes through page eval (no server bridge).
  mutationsStart: () => `
    if (window.__vibecatMutations) window.__vibecatMutations.disconnect();
    window.__vibecatMutationLog = [];
    const record = (entries) => { for (const entry of entries) { window.__vibecatMutationLog.push({ type: entry.type, target: cssPath(entry.target), added: entry.addedNodes ? entry.addedNodes.length : 0, removed: entry.removedNodes ? entry.removedNodes.length : 0, at: Date.now() }); if (window.__vibecatMutationLog.length > 500) window.__vibecatMutationLog.shift(); } };
    window.__vibecatMutations = new MutationObserver(record);
    window.__vibecatMutations.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
    return emit({ observing: true });`,

  mutationsRead: (args) => `
    const log = window.__vibecatMutationLog || [];
    return emit({ count: log.length, mutations: log.slice(-limit(${JSON.stringify(args.limit)}, 100)) });`,

  mutationsClear: () => `
    window.__vibecatMutationLog = [];
    return emit({ cleared: true });`,

  mutationsStop: () => `
    if (window.__vibecatMutations) window.__vibecatMutations.disconnect();
    window.__vibecatMutations = null;
    return emit({ stopped: true });`,
};

/**
 * Run a named inspection operation through sctl and return its data.
 * Handles returned by query/queryXPath/landmarks are registered here.
 */
async function inspectOperation(projectPath, operation, args = {}, options = {}) {
  const factory = OPERATIONS[operation];
  if (!factory) throw new VibeCatError('INSPECTION_UNKNOWN', `Unknown inspection operation: ${operation}`, { retryable: false });
  const body = factory(args, { projectPath });
  const data = await evalInPage(projectPath, body, options);
  if (data && data.stale) {
    throw new VibeCatError('STALE_ELEMENT_HANDLE', 'The element handle no longer resolves in the page.', {
      retryable: true, nextActions: ['Repeat the query and use the new handle.'],
    });
  }
  if (data && data.error) {
    throw new VibeCatError('SELECTOR_INVALID', `The page rejected the ${operation} request: ${data.error}`, { evidence: { args: safeArgs(args) }, retryable: true });
  }
  // Register handles for element collections so later commands can address them.
  if (data && Array.isArray(data.matches)) {
    data.matches = data.matches.map((match) => ({ ...match, handle: rememberHandle(projectPath, { selector: match.selector, index: 0, url: data.url }), }));
    // Fix the index within the collected set for elements sharing a selector.
    const bySelector = new Map();
    data.matches = data.matches.map((match) => {
      const count = bySelector.get(match.selector) || 0; bySelector.set(match.selector, count + 1);
      if (count > 0) { const handles = readHandles(projectPath); if (match.handle && handles[match.handle]) { handles[match.handle].index = count; writeHandles(projectPath, handles); } }
      return match;
    });
  }
  if (data && Array.isArray(data.landmarks)) {
    data.landmarks = data.landmarks.map((item) => ({ ...item, handle: rememberHandle(projectPath, { selector: item.selector, index: 0 }) }));
  }
  return data;
}

function safeArgs(args) {
  const out = {};
  for (const [key, value] of Object.entries(args || {})) out[key] = /selector|xpath|handle|handle|fn|args|properties|depth|limit|visibleOnly/.test(key) ? value : '[omitted]';
  return out;
}

module.exports = {
  inspectOperation, evalInPage, extractPageValue, wrapPage,
  readHandles, writeHandles, rememberHandle, resolveHandle, handlesPath, OPERATIONS,
};
