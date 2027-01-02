# F-CAP-1 and F-CAP-2: capture pipeline and triage fallback

- **Status:** built and reviewed; waiting for human validation on a real Discord DM
- **Units:** F-CAP-1 (capture pipeline, one bounded LLM call) and F-CAP-2 (fallback to a triage Issue), WP-0 verb 1
- **Plan:** `technical-spec/designs/t3-slice1-feature-plan.md`, section B.3
- **Date:** built 2026-11-19 (#224, into `develop`); moved to `beta` and reworked 2027-01-02

> **Changed on 2027-01-02:** the owner decided that no caption or Issue title goes to an outside
> model. The model call is removed. The engineer picks the Issue by number (F-CAP-5). The model
> steps below are history; the operator settings and the validation steps are current.

## What the feature does

An engineer sends a photo or a file to the bot in a Discord DM. The file becomes evidence on
one of that engineer's open Issues, and the bot confirms in one Vietnamese line.

1. The bridge pairs a photo with the text sent just before or after it (20 seconds).
2. The server downloads the file from the Discord CDN and checks its type.
3. The server asks the model once: which of the engineer's open Issues, what kind of
   evidence, and a short English gloss.
4. The server stores the file in the evidence bucket. Then, in one transaction, it settles
   the message, checks that the engineer still owns the Issue, links the file with
   `source = bot`, and writes one dossier line with the caption word for word.
5. If the model gives no usable answer after one more try, or cannot be reached, the file
   goes to the engineer's `Unsorted chat captures` Issue. Nothing is lost.

## Review findings of #224 and where each is tested

| Finding | Fix | Test |
|---|---|---|
| Fast photos lose their captions | One engineer's messages are handled in order | `dmPairing.test.ts` "pairs a photo that arrives while the server is still answering" |
| Photo pairing swallows job orders | The server decides what is a caption (`captionUsed`) | `dmPairing.test.ts` "sends a job order that follows a photo"; route test "does not take ... for its caption" |
| Quick photos get dropped | Same queue | `dmPairing.test.ts` "drops none of several photos" |
| Replay steals live captions | The replay skips live messages and pairs by timestamp | `dmReplay.test.ts` "leaves a photo alone", "gives a replayed photo its caption back" |
| Retries scatter evidence | One filing transaction after all uploads | `discord-capture.test.ts` "leaves no photo behind when a multi-file capture fails halfway" |
| Confirmed captures lose their text | The dossier line is in that transaction; the caption is also in the activity entry | `discord-capture.test.ts` "files nothing when the caption cannot be written" |
| Reassigned Issues still receive writes | Ownership is checked again under the row lock | `discord-capture.test.ts` "files on the triage Issue when the chosen one is ..." |
| Slow captures run twice | The claim is renewed, and a lost claim cannot file | `discord-capture.test.ts` "files once when a second attempt takes over"; `discord-dm-inbox.test.ts` "lets an expired attempt change nothing" |
| Photo retries stop too soon | A storage outage does not use up an attempt | `discord-dm-inbox.test.ts` "through any number of storage outages" |
| Concurrent photos create extra Issues | Find-or-create runs under a lock | `discord-capture.test.ts` "files photos that arrive together" |
| Saved captions change | The caption is kept as a JSON string | `discord-capture.test.ts` "gives back exactly what the engineer typed" |
| Docs misname Issues | Reworded | - |

An independent review of #450 found more, also fixed and tested:

| Finding | Fix | Test |
|---|---|---|
| A photo is confirmed although an earlier upload died before it stored the bytes | A stored file is reused only when its row names the blob | `evidence-provider-routes.test.ts` "stores the bytes again" |
| A failed upload deletes evidence that another message already filed | The row is written after the bytes, and a failure deletes no row | same file, "keeps evidence that is already linked" |
| A locked dossier loses the photo | The line is skipped, the photo is filed, and the caption stays in the activity entry | `discord-capture.test.ts` "whose dossier is locked" |
| Odd characters from the model or the caption block the filing | NUL and half emoji are removed | `discord-capture.test.ts` "text that Postgres would refuse" |
| Captions reach the server log when a request fails | The log keeps only field names for DM requests | `http-log-redaction.test.ts` "never what the engineer wrote" |
| Two captures that share photos can block each other | The files are locked in one order | `discord-capture.test.ts` "in opposite order" |

Run against the code of #224, 10 of the bridge tests and 14 of the capture tests fail.

## What was not tested

- **No real Discord message, no real model, no real MinIO.** All three are replaced in the
  tests. The first real run is the human validation below.
- **Matching quality.** How often the model picks the right Issue on real Vietnamese
  messages is F-CAP-4 (the eval suite, 90% bar). It is not part of this change.

## What an operator must set before it stores anything

1. The evidence bucket: `PAPERCLIP_STORAGE_EXTERNAL_ENDPOINT` and
   `PAPERCLIP_STORAGE_EXTERNAL_BUCKET` (and its two secret files). Without it the bot says
   that photos are not stored on this server.

## Human validation steps

After the setting above, with a linked Discord account that has two open Issues:

1. DM the bot one photo, then within 20 seconds a caption. Expect one reply with a numbered list
   of the two Issues, and the file on `Unsorted chat captures`.
2. Send `1`. Expect `Đã chuyển ... sang thẻ <Issue>`, the file under that Issue's evidence, and a
   dossier Evidence-log line with the caption word for word.
3. Send the number of the other Issue. Expect the file there, and no longer on the first.
4. Send `99999`. Expect a reply that no Issue matches, and nothing moved.
5. DM the caption first, then the photo. Expect one reply.
6. DM a photo, then `việc mới: ...`. Expect the photo filed and a new Issue.
7. Close all Issues but one and DM a photo. Expect `Đã ghi vào thẻ <Issue> — ...`.
8. Close that one and DM a photo. Expect a reply that names the triage Issue.

## Models used

- 2026-11-19: Anthropic `claude-fable-5-2` in Claude Code.
- 2027-01-02: Anthropic `claude-opus-5-6` in Hermes Agent.
