# Revision Ingest

Merge a human-edited generated document back into the authoritative source that produced it —
as data, with stable identities, and with proof.

> A rendered catalog, report or export is a delivery format, not a source of truth.
> When someone edits it and hands it back, the edit is real work that has to land in the data.

## Why it exists

Reading a revision by eye does not scale to the moment it matters. In the reference case a
15,000-line catalog came back edited: of 448 records, **40 were new and 31 had rewritten text**.
Nothing about the document announced that — an edit to 31 records and an edit to all 448 look
identical on screen.

Parsing both revisions and diffing records turned that into a number, and then into a repeatable
ingest. It also surfaced three defects that visual review would have shipped:

- **Ids were positional.** The revision renamed one entry, which re-sorted its neighbours and
  silently renumbered three ids — repointing every reference to them, including the revision's own
  cross-references. Ids are now pinned to a stable key.
- **The ingest tool was destructive.** It wrote only the *new* records, so a second run wrote an
  empty file and deleted the import. It now regenerates the section and refuses to write nothing.
- **The freshness check used a floor.** `>= 460 urls checked` passed contentedly while 26 newly
  added citations had never been requested. It now asserts equality against the current set.

## What you get

- **A diff that speaks in records** — added, removed, and modified-per-field, plus the
  field-label delta that *is* the schema change.
- **Comparison traps handled** — renderings sort lists and union merged fields, so a naive
  comparison reports every record as changed; the discipline compares like with like.
- **Stable ids** — a committed lock keyed on a stable source key, with new ids minted only for
  genuinely new records, and a one-time bootstrap to adopt a revision's own numbering.
- **Idempotent ingest** — regenerated, never appended; second run is a no-op, and that is tested.
- **Gates that re-derive** — an audit that recomputes classifications instead of trusting the
  build, an independent validator, and exact-set freshness.
- **The human's policy imported verbatim** as a first-class document, not paraphrased away.

## Quick start

```bash
python tools/diff_revision.py ANTI-PATTERNS.md incoming/NEW.md   # what changed, as data
python tools/ingest_revision.py incoming/NEW.md                  # report only
python tools/ingest_revision.py incoming/NEW.md --apply          # write to source records
python tools/build_catalog.py && python tools/audit.py           # rebuild and prove
```

See [SKILL.md](SKILL.md) for the workflow, the id-stability rule, and the pitfall list.

## Reference implementation

`D:\AI\AIProjects\agent-anti-patterns` — a 448-record anti-pattern catalog whose `tools/`
directory holds `diff_revision.py`, `ingest_revision.py`, `bootstrap_id_lock.py`, `audit.py`
and the independent `validate_research.py`.
