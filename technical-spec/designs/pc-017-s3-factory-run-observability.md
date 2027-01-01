# Design: PC-017 S3 — factory runs in the run view

Repo: tetracilin/test_ai_todo · Story: `backlog.md` PC-017 AC 6 · Status: ACCEPTED 2027-01-01 (owner accepted defaults D1–D3)
Written 2027-01-01 on `beta` 2abc35595. Facts below were read on KVM8 the same day.

## Problem

S1 and S2 show the prompt, tool calls, and output of runs that **Paperclip starts**. The
self-development factory runs outside Paperclip, so none of its runs appear there. To see why
a builder or the reviewer did something, the owner reads GitHub Actions logs, Hermes
`state.db` files on KVM8, or a JSONL file on the home desktop.

## Where factory runs are recorded today

| Engine | What it records | Prompt | Tool calls | Output, cost | Link to Issue / PR |
|---|---|---|---|---|---|
| Hermes kanban workers (`t3-backend`, `t3-frontend`, `t3-bugfix`, `t3-architect`, …) | Profile `state.db`: `sessions` (system prompt, model, tokens, `estimated_cost_usd`), `messages` (role, content, `tool_calls`, `tool_name`, `tool_call_id`) | yes | yes, paired by `tool_call_id` | yes | kanban `task_events` kind `owner_admitted` holds `{db, session_id}`; the task's `branch_name` is `t3-factory/t_<id>-…`, the PR head branch |
| Reviewer and triage (`t3-agent-review.yml`, `t3-agent-triage.yml`, `anthropics/claude-code-action@v1`) | Job log only (`show_full_output: true`). The action's `execution_file` is not uploaded | in the log | in the log | verdict JSON | PR number is the workflow input |
| `claude-coder.sh` / `claude-designer.sh` (KVM8, owner's Claude login) | `/root/factory/claude-*/<run>/prompt`, `result.json` (`--output-format json`: final answer only) | yes | **no** | yes | tree / worktree path |
| Desktop Claude Code loop | `YYYYMMDDTHHMMSSZ-issue-<n>.jsonl` on the home desktop | yes | yes | yes | Issue number in the file name |

Measured on KVM8, 2027-01-01:

- Kanban: 973 task runs; 120 carry `owner_admitted` (since 2026-12-27; older runs have no
  session link). By profile: t3-frontend 48, t3-backend 43, t3-bugfix 21, t3-architect 8.
- Last 60 linked sessions: median about 215k characters, max about 593k, median 26 tool-call
  messages.
- **18 messages in those 60 sessions contain secret-shaped strings** (GitHub tokens, `sk-` keys,
  private-key headers). Factory transcripts must be scrubbed **before** they leave KVM8;
  Paperclip's `redactForRun` only knows secrets registered in Paperclip.

## Options

**A. Import into Paperclip as runs (recommended).** A small importer on KVM8 converts each
finished factory run into the neutral transcript format and posts it to Paperclip. The run
then shows in the existing run detail page and the Runs page with no new UI.

**B. Link out.** Paperclip stores only a link per run. Hermes `state.db` and desktop files
have no web view, so the link leads nowhere useful. Rejected.

**C. External trace store (Langfuse or similar).** A second UI and a second login, and it
does not cover Paperclip-started runs, which S1/S2 already show. Kept as the fallback if
volume outgrows Paperclip (PC-017 open question b).

## Design (option A)

### Paperclip side

1. **Factory agents.** One Paperclip agent per factory role (`factory-t3-backend`,
   `factory-reviewer`, …) in the company chosen by the owner (decision D1), adapter type
   `factory_import`. These agents are never woken by Paperclip: the adapter's execute
   returns an error saying it only holds imported runs.
2. **Import endpoint.** `POST /api/agents/:id/imported-runs`, board or company API key,
   body `{ externalId, source, startedAt, endedAt, status, model, provider, usage:{input,
   output, cached, costUsd}, issueRef?, prRef?, branch?, entries: TranscriptEntry[] }`.
   It creates a `heartbeat_runs` row (new invocation source `import` in `HEARTBEAT_INVOCATION_SOURCES`), writes `entries` to the
   run log store as one JSON line per entry, and stores usage where `runMetrics` reads it.
   `externalId` is unique per agent, so a repeated import is a no-op.
3. **UI parser.** `ui/src/adapters/factory-import` parses one `TranscriptEntry` JSON per log
   line. The run detail page then renders prompt, tool timeline, output, and cost as for any
   run. "Not captured" (S1 AC 5) covers parts an engine does not record.
4. **Issue link.** When `issueRef` matches an Issue in the company, the run joins the
   Issue's run ledger; otherwise `prRef` and `branch` are shown as text.
5. **Limits.** Reject bodies over 8 MB; truncate a single tool output over 256 kB and keep
   its full size in the entry (the existing "Show all" note reads it).
6. **Redaction stays.** The endpoint scrubs with `redactDiagnosticText` and
   `redactHomePathUserSegments` on import, and the run API still applies `redactForRun` on
   read; the importer scrubs first (below), so there are three layers.

### KVM8 side (`scripts/factory/import-runs.py`, run from the kit on KVM8)

1. **Hermes workers.** Every 10 minutes (systemd timer): read kanban runs ended since the
   last cursor that have `owner_admitted`; open the profile `state.db` read-only; map
   `system` → prompt entry, `assistant` → `assistant`/`thinking`, `tool_calls` →
   `tool_call`, `tool` rows → `tool_result` (by `tool_call_id`), session usage → `result`.
   `issueRef` from the PR's `Closes/Refs #n`, `prRef` from the task summary.
2. **Reviewer and triage.** Add `actions/upload-artifact` of the action's `execution_file`
   to the review and triage jobs (output name to confirm against the action version in S3c; retention 7 days, review job has no write token, the
   artifact is readable only by repo members). The importer downloads it with `gh`, converts
   it, and deletes nothing. This is a workflow change, so it is its own PR on `develop`
   (the reviewer file is read from `develop`).
3. **claude-coder / claude-designer.** These scripts live in `/root/factory`, outside the
   repo; the operator switches `--output-format json` to `stream-json --verbose`
   (same flags otherwise, `result.json` still written) so tool calls are recorded; the importer reads `stream.jsonl`.
4. **Desktop loop (later).** The desktop pushes its run JSONL to KVM8 over the existing
   `kvm8-ops` mailbox; the importer reads them from there. Not in the first slice.
5. **Scrub before send.** The importer is Python (like `card-sync.py`, sqlite3 in the
   standard library), so it carries its own patterns: GitHub tokens, `sk-` style keys, AWS
   keys, private-key blocks, `Bearer` values, `KEY=`/`TOKEN=`/`SECRET=` assignments, and
   home-path user segments. Nothing is logged unscrubbed. A test feeds the 18 known hits (as fixtures with fake
   values of the same shape) and asserts none survive.
6. **Cursor and failures.** Cursor file `/root/factory/import-runs.cursor`; a failed post is
   retried next tick and listed in the factory daily report; the importer never blocks
   the factory.

## Slices

| Slice | Content | Issue |
|---|---|---|
| S3a | Paperclip: `factory_import` adapter, import endpoint, server-side scrub, UI parser, tests | #429 (`agent-ready`) |
| S3b | KVM8 importer for Hermes workers + scrubber + tests; operator adds the timer | #430 (after #429) |
| S3c | Reviewer/triage transcript artifact (separate `ci` PR on `develop`, human review) + importer | #431 (`ci`, `needs-human`) |
| S3d | claude-coder / claude-designer `stream-json` (operator) + importer | #432 (after #430) |
| S3e | Desktop loop via `kvm8-ops` mailbox | #433 (later) |

S3a lands first; S3b gives most of the value (builders are where "why did it do that"
questions come from).

## Owner decisions (2027-01-01: defaults accepted)

- **D1 — instance and company.** A company "T3 Factory" on the instance the owner uses
  daily, visible to the owner only.
- **D2 — retention.** 30 days of imported transcripts, then keep the run row and usage only.
- **D3 — reviewer artifact.** Yes, a 7-day artifact of the review and triage transcripts.

## Not in scope

- Backfilling runs before 2026-12-27 (no session link).
- Re-running or steering factory runs from Paperclip (PC-017 AC 7: read-only).
- The Org-chart routing/cost view (owner request 2026-12-27); imported usage feeds it later.
