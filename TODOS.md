# TODOS

Deferred work with enough context to pick up cold. Format: what / why / context / effort / priority.

## Deferred from /plan-eng-review of CEO-agent MCP auto-provisioning (2026-09-24)

- [ ] **Backfill MCP grants for already-hired agents** (P3, human: ~1d / CC: ~2-3h)
  - What: a one-time sweep granting existing ungranted agents their role's default tool-access profile.
  - Why: `technical-spec/designs/ceo-agent-mcp-auto-provisioning.md` only fixes agents hired going forward; agents hired before this ships stay unprovisioned until backfilled.
  - Context: reuses the same role→profile lookup that design builds (its Open Question #2). Touches every company's existing agents — higher blast radius than a single new hire, run it deliberately, not automatically.
  - Depends on: the role→profile lookup (Open Question #2) shipping first.

- [ ] **Re-sync agent MCP grant on role/profile drift** (P3, human: ~2-3d / CC: ~4-6h)
  - What: when an agent's role changes, or a `toolProfiles` definition it was granted from is later edited, re-sync the agent's MCP scope instead of leaving it fixed at hire-time.
  - Why: `technical-spec/designs/ceo-agent-mcp-auto-provisioning.md` explicitly deferred this (its Open Question #7) — today a grant is a one-time snapshot.
  - Context: needs a change-detection/event trigger on role changes and profile edits that doesn't exist yet — real scope, not a quick add.
  - Depends on: none blocking; independent follow-up.

- [ ] **Clean up tool-profile-bindings on agent termination** (P3, human: ~2h / CC: ~20-30min)
  - What: extend `agentsSvc.terminate()` (`server/src/services/agents.ts:914`) to also remove/revoke the agent's tool-profile-binding rows, matching the existing API-key-revocation right next to it (lines 929-932).
  - Why: found during `/plan-eng-review` of the MCP auto-provisioning design — `terminate()` revokes API keys but never touches tool-profile bindings, leaving them dangling on a terminated agent. Inert in practice today (terminated agents never heartbeat, so the binding never resolves into a live MCP server), but real leftover data that a future query or export not filtering by agent status would surface incorrectly.
  - Context: pre-existing gap, not caused by the MCP auto-provisioning design — that design just makes more grants exist to potentially dangle.
  - Depends on: none.

- [ ] **Add approvals table to company export/import portability manifest** (P2, human: ~1-2d / CC: ~4-6h)
  - What: give the `approvals` table (all types, not just the new `tool_access_grant`) a manifest entry + export-fidelity count in `server/src/services/company-portability.ts`, per the existing enumerated-manifest pattern (`packages/shared/src/types/company-portability.ts`'s ~20 `*ManifestEntry` interfaces).
  - Why: found during `/plan-eng-review` — `company-portability.ts` has zero `approvals` references today, so company export/import silently drops all pending and historical approval records, including the new `tool_access_grant` rows this design introduces. Same failure shape as the `t3-portability-enumerated-manifest` learning (`issue_evidence_links` shipped without a manifest entry in #40).
  - Context: pre-existing gap across the whole table, not specific to this design; this design just adds more rows that inherit it.
  - Depends on: none blocking.

## Deferred from /autoplan CEO review of WP-0 (2026-09-01)

- [ ] **NAS bulk-import tooling for confidential-project evidence** (P3, human: ~2d / CC: ~2h)
  - What: a helper that files path references for batches of confidential (defense/B2G) artifacts already on the NAS, so confidential projects get the same evidence-gate discipline without content ever entering chat or the repo.
  - Why: C16 keeps confidential projects off chat bots entirely; their engineers use the NAS drop folder, which today means manual per-file card linking.
  - Context: provider `nas` external objects are path-reference-only (backlog.md PC-007 AC3, AD-021/C16). Revisit when the first confidential project needs volume filing.
  - Depends on: PC-007 shipped.

- [ ] **Competitive/moat section in roadmap.md** (P3, human: ~1h / CC: ~10min)
  - What: ~10 lines naming the real competitor (status quo: PM keeps doing it manually; generic AI assistants over any group chat) and the moat claim (evidence gate + Teable/NAS/dossier integration — the system, not the chat bot).
  - Why: zero competitive analysis exists in the SSoT trio; it changes what gets defended (the substrate, not the bot). Flagged by /autoplan CEO outside voice (F8), 2026-09-01.
  - Context: roadmap.md is owner-edited; /autoplan deferred rather than editing a sibling SSoT.

## From /autoplan Final Gate (2026-09-02)

- [ ] **WhatsApp work package (deferred by gate decision: Discord-only pilot)** (P2, human: ~1-2w / CC: ~2d)
  - What: bind the WhatsApp Business Cloud API transport to the channel-agnostic verb pipeline: webhook with raw-body HMAC + rate limit + body cap, media content-type allowlist, 24h-window/template handling, per-message spend cap under budgets.
  - Why: second channel, taken up only after the four verbs prove out on the Discord pilot; decision made against the post-pilot channel comparison (WhatsApp vs Zalo OA).
  - Context: all WhatsApp-specific op ACs (1/4/12) in backlog.md carry a re-scope note pointing here. Evidence to gather first: pilot-human channel usage, Zalo OA API snapshot, Meta 2026-10-01 in-window AI-reply billing.
  - Depends on: WP-0 pilot verb validation; channel comparison recorded on C13.

- [ ] **Identity doctrine sentence in roadmap.md (owner edit)** (P2, human: ~15min)
  - What: add: "For now, Tecotec-specific wins on conflict; portability is preserved only as (a) no company-id hardcoding and (b) company export keeps working."
  - Why: gate decision D4 (2026-09-02) — resolves the portable-OS premise vs Tecotec-bound backlog tension before WP-0 implementation hits it.

## From /document-release status audit (2026-09-07)

All four found by auditing the docs against live repo and Actions state. The first two are the
reason the other two went unnoticed for five days.

- [ ] **Set `DISCORD_WEBHOOK_URL` as a repository secret** (P1, human: ~10min / CC: 0 — needs repo settings access)
  - What: populate the secret every report step reads, so failures actually post.
  - Why: all seven t3-nightly runs to date produced zero alerts. The deploy job logs `DISCORD_WEBHOOK_URL not set; skipping`; the `slow-tests` report step exits silently on `[[ -n "$WEBHOOK" ]] || exit 0`. CLAUDE.md promises "a failed deploy or e2e is reported to Discord with a link to the run" — today that never happens, which is why the other items here went unnoticed for five days.
  - Context: it must be a **repo**-level secret, not an environment secret. The `deploy` job declares `environment: staging`, but `slow-tests` (`t3-nightly.yml:199`, `runs-on: ubuntu-latest`) declares no environment at all, so an environment-scoped secret is invisible to it — and the slow-tests alert is the one that would have caught the test regressions. PLAN_CICD.md §2.3 already says repo secret. Channel 1534836487772704800.

- [ ] **Create the nightly artifact-storage secrets on kmv8** (P1, human: ~15min if staging MinIO credentials exist, ~1h if a staging bucket + user must be minted / CC: 0 — agents must not touch kmv8)
  - What: `/etc/t3/secrets/nightly/paperclip_artifacts_access_key` and `..._secret_key`, `root:ghrunner`, mode 0640, holding staging-scoped credentials.
  - Why: PR #78 made both mandatory in `t3-nightly.yml`'s fail-early check and in `deploy/compose.yaml`, and merged without the host-side prerequisite its own commit message demanded. Staging has been frozen at `c3c03e81` (2026-09-03) ever since.
  - Context: staging must never carry production bucket credentials. `deploy/paperclip-config.json` currently sets `storage.provider = "local_disk"` with no `accessKeySecretRef`, so nothing reads the values yet — placeholders would unblock the deploy, but leave a trap for whoever first points staging at S3.

- [ ] **Fix the two server-test regressions on develop** (P2, human: ~1-2h / CC: ~20min)
  - What: (a) `server-startup-feedback-export.test.ts` replaces `@paperclipai/db` wholesale and omits `externalObjects`, which `evidence-provider-minio.ts:131` dereferences at module scope — the file throws before any test runs. (b) `status-cards.test.ts:885` asserts `documentRevisions` is empty, but PR #81's dossier intake hook now seeds a revision for every created issue.
  - Why: both merged green because t3-ci runs no server vitest. Nightly has been red on them since 2026-09-04.
  - Context: (a) came from **PR #80** (`53d00239`), not #79 — `git log -S objectIdentityColumns -- server/src/services/evidence-provider-minio.ts` shows #80 hoisted the deref to module scope; under #79 every `externalObjects` reference sat inside a function body and the mock gap never fired at import. (b) came from PR #81. Two further failures on 2026-09-06 (`tool-gateway.test.ts:2357`, `workspace-runtime.test.ts:7619`) look like contention flakes — the failing set rotates run to run — so reproduce before touching them. Note the earlier nightlies (09-02, 09-03) failed on an unrelated third suite, `cli-invocation-safety.test.ts`.
  - Running these locally needs the plugin-SDK prebuilt first, exactly as the nightly does it: `pnpm --filter @paperclipai/plugin-sdk ensure-build-deps` before any `vitest run`, or you get `ERR_MODULE_NOT_FOUND` for `@paperclipai/plugin-sdk/testing`.

- [ ] **Fix the two remaining branch-protection gaps on `main`** (P2, human: ~10min / CC: ~5min — needs an admin token)
  - What: (a) ~~protect `develop`~~ **done 2026-09-09** — requires the three t3-ci checks, a PR, an up-to-date branch, and blocks force pushes and deletions; (b) turn off `allow_force_pushes` on `main`; (c) turn off `required_linear_history` on `main`.
  - Why: `GET /repos/.../branches/develop/protection` returns 404 "Branch not protected", so "never push directly to develop" is convention only. On `main`, `allow_force_pushes: true` contradicts the CLAUDE.md force-push rule, and `required_linear_history: true` contradicts the release procedure's "merge commit, not squash". The linear-history one is a live contradiction rather than a hard wall: `main`'s tip `2b696cad` is already a two-parent merge commit landed 2026-09-03, and `enforce_admins` is `false`, so the admin reviewer bypasses it. It will stop the first non-admin release.
  - Context: re-verified 2026-09-07 via `gh api`; see PLAN_CICD.md §2.1. Repo settings, not a code change — but reachable through the API with a `repo`-scoped token, which is how (a) was done, so this does not require the web UI.

## From /document-release operator-guide pass (2026-09-08)

- [ ] **Land or close the seven stale Dependabot PRs** (P2, human: ~1h spread over days / CC: ~10min per PR)
  - What: #93 (npm minor/patch group, 33 packages), #61 (lucide-react), #60 (@vitejs/plugin-react), #18 (commander), #13 (@types/supertest), #5 (@types/node), #2 (@mdxeditor/editor). None is rebased on current `develop`; the four oldest predate `t3-ci` existing, so their recorded check results are meaningless.
  - Why: PRs #62 and #63 were exactly this shape — opened 2026-09-02, merged 2026-09-07 97 seconds apart. #63 was five days stale with red checks; #62 had just been rebased and its checks were still RUNNING when it was merged, completing red six seconds later — and broke `develop` at `pnpm install --frozen-lockfile` for every job and both nightly stacks. Reverted in PR #91. The remaining seven sit in the PR list looking mergeable and carry the same hazard.
  - How to land one safely, one at a time: rebase it onto current `develop` → wait for `t3-ci` to actually re-run and go green → merge that one → confirm `develop` is still green → only then start the next. Never merge two in the same sitting; their lockfiles are computed independently and the second one's will not account for the first.
  - Context: `technical-spec/fork/operating-with-claude-code.md` records this as a repo-specific trap. The durable fix is branch protection on `develop` with "require branches to be up to date" — see the branch-protection item above — which makes this class mechanically unmergeable rather than relying on the reviewer remembering.
## From /plan-eng-review of the run-queue design (2026-10-14)

Design record: `technical-spec/specs/2026-10-14-kanban-run-queue-design.md`.

- [ ] **In-product RSS sampler for run memory** (P3, human: ~2d / CC: ~1h)
  - What: sample the peak resident memory of each run's process tree and store it per run.
  - Why: calibrate per-issue `slot_weight` values without manual steps. The first slice deferred it and uses a standalone script for the observation run.
  - Pros: automatic calibration data. Cons: platform-specific code (Windows and Linux), no sampling dependency in the repo today.
  - Context: `runChildProcess` is at `packages/adapter-utils/src/server-utils.ts:3288`. Build it only if the observation run shows more than a 3x memory spread between task types.
  - Depends on: the run-queue slice shipped.

- [ ] **Review inbox with a reviewer-capacity cap** (P2, human: ~1w / CC: ~3h)
  - What: one place where the approver sees `in_review` work and approves it or sends it back, plus a cap on how much can sit in review.
  - Why: the approver has no UI to act on `in_review` output. The run-queue slice orders and caps runs but does not add this surface.
  - Pros: closes pain #2 from the original request. Cons: needs the approver role named first.
  - Context: `in_review` already exists in `ISSUE_STATUSES`. Open question 4 in the design record asks whether the cap includes reviewer capacity.
  - Depends on: the run-queue slice shipped, so out-of-order output does not flood reviewers; approver named.

## From /plan-eng-review of the upstream adapters spec (2026-10-23)

- [ ] **Per-payer budget policy for user-supplied AI keys** (P3, human: ~1d / CC: ~1h)
  - What: decide whether spend on a user's own provider key counts against the company budget, a per-user budget, or neither.
  - Why: budgets auto-pause agents. With bring-your-own keys, the provider bills the user, but Paperclip still counts the spend. PR 4 of the series records which connection paid (D11) so either policy stays possible.
  - Context: `technical-spec/specs/2026-10-23-upstream-adapters-ai-connections-design.md` 4.5.
  - Depends on: PR 4 (`feature/ai-connections-foundation`) merged.

- [ ] **Runbook for rotating `secrets/master.key`** (P3, human: ~2h / CC: ~20min)
  - What: document how to back up and rotate the local secret-encryption master key without losing stored secrets.
  - Why: once users store their own AI keys (D5), losing or leaking `master.key` exposes or destroys every user's credentials.
  - Context: `server/src/services/secrets.ts` (`local_encrypted` provider); instance state under `~/.paperclip/instances/<id>/secrets/`.
  - Depends on: nothing; more urgent once PR 4 merges.

- [ ] **Per-credential usage view for key owners** (P3, human: M / CC: S)
  - What: show a key owner which agents use their AI connection and when it last ran.
  - Why: deferred from /autoplan CEO review (E3), 2026-10-23; owners cannot see where their key is used.
  - Context: belongs to sub-project 2 (BYO-key onboarding UI); data comes from the D11 payer column and D17 events in `technical-spec/specs/2026-10-23-upstream-adapters-ai-connections-design.md`.
  - Depends on: PR 4 (`feature/ai-connections-foundation`).

- [ ] **Auto-migrate existing Claude `user_secret_ref` bindings to managed connections** (P3, human: M / CC: S)
  - What: offer existing agents with an `ANTHROPIC_API_KEY` / `CLAUDE_CODE_OAUTH_TOKEN` `user_secret_ref` binding a one-step move to a managed connection.
  - Why: deferred (E4); adoption is rejected while a conflicting env binding exists, so every existing agent needs a manual step otherwise.
  - Context: conflict rule `AI_CONNECTION_CREDENTIAL_CONFLICT` in the spec's 4.5; existing bindings in `server/src/services/secrets.ts` and `agent-secret-bindings.ts`.
  - Depends on: PR 4; owner choosing approach A at the PR-P2 gate.

- [ ] **Per-credential spend shown to the key owner** (P3, human: M / CC: S)
  - What: show each key owner the spend recorded against their credential.
  - Why: deferred (E5); with bring-your-own keys the user pays the provider, and budgets alone do not show that.
  - Context: builds on the D11 nullable payer column on cost events; related to the per-payer budget TODO above.
  - Depends on: PR 4.

- [ ] **Server-side provider proxy for subprocess adapter egress** (P3, human: L / CC: M)
  - What: route Claude Code / Hermes subprocess provider traffic through a server-side proxy that applies the egress guard per connection.
  - Why: the egress guard in the upstream-adapters spec pins the provider base URL at config write and run start, but a DNS rebind inside the subprocess is a documented residual risk (eng review H3, 2026-10-23).
  - Context: `technical-spec/specs/2026-10-23-upstream-adapters-ai-connections-design.md` 4.4 and 4.6.
  - Depends on: PR 5 (`feature/custom-model-providers`).

## From the owner (2027-01-02)

- [ ] **Switch on photo storage for the Discord bot** (P1, human: ~1h / CC: 0 — needs server settings)
  - What: point the server at the NAS MinIO (`PAPERCLIP_STORAGE_EXTERNAL_*`), give it a model (`PAPERCLIP_WP0_LLM_BASE_URL`, `PAPERCLIP_WP0_LLM_MODEL`, company secret `WP0_LLM_API_KEY`), run the Discord bridge, and send real photos.
  - Why: the owner asked for photo upload with priority. The code is there (F-CAP-1, F-CAP-2) but stores nothing until these are set; until then the bot says so.
  - State on 2027-01-02: the owner confirmed that photos go to the NAS MinIO (`technical-spec/designs/minio-nas-artifact-storage.md`). The servers reach it and mount key files, but no deployed config names the endpoint and bucket, and the keys differ: the NAS accepts the one on staging, refuses the one on beta (`InvalidAccessKeyId`), and the one on production was not tried. So: install a valid key for the limited `paperclip-artifacts` user, set the endpoint and the bucket, and give each environment its own `PAPERCLIP_STORAGE_EXTERNAL_PREFIX`. The cleanup of unlinked files deletes by database row, so an environment that is a copy of another must not share its files.
  - Context: settings are in `technical-spec/fork/WP0-OPERATIONS.md` §2, the test steps in `report/2026-11-19-f-cap-1-2-capture-pipeline.md`. Without the model, every photo goes to the engineer's triage Issue. When it is on, update `technical-spec/fork/WP0-QUICKSTART-VI.md`.
  - Depends on: none blocking.

- [ ] **Store photos that come with a job order** (P2, human: ~1d / CC: ~1h)
  - What: link the files of a forwarded or typed job order as evidence to the Issue it creates.
  - Why: today only their names are written into the description, so the engineer still uploads those by hand.
  - Context: `discord-intake.ts` creates the Issue, `discord-capture.ts` already downloads, stores and links. No model call is needed: the Issue is known.
  - Depends on: none blocking.
