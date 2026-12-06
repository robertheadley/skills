# VibeCat Development Learnings

## Review: GitHub user-star-count userscript

Date: 2026-12-05
Project: D:/AI/AIProjects/githubstars
Outcome: The corrected userscript counts public repositories each profile has starred. Final VibeCat browser validation passed with three loaded badges, 62 matching profile links, and zero fatal runtime errors. The VibeCat watcher and service were stopped cleanly.

### Lessons to carry forward

1. **Resolve metric ambiguity before choosing an API.** The phrase “how many stars a user has” can mean stars received across repositories they own or the number of repositories they starred. Those require different endpoints and different math. Ask one concise clarification when the metric is ambiguous; make the badge label, accessible name, tooltip, cache shape, and README state the selected meaning.

2. **Match token permissions to the selected endpoint.** The first implementation used owned repositories and suggested Metadata read. The clarified metric uses GitHub’s starred-repositories endpoint, whose optional fine-grained token permission is Starring read. Public lists can be read unauthenticated; an insufficient saved token should fall back to public access without exposing or logging the token. A token with the wrong scope will not provide authenticated rate-limit headroom.

3. **Version caches when meaning changes.** The previous cache contained a different kind of number. Bump the cache key when semantics change so valid-looking old values cannot be rendered as the new metric. Consider this for all cached derived data when its formula or source changes.

4. **State privacy and bounds in the UI.** Another user’s private starred list is not available to a request authenticated as the viewer; describe the count as public. Bound pagination and show a clear unavailable reason when the cap is reached. Do not present a partial count as complete.

5. **Use VibeCat as the browser inspection surface.** Inspect each relevant live page variant with VibeCat, use its query/tree/text/attribute tools to verify badge values and tooltips, and validate the exact delivered hash. The screenshot attempt can fail on cross-origin canvas taint; use bounded live DOM evidence when it does. Avoid switching to external browser automation when VibeCat has the required inspection capability.

6. **Preserve secret and lifecycle hygiene.** Keep tokens in the generated settings UI and ScriptCat storage; never read them back into logs. Record observable execution and validation evidence, then stop the project-scoped watcher and service through VibeCat.

### Workflow improvement

Before implementation, write a one-line metric definition and confirm it against the endpoint response shape. For this task the definition is: “count the public repositories returned by GET /users/{login}/starred.” Then use live page inspection to identify profile links, implement bounded pagination and versioned caching, verify rendered counts and accessible labels, record the run, and stop VibeCat.

### Task review note

The initial version completed a different metric than requested. The correction changed the endpoint, count calculation, badge wording, token-scope guidance, and cache key; the final browser validation passed. This was a requirements-interpretation miss, not a VibeCat build or delivery failure.

## Additional workflow findings

- Use the documented positional selector syntax, such as vibecat query CSS_SELECTOR --json. A successful command with zero matches can be a CLI argument mistake; check help and compare with live landmarks before concluding the page has no matching elements.
- Keep page inspection inside VibeCat when its bridge provides the needed evidence. An external browser cross-check was redundant in this task.
- Distinguish the active installed CLI from the tracked development checkout. Use vibecat locate for the installation, and put source learnings in the VibeCat checkout rather than the user's installed runtime directory.
- Treat ScriptCat synchronization as an explicit prerequisite. If a browser-extension permission blocks local synchronization, state the specific toggle, then verify the websocket connection and exact-hash browser acknowledgement.

Review note: One query used an unsupported selector flag before CLI help corrected the syntax. The same task also used external browser automation even though VibeCat's live inspection provided the necessary page evidence; future runs should remain on the VibeCat inspection path.
