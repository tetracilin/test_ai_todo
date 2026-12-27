# Agent skills setup, domain glossary and document-tree cleanup

Status: DONE (all three pull requests merged into `develop` on 2026-12-10).
Record written: 2026-12-15. Work done: 2026-12-10, in one Claude Code session.

## 1. Purpose

Give the engineering agent skills (triage, tickets, domain modeling, code review) a written
setup for this repository. Then give the fork one shared vocabulary, apply it to the
source-of-truth documents, and put every document in its correct folder.

## 2. What was built

| PR | Branch | Merged (UTC) | Content |
|---|---|---|---|
| #301 | `chore/agent-skills-setup` | 2026-12-10 08:30 | Agent skills configuration |
| #302 | `chore/domain-glossary` | 2026-12-10 09:25 | `GLOSSARY.md` and its vocabulary applied to the SSoT docs |
| #303 | `chore/spec-tree-cleanup` | 2026-12-10 09:32 | Stray `docs/` files moved, spec README refreshed |

### 2.1 PR #301 - agent skills configuration

- `CLAUDE.md`: new `## Agent skills` section (issue tracker, triage labels, domain docs).
- `technical-spec/agents/issue-tracker.md`: GitHub Issues through `gh`, with repo notes
  (factory auto-triage, the private scenarios repo that agents must not read).
- `technical-spec/agents/triage-labels.md`: the five default labels.
- `technical-spec/agents/domain.md`: single-context layout, ADRs in `technical-spec/adr/`.
- GitHub labels `ready-for-agent` and `ready-for-human` created. `needs-triage`,
  `needs-info` and `wontfix` already existed.

### 2.2 PR #302 - glossary and vocabulary

- New `GLOSSARY.md` at the repo root: 48 terms in eight groups (Organization, Work,
  Evidence and records, Conversation, Extension, Execution, Governance).
- `backlog.md`, `roadmap.md`, `design.md`: about 110 uses of "card" changed to "issue".
  Six uses of "artifact" in the evidence sense changed to "evidence" or "evidence item".
  One ASCII diagram row re-spaced. Each file got a pointer to `GLOSSARY.md` and a new
  `updated:` date.
- `CLAUDE.md`: a rule to use the glossary vocabulary.

### 2.3 PR #303 - document tree cleanup

- Moved `docs/designs/ceo-agent-mcp-auto-provisioning.md` to `technical-spec/designs/`.
- Moved `docs/factory/FACTORY0.md` to `technical-spec/fork/`.
- Moved `docs/factory/CANARIES.md` to `technical-spec/fork/factory-drills/`.
- The three moves are pure renames (0 changed lines). `docs/` no longer exists.
- `TODOS.md`: two references updated.
- `technical-spec/README.md`: added `agents/`, the moved files, and a table of documents
  that live outside the folder (SSoT trio, `CICD/`, `report/`).

## 3. Design decisions

### 3.1 Location

`CLAUDE.md` forbids a `docs/` folder. The skill defaults to `docs/agents/` and `docs/adr/`.
Decision: use `technical-spec/agents/` and `technical-spec/adr/`. `GLOSSARY.md` stays at the
repo root, where the skills look for it.

### 3.2 Domain layout and triage labels

- Single-context glossary, although the repository is a pnpm workspace. It is one product
  with one domain.
- Default triage labels. The factory's own PR labels (`agent-pr`, `agent-rework`,
  `agent-blocked`, `needs-human`, `factory-hold`) are separate and are not triage labels.

### 3.3 Vocabulary decisions (all taken by the owner)

| Question | Decision |
|---|---|
| Issue or Card | **Issue only.** Card is retired. |
| Meaning of "WP" | **Work package** means only the parent Issue with the `WP` label. A numbered `WP-n` is always a backlog ID. The WP-0 bot is called the **Chat bot**. |
| Work product or Artifact | **Work product** is the umbrella (any inspectable output of an Issue). **Artifact** is a Work product that is an uploaded file. |
| Routine | A **Routine** is a named, repeatable sequence of tasks. A **Scheduling routine** is its recurrence. |
| Trigger and Heartbeat | A **Trigger** is the scheduled check of a Scheduling routine. When it fires, each task becomes an Issue for its Assignee: an Agent task enters the Agent's backlog, a person's task lands in their **Inbox** as todo. A **Heartbeat** is the Agent's own recurring wake-up, when it picks up and runs its backlog. |
| Delivery-pipeline terms | **Removed** from the glossary (Factory, Dial, Staging, Production). `CLAUDE.md` already defines them. |
| Checkout | Defined as claiming an Issue. It is not a git checkout. |

Worked example the owner gave: the `project_health_check` Routine has three tasks, one for
an Agent (a document check that updates the health dashboard) and two for a person (create a
review meeting, update the Obeya report). Scheduled monthly on the first Tuesday, the Agent
task is assigned to the Agent, which runs it at its next Heartbeat. The two person tasks go
to todo in the person's Inbox.

### 3.4 What was deliberately not done

- No ADR. No decision met all three tests (hard to reverse, surprising, real trade-off).
- Historical design records still say "card". They are history.
- UI "card" components (kanban cards, gallery cards) are legitimate and were not renamed.
- `report/` was kept. The DSH loop plan and the `pr-report` skill write run reports there.

## 4. Results

### 4.1 Verification

- Word-level diff audit of PR #302: every change is a card-to-issue rename, an
  artifact-to-evidence change, a glossary pointer, a date, or the new `CLAUDE.md` rule.
- Grammar searches (`a issue`, `issue issue`, `issues issues`): no match.
- ASCII diagrams in `backlog.md` checked by eye: columns line up.
- PR #303: `git diff -M --stat` shows the three moves as renames with 0 changed lines.
  A repository search for the old paths found only `TODOS.md`, now updated. No workflow,
  script or test reads those paths.
- CI on all three PRs: `changes`, `unit`, `server-changes` and `server-tests` passed.
  `build`, `build-image` and the server test shards were skipped because the changes
  touched documentation only.
- No code changed, so no unit tests apply.

### 4.2 Repository state after the session

- `develop` contains all three changes. The branches `chore/agent-skills-setup`,
  `chore/domain-glossary` and `chore/spec-tree-cleanup` are merged.
- `feature/show-app-version` was deleted. Its work had already landed as PR #280.

## 5. Document tree analysis (summary)

Based on 343 tracked markdown files; about 140 analyzed in depth.

- Hubs by inbound references: `AGENTS.md` (95), `CLAUDE.md` (71), `backlog.md` (52),
  `roadmap.md` (32), `design.md` (23).
- About 28 of the 87 `technical-spec` files have no inbound references: 15 of 20 plans,
  6 architecture docs, and `t3-slice1-feature-plan.md` (2,524 lines, a living status
  tracker). Counts come from links and path mentions and can miss other references.
- Git dates mislead. A bulk move created most of `technical-spec/` on 2026-10-14.
- Three root-level files are unreferenced: `adapter-plugin.md`,
  `t3-security-tvr-w06-logref-leak-2026-08-30.md`, `SECURITY.md`.
- Local glossaries exist in `PLUGIN_SPEC.md` section 5, two workspace plans,
  `SPEC-implementation.md` section 9.4 and the 2026-10-23 adapters design section 4.0.

## 6. Open items

1. Rename "card" where it means a work unit: `technical-spec/fork/WP0-OPERATIONS.md` (16,
   the live runbook, do first), `discord-bridge/README.md` (5),
   `technical-spec/designs/t3-company-os-ssot.md` (12), `TODOS.md` (2). In
   `t3-slice1-feature-plan.md` (127) the uses are mixed.
2. Add a note to the Issue entry in `GLOSSARY.md`: "card" is fine for a UI component.
3. Add one line saying `GLOSSARY.md` wins over the local glossaries, and a glossary row in
   `technical-spec/README.md`.
4. Link `t3-slice1-feature-plan.md` from `backlog.md`. Add a short index for the orphaned
   architecture docs.
5. Code and glossary disagree on "routine". In the schema, `routines`, `routine_triggers`
   and `routine_runs` mean recurring Agent execution. The glossary defines Routine as a task
   sequence. Decide whether to rename the code concept or keep a note for engineers.
6. Event wake-ups of an Agent (assignment, @-mention) have no glossary term. The glossary
   Heartbeat covers only the recurring wake-up.
7. Open PR #224 ("Capture Discord DM photos as card evidence") used the old word in its
   title at the time of #302. Check it if it touches the renamed docs.
8. This record is itself unreferenced. Link it from the spec README if it should be found.

## 7. Session log

All times 2026-12-10 unless stated.

1. Ran the setup skill. Explored the repo: GitHub remote, `CLAUDE.md` present, `triage`
   skill installed, pnpm-workspace signals, no existing config.
2. Asked three questions: issue tracker (GitHub), triage labels (defaults), domain layout
   (single-context). Raised the conflict between the skill's `docs/` default and the
   `CLAUDE.md` rule. Owner chose `technical-spec/`.
3. Wrote the three `technical-spec/agents/` files and the `CLAUDE.md` block. Created two
   GitHub labels. Committed on `chore/agent-skills-setup`, pushed, opened PR #301. Merged
   08:30.
4. Tried to rebase `feature/show-app-version` onto `develop`. Conflicts in `AppVersion`
   files. Found the feature was already merged as #280. Aborted the rebase, then deleted
   the branch on the owner's request. The remote branch was already gone.
5. Seeded `GLOSSARY.md` from the roadmap, design notes, product spec, K6 domain map and
   backlog. Resolved open terms one at a time with the owner (Issue/Card, WP, Artifact,
   Routine/Trigger/Heartbeat, pipeline terms).
6. Rewrote the SSoT docs to match. Committed on `chore/domain-glossary`, opened PR #302.
   Merged 09:25.
7. Produced the document tree analysis. It found the `docs/` folder and the out-of-date
   spec README.
8. Moved the three `docs/` files, refreshed the README, opened PR #303. Merged 09:32.
9. 2026-12-15: confirmed all three PRs merged and wrote this record.

## 8. Rules followed

- Every change went through a `chore/*` branch from `develop` and a pull request. Nothing
  was pushed to `develop` or `main`.
- No auto-merge was enabled. No workflow, deploy or `CICD/` file was touched.
- Every PR filled in the pull request template, with a Thinking Path and Model Used.
- The private scenarios repository was never read.
