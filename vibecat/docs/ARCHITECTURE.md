# VibeCat architecture

## Process model

VibeCat runs as a short-lived CLI (`node bin/vibecat.js`). It owns **no
daemon and no network listener**. All ScriptCat and browser communication is
delegated to the official `sctl` CLI, which talks to the user's own `sctl`
daemon:

```text
vibecat CLI
   ├─ bin/vibecat.js        command dispatch, JSON contract, `sctl` passthrough
   ├─ src/sync.js           identity, instance selection, delivery, execution proof
   ├─ src/sctl.js           the only place that spawns `sctl`
   ├─ src/inspect.js        bounded DOM inspection as `sctl page eval` programs
   ├─ src/services.js       install discovery, doctor, watcher lifecycle
   ├─ src/build.js          esbuild bundling + TypeScript checking
   ├─ src/eval-sandbox.js   browser-less `node:vm` function evaluation
   └─ src/watch-worker.js   detached incremental rebuild worker

sctl CLI ──▶ sctl serve (user-owned daemon) ──▶ ScriptCat / sctl Browser
```

The only long-lived VibeCat process is the **watch worker**, which is detached,
owned, and verified by command line before it is ever stopped.

## Module responsibilities

| Module | Responsibility |
|---|---|
| `bin/vibecat.js` | Argument parsing, command dispatch, the result/JSON contract, installation, `init`, and the `sctl` passthrough. Handles `sctl` **before** its own argument parsing so no flag is consumed. |
| `src/sctl.js` | Executable discovery (`SCTL_BIN` → `PATH` → documented install dirs), shell-free `spawn`, `-o json` calls, exit-code → error mapping, feature detection, and the typed operations VibeCat's workflow uses. |
| `src/sync.js` | Script identity (`@name`+`@namespace`+type), instance selection, bundle delivery (`install`/`edit`), source-baseline conflict detection, frame-size handling, execution verification, and the delivery/reload/execution state machine. |
| `src/inspect.js` | Page inspection as self-contained `sctl page eval` programs; the persisted handle registry; marker extraction from sctl's JSON envelope. |
| `src/services.js` | Installation discovery/selection, `doctor`, watcher start/stop and ownership verification. |
| `src/build.js` | esbuild bundling, metadata placement, syntax checks, TypeScript diagnostics, atomic output publication. |
| `src/eval-sandbox.js` | `node:vm` sandbox for `vibecat eval`. |
| `src/state.js` | Per-project state under `<runtime>/<projectKey>/session.json` and `.vibecat/`. |

## Boundaries and invariants

1. **One owner per concern.** ScriptCat and browser operations go through
   `src/sctl.js`; nothing else invokes sctl, and nothing invokes ScriptCat or a
   browser directly.
2. **Never a shell.** Every process — sctl, esbuild, the watcher — is spawned
   with an argv array. Argument boundaries and quoting are preserved.
3. **No fallback.** If sctl is missing or the daemon is unreachable, VibeCat
   reports it. The retired websocket bridge and custom ScriptCat protocol are
   gone; there is no second path.
4. **Delivery ≠ execution.** A successful `sctl install`/`edit` proves delivery.
   Execution is proven separately (page marker for page scripts; `sctl run` /
   `logs` for background/scheduled scripts) and reported as its own state.
5. **Nothing is overwritten silently.** A source baseline per installed UUID
   distinguishes VibeCat's writes from edits made elsewhere; a mismatch fails
   with `SOURCE_CONFLICT` unless `--force` is explicit.
6. **Transparency at the edge.** The `sctl` passthrough captures no output and
   applies no allowlist or redaction; VibeCat's own higher-level inspection does
   redact secret-looking values. The two are deliberately different.
7. **Approval is sctl's.** VibeCat preserves sctl's own distinctions — operations
   that wait for approval, operations that run immediately by design, and
   destructive operations that need `--yes` or a browser confirmation — and never
   changes a user's approval settings.
8. **Shared service is off-limits.** VibeCat never starts, stops or restarts the
   user's sctl daemon/service; `vibecat stop` only stops the verified VibeCat
   watcher.

## Data on disk

- `<runtime>/<projectKey>/session.json` — per-project state: installed UUID +
  source baseline, last build, last push, watcher PID, lifecycle state.
- `<runtime>/<projectKey>/handles.json` — the opaque element-handle registry.
- `<project>/.vibecat/` — durable, git-ignored artifacts (delivery staging).
- VibeCat writes **no** cookies, tokens or sctl credentials.

`sctl` keeps its own state (keys, control token, logs) in its own data directory;
VibeCat never reads or copies it.

## Retired components

`sync-server.js`, `sync-client-template.js`, `src/server.js`,
`src/browser-bridge.js` and `src/http-client.js` implemented the old
direct-websocket ScriptCat connection and the injected page bridge. They were
removed when sctl became the backend, together with their tests, so the old
protocol cannot be used as a silent fallback.
