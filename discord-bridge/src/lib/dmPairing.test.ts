import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DM_PAIRING_WINDOW_MS, DmPairing, handleDirectMessage, pairReplayedCaptions } from "./dmHandler.js";

const T0 = Date.parse("2026-11-08T03:00:00.000Z");
let nextId = 1;

function fakeMessage(overrides: Record<string, unknown> = {}) {
  const id = `message-${nextId++}`;
  return {
    id,
    channelId: "dm-channel-1",
    guildId: null,
    createdTimestamp: T0,
    content: "",
    author: { id: "discord-user-1", bot: false },
    attachments: new Map(),
    reply: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  } as any;
}

function photo(overrides: Record<string, unknown> = {}) {
  const attachment = { id: "a-1", name: "IMG_2041.jpg", contentType: "image/jpeg", size: 512, url: "https://cdn.discordapp.com/attachments/1/2/IMG_2041.jpg" };
  return fakeMessage({ attachments: new Map([[attachment.id, attachment]]), ...overrides });
}

const answered = (reply: string, extra: Record<string, unknown> = {}) => ({ linked: true, companyId: "company-1", duplicate: false, reply, attachments: [], ...extra });

describe("handleDirectMessage (F-CAP-1 additions)", () => {
  it("sends each attachment's CDN URL, and the paired caption with its own message id", async () => {
    const sendDirectMessage = vi.fn().mockResolvedValue(answered("Đã ghi vào thẻ T3-142"));
    const caption = fakeMessage({ content: "tủ điện tầng 3", createdTimestamp: T0 + 5_000 });

    await handleDirectMessage({ paperclip: { sendDirectMessage } }, photo(), { caption });

    expect(sendDirectMessage.mock.calls[0]![0]).toMatchObject({
      attachments: [{ id: "a-1", filename: "IMG_2041.jpg", contentType: "image/jpeg", size: 512, url: "https://cdn.discordapp.com/attachments/1/2/IMG_2041.jpg" }],
      caption: { messageId: caption.id, content: "tủ điện tầng 3", messageCreatedAt: "2026-11-08T03:00:05.000Z" },
    });
  });

  it("sends the original file name next to the one Discord cleaned up, for a forward too", async () => {
    const sendDirectMessage = vi.fn().mockResolvedValue(answered("ok"));
    const file = { id: "a-1", name: "d_an.pdf", title: "dự án.pdf", contentType: "application/pdf", size: 512 };
    const attachments = new Map([[file.id, file]]);
    const forward = fakeMessage({ reference: { type: 1, messageId: "m", channelId: "c" }, messageSnapshots: { first: () => ({ content: "việc", attachments }) } });

    await handleDirectMessage({ paperclip: { sendDirectMessage } }, photo({ attachments }));
    await handleDirectMessage({ paperclip: { sendDirectMessage } }, forward);

    expect(sendDirectMessage.mock.calls[0]![0].attachments[0]).toMatchObject({ filename: "d_an.pdf", title: "dự án.pdf" });
    expect(sendDirectMessage.mock.calls[1]![0].forwarded.attachments[0]).toMatchObject({ filename: "d_an.pdf", title: "dự án.pdf" });
  });
});

describe("pairReplayedCaptions", () => {
  const text = (at: number) => fakeMessage({ content: "tủ điện tầng 3", createdTimestamp: T0 + at });
  const image = (at: number) => photo({ createdTimestamp: T0 + at });
  const pairs = (messages: any[]) => [...pairReplayedCaptions(messages)].map(([photoId, caption]) => [photoId, caption.id]);

  it("pairs by the original times: the text right after the photo, else the one right before", () => {
    const [first, after, before, second] = [image(0), text(5_000), text(60_000), image(65_000)];
    expect(pairs([first, after, before, second])).toEqual([[first.id, after.id], [second.id, before.id]]);
  });

  it("gives one text to one photo, and never reaches outside the window", () => {
    const [first, between, second] = [image(0), text(5_000), image(8_000)];
    expect(pairs([first, between, second])).toEqual([[first.id, between.id]]);
    expect(pairs([image(0), text(DM_PAIRING_WINDOW_MS + 1)])).toEqual([]);
  });

  it.each(["2", "#142", "T3-142", " 142. "])("never pairs the number %j, and still finds the real caption before the photo", (content) => {
    const number = (at: number) => fakeMessage({ content, createdTimestamp: T0 + at });
    const [before, image1, pick] = [text(0), image(3_000), number(8_000)];
    expect(pairs([before, image1, pick])).toEqual([[image1.id, before.id]]);
    expect(pairs([number(0), image(3_000)])).toEqual([]);
  });
});

describe("DmPairing", () => {
  let errorLog: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    vi.useFakeTimers();
    errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    vi.useRealTimers();
    errorLog.mockRestore();
  });

  function pairing(sendDirectMessage: ReturnType<typeof vi.fn>) {
    return new DmPairing({ paperclip: { sendDirectMessage } });
  }

  it("pairs a photo with the caption that follows it inside the window: one capture, one request", async () => {
    const sendDirectMessage = vi.fn().mockResolvedValue(answered("Đã ghi vào thẻ T3-142"));
    const pair = pairing(sendDirectMessage);
    const image = photo();
    const caption = fakeMessage({ content: "tủ điện tầng 3", createdTimestamp: T0 + 5_000 });

    const held = pair.handle(image);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(sendDirectMessage).not.toHaveBeenCalled();
    const outcome = await pair.handle(caption);

    expect(outcome).toBe("answered");
    expect(await held).toBe("answered");
    expect(sendDirectMessage).toHaveBeenCalledTimes(1);
    expect(sendDirectMessage.mock.calls[0]![0]).toMatchObject({ messageId: image.id, caption: { messageId: caption.id, content: "tủ điện tầng 3" } });
    // The confirmation is one reply, on the photo; the caption gets none of its own.
    expect(image.reply).toHaveBeenCalledTimes(1);
    expect(caption.reply).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(DM_PAIRING_WINDOW_MS * 2);
    expect(sendDirectMessage).toHaveBeenCalledTimes(1);
  });

  it("sends the photo alone when the caption arrives just outside the window", async () => {
    const sendDirectMessage = vi.fn()
      .mockResolvedValueOnce(answered("Đã ghi vào thẻ T3-142"))
      .mockResolvedValueOnce(answered("Mình chưa hiểu", { holdReplyForCaption: true }));
    const pair = pairing(sendDirectMessage);
    const image = photo();
    const late = fakeMessage({ content: "tủ điện tầng 3" });

    const held = pair.handle(image);
    await vi.advanceTimersByTimeAsync(DM_PAIRING_WINDOW_MS + 1);
    expect(await held).toBe("answered");
    expect(sendDirectMessage).toHaveBeenCalledTimes(1);
    expect(sendDirectMessage.mock.calls[0]![0].caption).toBeUndefined();

    const lateOutcome = pair.handle(late);
    await vi.advanceTimersByTimeAsync(DM_PAIRING_WINDOW_MS + 1);
    expect(await lateOutcome).toBe("answered");
    expect(sendDirectMessage).toHaveBeenCalledTimes(2);
    expect(sendDirectMessage.mock.calls[1]![0]).toMatchObject({ messageId: late.id, attachments: [] });
  });

  it("pairs caption-first: the held 'not understood' reply is dropped and the photo carries the text", async () => {
    const sendDirectMessage = vi.fn()
      .mockResolvedValueOnce(answered("Mình chưa hiểu", { holdReplyForCaption: true }))
      .mockResolvedValueOnce(answered("Đã ghi vào thẻ T3-142"));
    const pair = pairing(sendDirectMessage);
    const caption = fakeMessage({ content: "tủ điện tầng 3" });
    const image = photo({ createdTimestamp: T0 + 3_000 });

    const first = pair.handle(caption);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(caption.reply).not.toHaveBeenCalled();
    const outcome = await pair.handle(image);

    expect(outcome).toBe("answered");
    expect(await first).toBe("answered");
    expect(sendDirectMessage.mock.calls[1]![0]).toMatchObject({ messageId: image.id, caption: { messageId: caption.id, content: "tủ điện tầng 3" } });
    expect(image.reply).toHaveBeenCalledWith(expect.objectContaining({ content: "Đã ghi vào thẻ T3-142" }));
    await vi.advanceTimersByTimeAsync(DM_PAIRING_WINDOW_MS * 2);
    expect(caption.reply).not.toHaveBeenCalled();
  });

  it("posts the held 'not understood' reply when no photo follows", async () => {
    const sendDirectMessage = vi.fn().mockResolvedValue(answered("Mình chưa hiểu", { holdReplyForCaption: true }));
    const pair = pairing(sendDirectMessage);
    const text = fakeMessage({ content: "xyz abc" });

    const outcome = pair.handle(text);
    await vi.advanceTimersByTimeAsync(DM_PAIRING_WINDOW_MS - 1);
    expect(text.reply).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2);

    expect(await outcome).toBe("answered");
    expect(text.reply).toHaveBeenCalledWith(expect.objectContaining({ content: "Mình chưa hiểu" }));
  });

  it("answers a verb straight away, with nothing held", async () => {
    const sendDirectMessage = vi.fn().mockResolvedValue(answered("Mình nhận các từ khoá sau"));
    const text = fakeMessage({ content: "trợ giúp" });

    expect(await pairing(sendDirectMessage).handle(text)).toBe("answered");
    expect(text.reply).toHaveBeenCalledTimes(1);
  });

  it("sends a photo that already carries text straight away", async () => {
    const sendDirectMessage = vi.fn().mockResolvedValue(answered("Đã ghi vào thẻ T3-142"));
    const image = photo({ content: "tủ điện tầng 3" });

    expect(await pairing(sendDirectMessage).handle(image)).toBe("answered");
    expect(sendDirectMessage.mock.calls[0]![0]).toMatchObject({ content: "tủ điện tầng 3" });
    expect(sendDirectMessage.mock.calls[0]![0].caption).toBeUndefined();
  });

  it("never pairs across senders", async () => {
    const sendDirectMessage = vi.fn().mockResolvedValue(answered("ok"));
    const pair = pairing(sendDirectMessage);
    const image = photo();
    const stranger = fakeMessage({ content: "tủ điện tầng 3", author: { id: "discord-user-2", bot: false } });

    const held = pair.handle(image);
    await pair.handle(stranger);
    expect(sendDirectMessage).toHaveBeenCalledTimes(1);
    expect(sendDirectMessage.mock.calls[0]![0]).toMatchObject({ discordUserId: "discord-user-2" });
    await vi.advanceTimersByTimeAsync(DM_PAIRING_WINDOW_MS + 1);
    await held;
    expect(sendDirectMessage.mock.calls[1]![0].caption).toBeUndefined();
  });

  it("sends the first photo alone when a second one arrives, and holds the second", async () => {
    const sendDirectMessage = vi.fn().mockResolvedValue(answered("Đã ghi vào thẻ T3-142"));
    const pair = pairing(sendDirectMessage);
    const first = photo();
    const second = photo();

    const firstOutcome = pair.handle(first);
    const secondOutcome = pair.handle(second);
    expect(await firstOutcome).toBe("answered");
    expect(sendDirectMessage).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(DM_PAIRING_WINDOW_MS + 1);
    expect(await secondOutcome).toBe("answered");
    expect(sendDirectMessage.mock.calls.map((call) => call[0].messageId)).toEqual([first.id, second.id]);
  });

  it("reports an unreachable Paperclip for a held photo, so the outage and replay path takes over", async () => {
    const sendDirectMessage = vi.fn().mockRejectedValue(new TypeError("fetch failed"));
    const pair = pairing(sendDirectMessage);

    const held = pair.handle(photo());
    await vi.advanceTimersByTimeAsync(DM_PAIRING_WINDOW_MS + 1);

    expect(await held).toBe("unavailable");
  });

  it("pairs a photo that arrives while the server is still answering the text before it", async () => {
    let answerText!: (value: unknown) => void;
    const sendDirectMessage = vi.fn()
      .mockImplementationOnce(() => new Promise((resolve) => { answerText = resolve; }))
      .mockResolvedValueOnce(answered("Đã lưu vào thẻ T3-142"));
    const pair = pairing(sendDirectMessage);
    const caption = fakeMessage({ content: "tủ điện tầng 3" });
    const image = photo();

    const first = pair.handle(caption);
    const second = pair.handle(image);
    await vi.advanceTimersByTimeAsync(3_000);
    expect(sendDirectMessage).toHaveBeenCalledTimes(1);
    answerText(answered("Mình chưa hiểu", { holdReplyForCaption: true }));

    expect(await Promise.all([first, second])).toEqual(["answered", "answered"]);
    expect(sendDirectMessage.mock.calls[1]![0]).toMatchObject({ messageId: image.id, caption: { messageId: caption.id } });
    expect(caption.reply).not.toHaveBeenCalled();
  });

  it("drops none of several photos sent while the server is still answering the first", async () => {
    const sendDirectMessage = vi.fn(() => new Promise((resolve) => { setTimeout(() => resolve(answered("Đã lưu")), 5_000); }));
    const pair = pairing(sendDirectMessage);
    const images = [photo(), photo(), photo(), photo()];

    const outcomes = images.map((image) => pair.handle(image));
    await vi.advanceTimersByTimeAsync(DM_PAIRING_WINDOW_MS + 60_000);

    expect(await Promise.all(outcomes)).toEqual(images.map(() => "answered"));
    expect((sendDirectMessage.mock.calls as any[]).map(([request]) => request.messageId)).toEqual(images.map((image) => image.id));
    for (const image of images) expect(image.reply).toHaveBeenCalledTimes(1);
  });

  it("sends a job order that follows a photo as a message of its own", async () => {
    const sendDirectMessage = vi.fn()
      .mockResolvedValueOnce(answered("Đã lưu vào thẻ T3-142", { captionUsed: false }))
      .mockResolvedValueOnce(answered("Mình đã tạo thẻ T3-143"));
    const pair = pairing(sendDirectMessage);
    const image = photo();
    const order = fakeMessage({ content: "việc mới: thay tủ điện" });

    const held = pair.handle(image);
    expect(await pair.handle(order)).toBe("answered");
    expect(await held).toBe("answered");

    expect(sendDirectMessage.mock.calls[1]![0]).toMatchObject({ messageId: order.id, content: "việc mới: thay tủ điện", attachments: [] });
    expect(image.reply).toHaveBeenCalledWith(expect.objectContaining({ content: "Đã lưu vào thẻ T3-142" }));
    expect(order.reply).toHaveBeenCalledWith(expect.objectContaining({ content: "Mình đã tạo thẻ T3-143" }));
  });

  it("sends a number that arrives while a photo waits after the photo, as a message of its own", async () => {
    const sendDirectMessage = vi.fn()
      .mockResolvedValueOnce(answered("Ảnh này thuộc thẻ nào?", { captionUsed: false }))
      .mockResolvedValueOnce(answered("Đã chuyển sang thẻ T3-142"));
    const pair = pairing(sendDirectMessage);
    const image = photo();
    const number = fakeMessage({ content: "142", createdTimestamp: T0 + 4_000 });

    const held = pair.handle(image);
    expect(await pair.handle(number)).toBe("answered");
    expect(await held).toBe("answered");

    expect(sendDirectMessage.mock.calls.map(([request]) => request.messageId)).toEqual([image.id, number.id]);
    // With the time it was typed, which is how the server knows that the photo had no answer yet.
    expect(sendDirectMessage.mock.calls[1]![0]).toMatchObject({ content: "142", attachments: [], messageCreatedAt: "2026-11-08T03:00:04.000Z" });
    expect(sendDirectMessage.mock.calls[1]![0].caption).toBeUndefined();
    expect(number.reply).toHaveBeenCalledWith(expect.objectContaining({ content: "Đã chuyển sang thẻ T3-142" }));
  });

  it("answers the text by itself when the replay already had the photo", async () => {
    const sendDirectMessage = vi.fn()
      .mockResolvedValueOnce({ linked: true, companyId: "company-1", duplicate: true })
      .mockResolvedValueOnce(answered("Mình chưa hiểu"));
    const pair = pairing(sendDirectMessage);
    const text = fakeMessage({ content: "tủ điện tầng 3" });

    const held = pair.handle(photo());
    expect(await pair.handle(text)).toBe("answered");

    expect(await held).toBe("duplicate");
    expect(text.reply).toHaveBeenCalledTimes(1);
  });

  it("knows which messages it still has in hand", async () => {
    const pair = pairing(vi.fn().mockResolvedValue(answered("ok")));
    const image = photo();

    const held = pair.handle(image);
    expect(pair.isLive(image.id)).toBe(true);
    await vi.advanceTimersByTimeAsync(DM_PAIRING_WINDOW_MS + 1);
    await held;

    expect(pair.isLive(image.id)).toBe(false);
  });

  it("ignores guild messages and bots without holding anything", async () => {
    const sendDirectMessage = vi.fn();
    const pair = pairing(sendDirectMessage);

    expect(await pair.handle(photo({ guildId: "guild-1" }))).toBe("ignored");
    expect(await pair.handle(photo({ author: { id: "bot-1", bot: true } }))).toBe("ignored");
    expect(sendDirectMessage).not.toHaveBeenCalled();
  });

  it("stops its timers on shutdown and sends nothing: the photo stays in DM history for the replay", async () => {
    const sendDirectMessage = vi.fn();
    const pair = pairing(sendDirectMessage);

    const held = pair.handle(photo());
    pair.stop();
    await vi.advanceTimersByTimeAsync(DM_PAIRING_WINDOW_MS * 2);

    expect(await held).toBe("ignored");
    expect(sendDirectMessage).not.toHaveBeenCalled();
  });
});
