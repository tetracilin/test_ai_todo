# Self-improving skills: ideas for the company skill repo

Status: IDEAS. Nothing here is decided or scheduled. Each idea needs owner approval before it
becomes backlog work.
Written: 2026-12-15.
Related: `roadmap.md` (NEXT: Company skill repo), `design.md` (Company skill repo),
`GLOSSARY.md` (Skill, Company skill repo, Heartbeat, Run, Routine, Evidence).

## 1. Why

`design.md` says the company skill repo needs its own spec for versioning, review and rollout.
It names the Hermes agent workspace pattern as the template. The owner saw Hermes create and
update skills automatically and found it useful. This plan records how that idea could fit
this fork. It is the seed of the missing spec.

The roadmap asks for institutional memory at near-zero data-entry cost. Skills are
procedural memory. If agents write down what worked, an engineer's next task starts from a
better skill, and nobody fills a form.

## 2. What Hermes does

Hermes Agent (Nous Research) describes a closed learning loop: the agent keeps curated
memory, creates skills on its own after complex tasks, and improves those skills while it
uses them. A skill is a directory with a `SKILL.md` file in the agent's skills folder, in
the open `agentskills.io` format. Auto-created skills sit beside a curated bundled catalog.

Treat the claims with care. The learning happens at the agent layer (memory and procedures),
not in the model. Reports of speed gains come from blog posts that name no benchmarks, and
whether the loop compounds is still an open question in the community.

Sources:
- [Hermes Agent documentation](https://hermes-agent.nousresearch.com/docs)
- [How Hermes Agent's self-improving skills work](https://dev.to/crushforce/how-hermes-agents-self-improving-skills-actually-work-notes-from-building-a-real-agent-on-it-4dcn)
- [The anatomy of a self-improving agent](https://dev.to/nilambuilds/the-anatomy-of-a-self-improving-ai-agent-how-hermes-agents-closed-learning-loop-actually-works-4jk7)

## 3. What this repo already has

- Company skills that any authenticated Agent can create, edit and update. The default is
  open: no draft-only step and no activation approval unless a company sets a restriction
  (`technical-spec/product/PRODUCT.md`).
- Stable skill actions `skills.create`, `skills.edit`, `skills.update` and others, and
  skill versions (`SPEC-implementation.md`). The legacy `skills:suggest-changes` grant still
  exists.
- A `skills create` CLI command (`2026-05-26-skills-cli-catalog-contract.md`).
- Core safety rules that cannot be switched off: path containment, secret redaction, and
  activity logging of every skill change.
- An Agent runtime that loads skills per Run, and a hermes-gateway adapter for field Agents.

Consequence: Hermes-style auto-creation is possible today, but nothing slows it down. For
this fork a review step must be added on purpose.

## 4. Ideas

### 4.1 When an Agent proposes a skill (triggers)

1. **After a hard Issue.** A Run closes an Issue after many steps, errors or retries.
2. **After a human correction.** An engineer corrects the bot (for example the "wrong issue,
   reply the number" path). The correction says what the skill should have known.
3. **After repetition.** The same shaped Issue appears several times. This may also be a
   candidate for a **Routine**.
4. **On request.** An engineer or PM says "save this as a skill" on an Issue. This is the
   safest first trigger.

### 4.2 Proposal, not publication

- Auto-created or auto-changed skills enter as a **skill proposal**: a diff against the
  current skill version, or a new draft.
- The Board approves, edits or rejects the proposal. Only then does it roll out.
- Core is open by default, so the review step must be an explicit company restriction or a
  fork-side proposal state. Which one is an open question (section 7).
- Hermes publishes skills at once. This fork should not, because confidential and evidence
  rules are strict and a bad skill spreads to every Agent.

### 4.3 Update during use

- When an Agent follows a skill and has to deviate, or finds the skill wrong, it writes a
  proposal against that skill version. It never edits the live version in silence.
- The proposal links to the Run and the Issue that showed the problem. This is **Evidence**
  and fits the existing evidence-first design.
- Each skill version keeps a use count and an outcome note, so a later change can be
  compared with the version before it. Rollback is a version switch.

### 4.4 Safety and confidentiality

- Skills must never contain content from a **Confidential project**. Proposals from such a
  project are blocked, not redacted. Confidential content never enters chat bridges or this
  repository.
- Run the existing secret redaction and path containment checks on every proposal.
- Captured Vietnamese evidence stays verbatim in Issues. Skill text is English, matching the
  language boundary in `design.md`.
- A proposal cannot widen its own permissions or edit the skill policy.

### 4.5 Cost and charter

- Extraction costs tokens. Run it once per closed Issue, on a cheap model, under the
  existing **Budget** rules. No hidden spend.
- The self-development charter says: consolidation and bugfixes only, no autonomous feature
  invention, until the wedge metric is green. So the first release is proposals-only, with
  a person approving every one.

### 4.6 Curation as a Routine

A monthly **Scheduling routine** named `skill_health_check` fits the new glossary model. Its
tasks: an Agent task lists unused, duplicate and conflicting skills; a person task reviews
the list and retires or merges skills. This stops the skill set from growing without limit.

### 4.7 Portability

Keep skills in the open `agentskills.io` shape where possible. The roadmap promises that the
whole company (Agents, skills, memory, process templates) exports and imports, so a founder
can carry the system to the next project. Proposals and version history should export too.

## 5. Phases

| Phase | Scope | Gate to start |
|---|---|---|
| P0 | Manual trigger only: "save this as a skill" creates a proposal; a person reviews | Company skill repo spec approved |
| P1 | Agent-detected proposals (hard Issue, human correction, repetition); still reviewed | P0 used on real Issues for a pilot period |
| P2 | Update-during-use proposals with use counts and rollback | P1 proposals are mostly accepted |
| P3 | Auto-accept of low-risk updates (for example typo or example fixes) | Owner decision; may never ship |

## 6. Measures

- Share of proposals accepted, edited and rejected.
- Skill reuse: Runs that loaded a skill created from a proposal.
- Effect: re-brief and correction counts on Issues that used the skill, before and after.
- Cost of extraction per closed Issue.
- Rollbacks and blocked proposals (confidential or policy).

Do not claim gains without these numbers. The Hermes speed claims are not verified.

## 7. Open questions

1. Is the review step an explicit company restriction on `skills.create` and `skills.edit`
   for Agents, or a separate proposal state kept by the fork?
2. Who reviews: the PM, the CTO, or the owner of the skill?
3. Where do skills live: the company skill store only, or also a Git repository for review
   with pull requests (the hermes-agent workspace pattern)?
4. Does a proposal belong to an Issue (as a linked document or work product), or is it its
   own object? The K6 domain map says "no new tables without cause".
5. How are event wake-ups of an Agent (assignment, @-mention) allowed to trigger proposals?
   The glossary has no term for them yet.
6. The code already uses "routine" for recurring Agent execution, while the glossary defines
   Routine as a task sequence. Settle the naming before `skill_health_check` is built.
7. How does a proposal detect Confidential project content reliably, not only by project
   label?

## 8. Not in scope

- Training or fine-tuning any model.
- Skills that run without review, until P3 is approved.
- Changing the core skill policy defaults.
- Any change to `.github/workflows/`, `deploy/` or `CICD/`.
