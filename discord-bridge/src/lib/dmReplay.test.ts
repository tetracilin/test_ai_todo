import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DM_DOWNTIME_NOTICE_AFTER_MS, DM_RETRY_INTERVAL_MS, DmRecovery } from "./dmReplay.js";

const T0 = Date.parse("2026-11-08T03:00:00.000Z"); // 10:00 in Vietnam
const statusMessages = { downtime: "DOWN since {{since}}", recovered: "BACK {{count}}" };

function fakeMessage(id: string, authorId: string, createdTimestamp: number, bot = false) {
  return {
    id,
    channelId: `dm-${authorId}`,
    guildId: null,
    createdTimestamp,
    content: `message ${id}`,
    author: { id: authorId, bot },
    attachments: new Map(),
    reply: vi.fn().mockResolvedValue(undefined),
  } as any;
}

/**
 * A Paperclip server with the F-DM-3 ledger (each message id answered once)
 * and a Discord whose DM history keeps every message, as the real one does.
 */
function fakeWorld(users = ["u1"]) {
  let clock = T0;
  const world = {
    down: false,
    answered: new Set<string>(),
    history: new Map<string, any[]>(users.map((user) => [user, []])),
    sent: [] as Array<{ to: string; content: string }>,
    now: () => clock,
    advance: (ms: number) => { clock += ms; },
  };
  const unavailable = () => new TypeError("fetch failed");
  const paperclip = {
    sendDirectMessage: vi.fn(async (request: { messageId: string }) => {
      if (world.down) throw unavailable();
      if (world.answered.has(request.messageId)) return { linked: true as const, companyId: "c1", duplicate: true as const };
      world.answered.add(request.messageId);
      return { linked: true as const, companyId: "c1", duplicate: false as const, reply: `answer ${request.messageId}`, attachments: [] };
    }),
    getDmReplayPlan: vi.fn(async () => {
      if (world.down) throw unavailable();
      return { cursors: users.map((discordUserId) => ({ discordUserId, afterMessageId: "0" })), statusMessages };
    }),
    reportDmDowntime: vi.fn(async () => undefined),
  };
  const client = {
    users: {
      createDM: vi.fn(async (userId: string) => ({
        messages: {
          fetch: vi.fn(async ({ after, limit }: { after: string; limit: number }) => {
            const newer = (world.history.get(userId) ?? [])
              .filter((message) => BigInt(message.id) > BigInt(after))
              .sort((left, right) => (BigInt(left.id) < BigInt(right.id) ? -1 : 1))
              .slice(0, limit)
              .reverse();
            return new Map(newer.map((message) => [message.id, message]));
          }),
        },
        send: vi.fn(async ({ content }: { content: string }) => {
          world.sent.push({ to: userId, content });
        }),
      })),
    },
  };
  const recovery = new DmRecovery({ client, paperclip, now: world.now });
  const dm = (id: string, authorId = "u1", createdTimestamp = world.now()) => {
    const message = fakeMessage(id, authorId, createdTimestamp);
    world.history.get(authorId)!.push(message);
    return message;
  };
  return { world, paperclip, client, recovery, dm };
}

describe("DmRecovery (F-DM-3)", () => {
  let errorLog: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.useFakeTimers();
    errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    errorLog.mockRestore();
  });

  it("keeps a DM sent while Paperclip is down and answers it exactly once after recovery", async () => {
    const { world, recovery, dm, paperclip } = fakeWorld();
    world.down = true;
    const message = dm("101");

    expect(await recovery.handleLive(message)).toBe("unavailable");
    expect(message.reply).not.toHaveBeenCalled();

    world.down = false;
    world.advance(DM_RETRY_INTERVAL_MS);
    await recovery.sweep("paperclip_unreachable");
    await recovery.sweep("bridge_restarted");

    expect(message.reply).toHaveBeenCalledTimes(1);
    expect(message.reply).toHaveBeenCalledWith(expect.objectContaining({ content: "answer 101" }));
    expect(world.sent).toEqual([{ to: "u1", content: "BACK 1" }]);
    expect(paperclip.reportDmDowntime).toHaveBeenCalledTimes(1);
    expect(paperclip.reportDmDowntime).toHaveBeenCalledWith({
      startedAt: new Date(T0).toISOString(),
      endedAt: new Date(T0 + DM_RETRY_INTERVAL_MS).toISOString(),
      cause: "paperclip_unreachable",
      affectedUsers: 1,
      replayedMessages: 1,
    });
    recovery.stop();
  });

  it("retries on its own every five minutes while Paperclip is unreachable", async () => {
    const { world, recovery, dm, paperclip } = fakeWorld();
    world.down = true;
    const message = dm("101");
    await recovery.handleLive(message);

    await vi.advanceTimersByTimeAsync(DM_RETRY_INTERVAL_MS);
    expect(paperclip.getDmReplayPlan).toHaveBeenCalledTimes(1);
    expect(message.reply).not.toHaveBeenCalled();

    world.down = false;
    await vi.advanceTimersByTimeAsync(DM_RETRY_INTERVAL_MS);
    expect(message.reply).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(DM_RETRY_INTERVAL_MS * 3);
    expect(paperclip.getDmReplayPlan).toHaveBeenCalledTimes(2);
    recovery.stop();
  });

  it("sends one downtime notice per affected engineer once the outage passes 15 minutes", async () => {
    const { world, recovery, dm } = fakeWorld(["u1", "u2"]);
    await recovery.sweep("bridge_restarted"); // caches the phrase-table status messages
    world.down = true;

    await recovery.handleLive(dm("101", "u1"));
    expect(world.sent).toEqual([]);

    world.advance(DM_DOWNTIME_NOTICE_AFTER_MS + 60_000);
    await recovery.handleLive(dm("102", "u1"));
    await recovery.handleLive(dm("103", "u1"));
    await recovery.handleLive(dm("104", "u2"));

    expect(world.sent).toEqual([
      { to: "u1", content: "DOWN since 10:00" },
      { to: "u2", content: "DOWN since 10:00" },
    ]);
    recovery.stop();
  });

  it("replays in the order the engineer sent, and skips the bot's own messages", async () => {
    const { world, recovery, dm } = fakeWorld();
    const first = dm("101");
    const second = dm("102");
    world.history.get("u1")!.push(fakeMessage("103", "bot-1", T0, true));
    const order: string[] = [];
    first.reply.mockImplementation(async () => { order.push("101"); });
    second.reply.mockImplementation(async () => { order.push("102"); });

    await recovery.sweep("bridge_restarted");

    expect(order).toEqual(["101", "102"]);
    expect(world.sent).toEqual([{ to: "u1", content: "BACK 2" }]);
  });

  it("dates restart downtime from the oldest message it had to replay", async () => {
    const { world, recovery, dm, paperclip } = fakeWorld();
    dm("101", "u1", T0 - 20 * 60_000);

    await recovery.sweep("bridge_restarted");

    expect(paperclip.reportDmDowntime).toHaveBeenCalledWith(expect.objectContaining({
      startedAt: new Date(T0 - 20 * 60_000).toISOString(),
      endedAt: new Date(world.now()).toISOString(),
      cause: "bridge_restarted",
      replayedMessages: 1,
    }));
  });

  it("reports nothing and messages nobody when a restart missed nothing", async () => {
    const { world, recovery, dm, paperclip } = fakeWorld();
    world.answered.add(dm("101").id);

    await recovery.sweep("bridge_restarted");

    expect(world.sent).toEqual([]);
    expect(paperclip.reportDmDowntime).not.toHaveBeenCalled();
  });

  it("does not sweep after a resumed gateway session, which replays events itself", async () => {
    const { recovery, paperclip } = fakeWorld();

    recovery.gatewayDisconnected();
    recovery.gatewayResumed();
    await vi.advanceTimersByTimeAsync(DM_RETRY_INTERVAL_MS * 2);

    expect(paperclip.getDmReplayPlan).not.toHaveBeenCalled();
  });

  const attachment = { id: "a-1", name: "IMG_2041.jpg", contentType: "image/jpeg", size: 512, url: "https://cdn.discordapp.com/attachments/1/2/IMG_2041.jpg" };
  const asPhoto = (message: any) => Object.assign(message, { content: "", attachments: new Map([[attachment.id, attachment]]) });

  it("leaves a photo alone that the live flow is holding for its caption", async () => {
    const { recovery, dm, paperclip } = fakeWorld();
    const image = asPhoto(dm("101"));
    const held = recovery.handleLive(image);

    await recovery.sweep("gateway_disconnected");
    expect(paperclip.sendDirectMessage).not.toHaveBeenCalled();

    const caption = dm("102");
    await recovery.handleLive(caption);
    expect(await held).toBe("answered");
    expect(paperclip.sendDirectMessage.mock.calls[0]![0]).toMatchObject({ messageId: "101", caption: { messageId: "102" } });
    recovery.stop();
  });

  it("gives a replayed photo its caption back", async () => {
    const { world, recovery, dm, paperclip } = fakeWorld();
    asPhoto(dm("101", "u1", T0));
    dm("102", "u1", T0 + 5_000);
    world.advance(10 * 60_000);

    await recovery.sweep("bridge_restarted");

    expect(paperclip.sendDirectMessage.mock.calls[0]![0]).toMatchObject({ messageId: "101", replay: true, caption: { messageId: "102" } });
  });

  it("replays a number after the photo before it as a message of its own, and keeps the photo's real caption", async () => {
    const { world, recovery, dm, paperclip } = fakeWorld();
    dm("101", "u1", T0);
    asPhoto(dm("102", "u1", T0 + 3_000));
    const number = dm("103", "u1", T0 + 8_000);
    number.content = "2";
    world.advance(10 * 60_000);

    await recovery.sweep("bridge_restarted");

    const sent = (paperclip.sendDirectMessage.mock.calls as any[]).map(([request]) => request);
    expect(sent.map((request) => request.messageId)).toEqual(["101", "102", "103"]);
    expect(sent[1].caption).toMatchObject({ messageId: "101" });
    // The time it was typed, so the server can tell which photo the engineer had an answer to.
    expect(sent[2]).toMatchObject({ content: "2", replay: true, messageCreatedAt: new Date(T0 + 8_000).toISOString() });
    expect(number.reply).toHaveBeenCalledTimes(1);
  });

  const mayBeCaption = { linked: true as const, companyId: "c1", duplicate: false as const, reply: "not understood", attachments: [], holdReplyForCaption: true };

  it("gives a replayed photo the caption sent before it, and never answers that text", async () => {
    const { world, recovery, dm, paperclip } = fakeWorld();
    const text = dm("101", "u1", T0);
    const image = asPhoto(dm("102", "u1", T0 + 5_000));
    world.advance(10 * 60_000);
    paperclip.sendDirectMessage.mockResolvedValueOnce(mayBeCaption);

    await recovery.sweep("bridge_restarted");

    expect((paperclip.sendDirectMessage.mock.calls as any[])[1]![0]).toMatchObject({ messageId: "102", caption: { messageId: "101" } });
    expect(text.reply).not.toHaveBeenCalled();
    expect(image.reply).toHaveBeenCalledTimes(1);
    expect(world.sent).toEqual([{ to: "u1", content: "BACK 2" }]);
  });

  it("replays a job order before the photo that follows it, and answers both", async () => {
    const { world, recovery, dm, paperclip } = fakeWorld();
    const order = dm("101", "u1", T0);
    const image = asPhoto(dm("102", "u1", T0 + 5_000));
    world.advance(10 * 60_000);

    await recovery.sweep("bridge_restarted");

    expect((paperclip.sendDirectMessage.mock.calls as any[]).map(([request]) => request.messageId)).toEqual(["101", "102"]);
    expect(order.reply).toHaveBeenCalledWith(expect.objectContaining({ content: "answer 101" }));
    expect(image.reply).toHaveBeenCalledWith(expect.objectContaining({ content: "answer 102" }));
  });

  it("answers a text whose photo was already handled, and one with no photo after it", async () => {
    const { world, recovery, dm, paperclip } = fakeWorld();
    const before = dm("101", "u1", T0);
    world.answered.add(asPhoto(dm("102", "u1", T0 + 5_000)).id);
    const alone = dm("103", "u1", T0 + 60_000);
    world.advance(10 * 60_000);
    paperclip.sendDirectMessage.mockImplementation(async (request: { messageId: string }) =>
      (world.answered.has(request.messageId) ? { linked: true, companyId: "c1", duplicate: true } : mayBeCaption) as never);

    await recovery.sweep("bridge_restarted");

    expect(before.reply).toHaveBeenCalledTimes(1);
    expect(alone.reply).toHaveBeenCalledTimes(1);
  });

  it("pairs a photo and a caption that sit on two history pages", async () => {
    const { world, recovery, dm, paperclip } = fakeWorld();
    for (let id = 101; id < 200; id += 1) dm(String(id), "u1", T0 - 60 * 60_000);
    asPhoto(dm("200", "u1", T0));
    dm("201", "u1", T0 + 5_000);
    world.advance(10 * 60_000);

    await recovery.sweep("bridge_restarted");

    const request = (paperclip.sendDirectMessage.mock.calls as any[]).map(([sent]) => sent).find((sent) => sent.messageId === "200");
    expect(request).toMatchObject({ caption: { messageId: "201" } });
  });

  it("leaves a photo for a retry when the page after it could not be read", async () => {
    const { recovery, dm, paperclip, client } = fakeWorld();
    const history = Array.from({ length: 100 }, (_, index) => dm(String(101 + index)));
    asPhoto(history[99]);
    const fetch = vi.fn()
      .mockResolvedValueOnce(new Map(history.map((message) => [message.id, message])))
      .mockRejectedValueOnce(new Error("discord is down"));
    client.users.createDM.mockResolvedValueOnce({ messages: { fetch }, send: vi.fn() });

    await recovery.sweep("bridge_restarted");

    const ids = (paperclip.sendDirectMessage.mock.calls as any[]).map(([request]) => request.messageId);
    expect(ids).toHaveLength(99);
    expect(ids).not.toContain("200");

    await vi.advanceTimersByTimeAsync(DM_RETRY_INTERVAL_MS);
    expect(history[99].reply).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(DM_RETRY_INTERVAL_MS * 3);
    expect(paperclip.getDmReplayPlan).toHaveBeenCalledTimes(2);
    recovery.stop();
  });

  it("does not take a text the live flow is holding as the caption of an older photo", async () => {
    const { recovery, dm, paperclip } = fakeWorld();
    asPhoto(dm("101"));
    const text = dm("102");
    let answerText!: () => void;
    paperclip.sendDirectMessage.mockImplementationOnce(() => new Promise((resolve) => {
      answerText = () => resolve({ linked: true, companyId: "c1", duplicate: false, reply: "answer 102", attachments: [] });
    }));
    const live = recovery.handleLive(text);
    await vi.waitFor(() => expect(paperclip.sendDirectMessage).toHaveBeenCalledTimes(1));

    await recovery.sweep("gateway_disconnected");
    answerText();
    await live;

    const photo = (paperclip.sendDirectMessage.mock.calls as any[])[1]![0];
    expect(photo.messageId).toBe("101");
    expect(photo.caption).toBeUndefined();
    recovery.stop();
  });

  it("keeps retrying for a live message that failed while a sweep was succeeding", async () => {
    const { recovery, dm, paperclip } = fakeWorld();
    let finishPlan!: () => void;
    const plan = { cursors: [], statusMessages };
    paperclip.getDmReplayPlan.mockImplementationOnce(() => new Promise((resolve) => { finishPlan = () => resolve(plan); }));
    const sweep = recovery.sweep("gateway_disconnected");
    paperclip.sendDirectMessage.mockRejectedValueOnce(new TypeError("fetch failed"));
    const message = dm("101");
    expect(await recovery.handleLive(message)).toBe("unavailable");
    finishPlan();
    await sweep;
    expect(message.reply).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(DM_RETRY_INTERVAL_MS);
    expect(message.reply).toHaveBeenCalledTimes(1);
    recovery.stop();
  });

  it("queues one more sweep when asked during a sweep, never two at once", async () => {
    const { recovery, paperclip } = fakeWorld();

    const first = recovery.sweep("bridge_restarted");
    void recovery.sweep("gateway_disconnected");
    void recovery.sweep("gateway_disconnected");
    await first;
    await vi.runAllTimersAsync();

    expect(paperclip.getDmReplayPlan).toHaveBeenCalledTimes(2);
  });
});
