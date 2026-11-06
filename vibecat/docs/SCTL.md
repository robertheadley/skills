# sctl backend, feature matrix, and inspected versions

VibeCat delegates **every** ScriptCat and browser operation to the official
[`sctl`](https://github.com/scriptscat/sctl) CLI. VibeCat keeps the project
development loop (resolve/build/watch/validate) and adds a transparent
passthrough plus a small set of higher-level workflow commands.

## Versions inspected

| Component | Version / revision | How |
|---|---|---|
| sctl (installed, the authority for behavior) | `0.2.0`, commit `340200b3c8387c6c7e60e38c2df41e325706e929`, built 2026-10-10, go1.26.3 windows/amd64 | `sctl version -o json` |
| sctl (upstream default branch) | `a3f8ed2` ("sctl Skill 改为通过 npx skills 安装") | clone of `scriptscat/sctl@main` |
| ScriptCat userscript skill | `skills/scriptcat-userscript` at scriptcat `main` | sparse clone of `scriptscat/scriptcat@main` |
| VibeCat | 3.0.0 (this change) | `vibecat version --json` |

**Important:** the installed sctl 0.2.0 predates several commands that exist in
the sctl repository and its specs — `run`, `logs`, `service`, and `scriptcats`
are **not** in 0.2.0's `sctl --help`. VibeCat therefore **feature-detects**
those commands at runtime instead of assuming them (see `sctl-features` in
`vibecat doctor`). The passthrough forwards them regardless; when the installed
sctl does not know a command it fails with sctl's own `unknown command` error and
exit code 3, exactly as running `sctl` directly would.

## Transparent passthrough

```text
vibecat sctl <command> [args...]
```

`vibecat sctl` delegates to the installed `sctl` executable through
`spawn` (never a shell). It applies **no command allowlist**: every current and
future sctl command and flag passes through. Argument boundaries, stdin, stdout,
stderr, the exit status, and cancellation signals are preserved, and output is
**not** captured or logged, so cookie values, `Authorization` headers and page
data are never copied into VibeCat state or diagnostics.

Exit codes are sctl's own: `0` success, `1` rejected in the browser, `2` voided
(timed out / Ctrl-C / extension disconnected), `3` any other error.

## Feature matrix

Every command group in `sctl --help` is reachable through `vibecat sctl …`. The
"VibeCat workflow" column says whether a higher-level VibeCat command also uses
that group directly.

| sctl group | Reachable via passthrough | VibeCat workflow uses it | Note |
|---|---|---|---|
| `serve` (bridge daemon) | yes | indirectly (required backend) | VibeCat never starts, stops or restarts a shared service; start it yourself or via `sctl service`. |
| `service install\|uninstall\|start\|stop\|restart\|enable\|disable\|status` | yes | no | Absent in sctl 0.2.0; feature-detected. VibeCat never manages the service automatically. |
| `connect` (pairing code) | yes | no | Pairing is a user action; VibeCat only reports the resulting state. |
| `status` | yes | yes | `vibecat status`, `vibecat connect`, `vibecat doctor`. |
| `scriptcats [list\|forget]` | yes | yes (with fallback) | Absent in 0.2.0; VibeCat falls back to the `scriptcats` field of `status -o json`. |
| `browsers [list\|forget]` | yes | yes | `vibecat status`/`doctor` instance listing. |
| `get [uuid]` / `-o source` / `--lines` | yes | yes | Identity lookup by `@name`+`@namespace`; source baseline for conflict detection. |
| `grep <uuid> <query>` | yes | no | Available for agents that want it. |
| `install <url\|file>` | yes | yes | `vibecat push` (delivery). Blocks for browser approval. |
| `edit <uuid>` | yes | yes | `vibecat edit`, and `vibecat push` for a bundle over the frame limit when edits are supplied. |
| `enable` / `disable` | yes | no | Approval-gated; not on VibeCat's default path. |
| `delete <uuid>` | yes | no | Approval-gated; VibeCat never deletes a script on its own. |
| `run <uuid>` | yes | yes | `vibecat run`; absent in 0.2.0 → `SCTL_RUN_UNSUPPORTED`. |
| `logs <uuid>` | yes | yes | `vibecat logs`, and `vibecat run` output. |
| `tabs list\|open\|close\|activate\|…` | yes | yes (list) | `vibecat status`/inspection target the tab matching `@match`; `--tab` overrides. |
| `windows …` | yes | no | Passthrough. |
| `groups …` | yes | no | Passthrough. |
| `reading-list …` | yes | no | Passthrough. |
| `history …` | yes | no | Passthrough. |
| `browsing-data clear` | yes | no | Passthrough (`--yes` semantics preserved). |
| `recent …` | yes | no | Passthrough. |
| `downloads …` | yes | no | Passthrough. |
| `cookies list\|get\|set\|rm\|clear` | yes | no | Passthrough; values returned unmasked by sctl. VibeCat does not block, redact or copy them. |
| `bookmarks …` | yes | no | Passthrough (destructive ops need `--yes`, removal needs browser approval). |
| `extensions …` | yes | no | Passthrough. |
| `page snapshot\|click\|fill\|…\|eval\|screenshot\|goto\|wait\|detach` | yes | yes | `vibecat inspect …`, `query`, `query-xpath`, `attributes`, `text`, `styles`, `rect`, `highlight`, `selector …`, `mutations …`, `call`, `screenshot`, and execution verification (`page eval` marker). |
| `debug start\|stop\|status\|console\|network\|request\|clear` | yes | yes | `vibecat events` (`debug console`) and `vibecat validate` runtime-error checks. |
| `cdp send\|endpoint\|status\|close` | yes | no | Passthrough. |
| `mcp` | yes | no | Passthrough. |
| `completion` | yes | no | Passthrough. |
| `version` | yes | yes | `vibecat version`, `vibecat doctor`. |

### Limitations stated honestly

- **`run` / `logs` / `service` / `scriptcats` require a newer sctl than 0.2.0.**
  VibeCat detects this (`sctl-features` in doctor, `SCTL_RUN_UNSUPPORTED` /
  `SCTL_LOGS_UNSUPPORTED` errors) and tells you to upgrade; it never invents a
  substitute protocol. On an older *ScriptCat*, `run`/`logs` fail with
  `METHOD_NOT_FOUND` (exit 3) from sctl, which VibeCat surfaces unchanged.
- **Multi-instance targeting** uses sctl's own `--scriptcat <name|id>` /
  `SCTL_SCRIPTCAT` and `--browser <name|id>` / `SCTL_BROWSER`. VibeCat passes the
  user's `--scriptcat`/`--browser` through and never guesses among several online
  instances (`SCRIPTCAT_AMBIGUOUS` / `BROWSER_AMBIGUOUS`).
- **Approval semantics are sctl's.** VibeCat does not enable, broaden or change
  "always allow" settings, and does not add a policy that makes a supported sctl
  feature unreachable. Write operations block until the user decides; VibeCat
  reports rejected (`SCTL_APPROVAL_REJECTED`) and voided (`SCTL_APPROVAL_VOIDED`)
  as distinct states.
- **The `@require file:///…` development stub** documented by the ScriptCat skill
  is a supported *option* for a page or background script, not a hidden
  dependency: deliver the stub with `vibecat push` (or `vibecat sctl install`),
  and the browser must grant "Allow access to file URLs". VibeCat does not use it
  to bypass ScriptCat's approval model.
