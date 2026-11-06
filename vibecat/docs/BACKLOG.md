# Backlog

## Follow-ups

- Verify the sctl `run` / `logs` / `service` / `scriptcats` workflow end-to-end
  against an sctl newer than 0.2.0 once one is installed here; today those
  commands are feature-detected and only their absence path is exercised in tests.
- Add an opt-in, environment-gated smoke test against a real daemon + paired
  ScriptCat and sctl Browser; the default suite must stay side-effect free.
- Add POSIX CI runners so Windows/MSYS/WSL path unit coverage is complemented by
  native Linux and macOS process-lifecycle coverage.
- Add cryptographic installation package signatures if VibeCat is distributed
  outside local source-controlled repositories.
