import { MessageReferenceType, type Attachment, type Message } from "discord.js";
import { DiscordIntegrationApiError, type DiscordDirectMessageResult, type DiscordIntegrationClient } from "./discordIntegrationClient.js";

export interface DirectMessageContext {
  paperclip: Pick<DiscordIntegrationClient, "sendDirectMessage">;
}

/**
 * What happened to one DM. `unavailable` means Paperclip could not be reached
 * (network error or 5xx): the message stays in Discord's DM history and the
 * replay (F-DM-3) picks it up. Every other failure is final for this delivery.
 */
export type DirectMessageOutcome = "ignored" | "unlinked" | "duplicate" | "answered" | "unavailable" | "failed";

export function isPaperclipUnavailable(error: unknown): boolean {
  return !(error instanceof DiscordIntegrationApiError) || error.status >= 500;
}

type Submission =
  | { outcome: Exclude<DirectMessageOutcome, "answered"> }
  | { outcome: "answered"; reply: string; holdReplyForCaption: boolean; captionUsed: boolean };

function isForward(message: Message): boolean {
  return message.reference?.type === MessageReferenceType.Forward;
}

function isFilesOnly(message: Message): boolean {
  return message.attachments.size > 0 && !isForward(message) && message.content.trim().length === 0;
}

function isTextOnly(message: Message): boolean {
  return message.attachments.size === 0 && !isForward(message) && message.content.trim().length > 0;
}

/**
 * A message that is only a number picks the Issue for an earlier photo (F-CAP-5)
 * and is never a caption. Same shape as `WP0_CARD_REFERENCE_PATTERN` in
 * `packages/shared/src/wp0-phrases.ts`, which this package cannot import.
 */
function isBareNumber(message: Message): boolean {
  return /^#?(?:[a-z][a-z0-9]{0,9}-)?\d{1,7}[.!?,;:]*$/iu.test(message.content.trim());
}

/**
 * Hands one DM to Paperclip without posting the answer. Guild messages are
 * never read or forwarded, even though the MessageContent intent would deliver
 * them: the bridge only acts on DMs. The server owns every decision (who is
 * linked, which attachments pass, what to say, whether this message id was
 * already answered); the bridge forwards metadata and posts the reply.
 */
export async function submitDirectMessage(
  ctx: DirectMessageContext,
  message: Message,
  opts: { replay?: boolean; caption?: Message },
): Promise<Submission> {
  if (message.author.bot || message.guildId !== null) return { outcome: "ignored" };

  // F-004-1: a Discord forward arrives with empty content; the job order is in
  // the snapshot, and the reference names the original message.
  const snapshot = isForward(message) ? message.messageSnapshots?.first() : undefined;

  let result: DiscordDirectMessageResult;
  try {
    result = await ctx.paperclip.sendDirectMessage({
      discordUserId: message.author.id,
      messageId: message.id,
      channelId: message.channelId,
      content: message.content,
      attachments: attachmentMetadata(message.attachments.values()),
      ...(snapshot ? {
        forwarded: {
          messageId: message.reference?.messageId ?? null,
          channelId: message.reference?.channelId ?? null,
          content: snapshot.content ?? "",
          attachments: attachmentMetadata(snapshot.attachments?.values() ?? []),
        },
      } : {}),
      messageCreatedAt: new Date(message.createdTimestamp).toISOString(),
      ...(opts.replay ? { replay: true } : {}),
      ...(opts.caption ? {
        caption: {
          messageId: opts.caption.id,
          content: opts.caption.content,
          messageCreatedAt: new Date(opts.caption.createdTimestamp).toISOString(),
        },
      } : {}),
    });
  } catch (error) {
    logFailure(message, error);
    return { outcome: isPaperclipUnavailable(error) ? "unavailable" : "failed" };
  }
  // Unlinked senders get no reply at all, so a stranger cannot probe the bot.
  if (!result.linked) return { outcome: "unlinked" };
  if (result.duplicate) return { outcome: "duplicate" };
  return { outcome: "answered", reply: result.reply, holdReplyForCaption: result.holdReplyForCaption === true, captionUsed: result.captionUsed !== false };
}

export async function postReply(message: Message, reply: string): Promise<DirectMessageOutcome> {
  try {
    // The reply echoes engineer text (filenames, unknown phrases); never let it ping anyone.
    await message.reply({ content: reply, allowedMentions: { parse: [], repliedUser: false } });
    return "answered";
  } catch (error) {
    // Discord refused the reply. The server already settled the message, so a
    // replay would only be dropped as a duplicate: this is final.
    logFailure(message, error);
    return "failed";
  }
}

/** F-DM-2 DM surface: forward one DM and post the server's answer straight away. */
export async function handleDirectMessage(
  ctx: DirectMessageContext,
  message: Message,
  opts: { replay?: boolean; caption?: Message } = {},
): Promise<DirectMessageOutcome> {
  const submission = await submitDirectMessage(ctx, message, opts);
  return submission.outcome === "answered" ? postReply(message, submission.reply) : submission.outcome;
}

/** How long a photo waits for its caption, or a caption for its photo (F-CAP-1). */
export const DM_PAIRING_WINDOW_MS = 20_000;

/**
 * The captions of replayed history, by photo message id. The pairing window is
 * long over when a photo is replayed, but the timestamps still tell which text
 * belongs to it: the one sent right after it, else the one right before. Each
 * text is the caption of one photo at most, and never one that `isTaken` (the
 * live flow may be about to use it for another photo). A bare number is skipped,
 * so it cannot take the place of the real caption before the photo.
 */
export function pairReplayedCaptions(
  messages: readonly Message[],
  windowMs = DM_PAIRING_WINDOW_MS,
  isTaken: (messageId: string) => boolean = () => false,
): Map<string, Message> {
  const captions = new Map<string, Message>();
  const used = new Set<string>();
  messages.forEach((message, index) => {
    if (!isFilesOnly(message)) return;
    const caption = [messages[index + 1], messages[index - 1]].find((candidate) => candidate
      && isTextOnly(candidate)
      && !isBareNumber(candidate)
      && !used.has(candidate.id)
      && !isTaken(candidate.id)
      && Math.abs(candidate.createdTimestamp - message.createdTimestamp) <= windowMs);
    if (!caption) return;
    used.add(caption.id);
    captions.set(message.id, caption);
  });
  return captions;
}

type Settle = (outcome: DirectMessageOutcome) => void;

interface HeldMedia {
  kind: "media";
  message: Message;
  timer: ReturnType<typeof setTimeout>;
  settle: Settle;
}

interface HeldReply {
  kind: "reply";
  /** The text message that might be a caption. */
  message: Message;
  reply: string;
  timer: ReturnType<typeof setTimeout>;
  settle: Settle;
}

type Held = HeldMedia | HeldReply;

/**
 * F-CAP-1 message pairing for live DMs. In the field a photo and its caption
 * are two messages seconds apart, in either order; they must reach the server
 * as ONE capture so the caption is filed with the photo.
 *
 * - A message that is only files is held for the window. Text from the same
 *   sender inside the window travels with it as the caption; otherwise the
 *   files are sent alone when the window closes. The server decides whether the
 *   text is a caption: a job order, another verb or a bare number comes back as not used
 *   (`captionUsed: false`) and is then sent as a message of its own.
 * - Text is sent straight away. When the server says it may be a caption
 *   (`holdReplyForCaption`), its reply is held for the window and dropped if
 *   files arrive, which then carry the text as caption.
 *
 * One sender's messages are handled strictly one after another, so a photo that
 * arrives while the server is still answering waits its turn and sees what the
 * answer was. Senders never wait for each other.
 *
 * Held state is memory only. A bridge that stops while holding a photo loses
 * nothing: the photo is still in the DM history and the F-DM-3 replay sends it.
 */
export class DmPairing {
  private readonly held = new Map<string, Held>();
  private readonly queues = new Map<string, Promise<void>>();
  private readonly live = new Set<string>();
  private stopped = false;

  constructor(private readonly ctx: DirectMessageContext, private readonly windowMs = DM_PAIRING_WINDOW_MS) {}

  /** True from the moment a live DM arrives until it has its outcome. The replay leaves such a message alone. */
  isLive(messageId: string): boolean {
    return this.live.has(messageId);
  }

  handle(message: Message): Promise<DirectMessageOutcome> {
    if (message.author.bot || message.guildId !== null) return Promise.resolve("ignored");
    this.live.add(message.id);
    return new Promise<DirectMessageOutcome>((resolve) => {
      const settle: Settle = (outcome) => {
        this.live.delete(message.id);
        resolve(outcome);
      };
      this.enqueue(message.author.id, () => this.step(message, settle));
    });
  }

  /** Stops every timer. Held photos stay in Discord's DM history for the replay. */
  stop() {
    this.stopped = true;
    for (const held of [...this.held.values()]) {
      this.release(held);
      held.settle("ignored");
    }
  }

  private enqueue(author: string, task: () => Promise<void>) {
    const next = (this.queues.get(author) ?? Promise.resolve()).then(task).finally(() => {
      if (this.queues.get(author) === next) this.queues.delete(author);
    });
    this.queues.set(author, next);
  }

  /** Handles one message. Returns as soon as the sender's next message may be looked at, which for a held one is at once. */
  private async step(message: Message, settle: Settle): Promise<void> {
    if (this.stopped) return settle("ignored");
    const held = this.held.get(message.author.id);

    if (held?.kind === "media" && isTextOnly(message)) {
      // Photo first, text next.
      this.release(held);
      const submission = await submitDirectMessage(this.ctx, held.message, { caption: message });
      const outcome = submission.outcome === "answered" ? await postReply(held.message, submission.reply) : submission.outcome;
      held.settle(outcome);
      // A photo the server already knew did not take this text along either.
      const textTaken = submission.outcome === "answered" ? submission.captionUsed : submission.outcome !== "duplicate";
      if (textTaken) return settle(outcome);
    } else if (held?.kind === "reply" && isFilesOnly(message)) {
      // Text first, photo next: the held reply is never sent.
      this.release(held);
      held.settle("answered");
      return settle(await handleDirectMessage(this.ctx, message, { caption: held.message }));
    } else if (held) {
      // Anything else ends the wait for whatever was held.
      await this.flush(held);
    }

    if (isFilesOnly(message)) {
      this.hold(message.author.id, (timer) => ({ kind: "media", message, timer, settle }));
      return;
    }
    const submission = await submitDirectMessage(this.ctx, message, {});
    if (submission.outcome !== "answered") return settle(submission.outcome);
    if (!submission.holdReplyForCaption) return settle(await postReply(message, submission.reply));
    this.hold(message.author.id, (timer) => ({ kind: "reply", message, reply: submission.reply, timer, settle }));
  }

  private hold(author: string, build: (timer: ReturnType<typeof setTimeout>) => Held) {
    const held = build(setTimeout(() => this.enqueue(author, () => this.flush(held)), this.windowMs));
    this.held.set(author, held);
    // The bridge stopped while the server was answering.
    if (this.stopped) this.stop();
  }

  /** False when `held` was already dealt with. */
  private release(held: Held): boolean {
    const author = held.message.author.id;
    if (this.held.get(author) !== held) return false;
    clearTimeout(held.timer);
    this.held.delete(author);
    return true;
  }

  /** The window closed (or something else arrived): act on the held item by itself. */
  private async flush(held: Held) {
    if (!this.release(held)) return;
    held.settle(held.kind === "media"
      ? await handleDirectMessage(this.ctx, held.message)
      : await postReply(held.message, held.reply));
  }
}

function attachmentMetadata(attachments: Iterable<Attachment>) {
  return [...attachments].map((attachment) => ({
    id: attachment.id,
    filename: attachment.name,
    contentType: attachment.contentType ?? null,
    size: attachment.size,
    // F-CAP-1: the server fetches the bytes itself, after its own type and size gate.
    ...(attachment.url ? { url: attachment.url } : {}),
    // F-004-3: the original name, which Discord keeps here when it had to change `name`.
    ...(attachment.title ? { title: attachment.title } : {}),
  }));
}

function logFailure(message: Message, error: unknown) {
  // Never log message content, filenames, or response bodies.
  console.error("discord_dm_failed", {
    messageId: message.id,
    code: error instanceof DiscordIntegrationApiError ? error.code : "unexpected_error",
  });
}
