# T3 Company OS

A personal company operating system built on a fork of Paperclip, the control plane for AI-agent companies. It turns messy contract-engineering execution into institutional memory with near-zero data entry.

## Organization

**Instance**:
One Paperclip deployment that an operator installs and controls. It can host many Companies.
_Avoid_: Server, tenant

**Company**:
The top-level unit of organization inside an Instance. Everything else belongs to exactly one Company.
_Avoid_: Org, workspace, account

**Goal**:
The reason a Company exists. All work traces back to it through a chain of parent Issues.
_Avoid_: Mission, objective

**Board**:
The human operators who plan, approve and govern a Company. Also the wide-screen, at-the-desk surface they use.
_Avoid_: Admin, manager

**Agent**:
An AI employee of a Company. It runs through an Adapter and reports to another Agent or to the Board.
_Avoid_: Bot (the field-facing one is the Chat bot), assistant

**Adapter**:
The runtime connection that defines how an Agent is invoked, observed and configured.
_Avoid_: Driver, connector

**Engineer's agent**:
The personal Agent of one field engineer. It receives chat messages and acts on that engineer's behalf.
_Avoid_: Assistant, copilot

## Work

**Project**:
A planning container for Issues. In T3, one Project per contract, or per opportunity during pre-sales.
_Avoid_: Contract, account

**Issue**:
A single unit of work with one assignee, a status and a parent chain up to the Company Goal. The canonical word in the product, code and chat.
_Avoid_: Card, task, ticket, item

**Work package (WP)**:
A parent Issue that groups the process steps of one phase. Marked with the `WP` label. "WP-n" with a number is always a backlog ID, never a Work package.
_Avoid_: Phase (as a separate object), epic

**Job order**:
A request for work that arrives from a customer or a lead, usually by forwarded chat message. It becomes a Issue.
_Avoid_: Work order, request

**Assignee**:
The single person or Agent responsible for an Issue. There is never more than one.
_Avoid_: Owner, collaborator, RACI role

**Checkout**:
The atomic claim that gives one Assignee the right to work an Issue now. It prevents double work.
_Avoid_: Lock, claim, git checkout (a different thing)

**Blocker**:
An Issue that must finish before another Issue can proceed.
_Avoid_: Dependency (as a separate object)

## Evidence and records

**Evidence**:
A filed artifact that proves work was done, such as a photo, document, commit or table row. Linked to a Issue.
_Avoid_: Proof, attachment (for linked objects)

**Evidence gate**:
The rule that a Issue cannot move to Done without at least one linked Evidence item. Cancelling is the deliberate escape.
_Avoid_: Done check, completion rule

**Evidence set**:
The group of Evidence items a process step requires.
_Avoid_: Document pack

**Dossier**:
The running record kept on every Issue: job order, clarifications, evidence log, scope changes and related table rows.
_Avoid_: Case file, log

**Filing act**:
One act of linking Evidence to a Issue. Its source is either the bot or a person.
_Avoid_: Upload, submission

**Definition of done**:
The list of requirements a Issue must meet, kept as a document on the Issue.
_Avoid_: Acceptance criteria

**Approval**:
A governed yes/no request that the Board answers before an action proceeds. A "no" sends the work back for revision.
_Avoid_: Sign-off, review

**Decision**:
A governed choice with a signed, effect-bearing workflow. Not a note of something decided in the past.
_Avoid_: Resolution, ruling

## Conversation

**Two-surface model**:
Chat captures; the Board plans. Field users talk to their Agent and never fill forms.
_Avoid_: Dual interface

**Chat bridge**:
The channel that carries messages between people and Agents, such as Discord or WhatsApp.
_Avoid_: Integration, connector

**Chat bot**:
The field-facing conversational Agent that engineers talk to. It offers four verbs: capture, re-brief, PM digest and tabular records.
_Avoid_: WP-0 (that is only its backlog ID), assistant

**The four verbs**:
The actions the chat bot offers: capture, re-brief, PM digest and tabular records.
_Avoid_: Commands, intents

**Capture**:
Turning an incoming message, photo or file into a Issue, Evidence or an answer.
_Avoid_: Intake (reserved for job-order Issues), logging

**Re-brief**:
The summary an Agent gives an engineer at the start of a task: current Issue, open Evidence gaps, next step.
_Avoid_: Recap, handover

**PM digest**:
The daily summary a project manager receives of Evidence filed and Issues blocked on missing Evidence.
_Avoid_: Report, standup

**Wedge metric**:
The share of Evidence items that arrive through the bot without the PM re-entering them. The test of whether the product works.
_Avoid_: KPI, adoption rate

## Extension

**Plugin**:
An installable instance-wide extension that adds capability without forking core.
_Avoid_: Add-on, module

**Platform module**:
A trusted in-process extension loaded directly by core, such as an Adapter, storage provider or secret provider.
_Avoid_: Plugin (these are different things)

**Tier 1 integration**:
File storage with version control and viewing. The workflow is download, edit in the native tool, re-upload with a version note.
_Avoid_: Basic integration

**Tier 2 integration**:
Editing inside the app. A tool earns Tier 2 only after Tier 1 shows demand.
_Avoid_: Advanced integration

**Skill**:
A reusable operating capability that Agents load. Company skills are shared by default and restricted only by explicit policy.
_Avoid_: Tool, prompt

**Company skill repo**:
The versioned, reviewed source of Skills that roll out across a Company.
_Avoid_: Skill library

## Execution

**Run**:
A tracked execution of an Agent started by a Heartbeat or wakeup.
_Avoid_: Job, session

**Project workspace**:
The durable, configured codebase or root directory of a Project.
_Avoid_: Repo, folder

**Execution workspace**:
The actual runtime workspace an Issue runs in. It may be isolated per Issue.
_Avoid_: Sandbox, checkout (that word means claiming an Issue)

**Work product**:
Any inspectable output of an Issue, such as a preview, PR, branch, commit, document or uploaded file.
_Avoid_: Output, deliverable

**Artifact**:
A Work product that is an uploaded file, such as a report or spreadsheet. Every Artifact is a Work product; a PR or branch is not an Artifact.
_Avoid_: Attachment (an attachment is any file on an Issue, not necessarily a deliverable), output

**Routine**:
A named, repeatable sequence of tasks, each for either an Agent or a person, such as a project health check.
_Avoid_: Cron job, automation, workflow

**Scheduling routine**:
A recurrence applied to a Routine for a Project, such as the project health check every first Tuesday of the month.
_Avoid_: Recurring task, scheduled routine

**Trigger**:
The scheduled check of a Scheduling routine. When it fires, each task of the Routine becomes an Issue for its Assignee: an Agent's task enters the Agent's backlog, and a person's task lands in their Inbox as todo.
_Avoid_: Timer, schedule, event

**Heartbeat**:
The recurring wake-up of an Agent, at which it picks up the Issues in its backlog and runs them. A Trigger only delivers work; the Agent starts it at its next Heartbeat.
_Avoid_: Tick, poll, Trigger

**Inbox**:
A person's list of Issues that need their attention.
_Avoid_: Queue, notifications

## Governance

**Budget**:
A spending limit on an Agent or Company. A hard stop pauses the Agent automatically.
_Avoid_: Quota, allowance

**Confidential project**:
A defense or government project whose content never enters chat bridges or this repository. Evidence goes to the NAS drop folder and Issues hold path references only.
_Avoid_: Secret project, restricted project
