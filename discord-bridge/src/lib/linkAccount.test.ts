import { describe, expect, it, vi } from "vitest";
import { DiscordIntegrationApiError } from "./discordIntegrationClient.js";
import { linkAccountFromDiscord, linkAccountErrorMessage } from "./linkAccount.js";

const input = {
  code: "  SECRET-LINK-CODE  ",
  discordUserId: "discord-user-1",
  guildId: "guild-1",
};

describe("linkAccountFromDiscord", () => {
  it("consumes the code with the Discord context and replies that the account is connected", async () => {
    const paperclip = { consumeLinkCode: vi.fn().mockResolvedValue({ status: "linked" }) } as any;

    const reply = await linkAccountFromDiscord({ paperclip }, input);

    expect(paperclip.consumeLinkCode).toHaveBeenCalledWith({
      code: "SECRET-LINK-CODE",
      discordUserId: "discord-user-1",
      guildId: "guild-1",
    });
    expect(reply).toBe("Connected. Your Discord account is now linked to Paperclip.");
    expect(reply).not.toContain("SECRET-LINK-CODE");
  });

  it("passes a null guild id through for a DM interaction", async () => {
    const paperclip = { consumeLinkCode: vi.fn().mockResolvedValue({ status: "linked" }) } as any;

    await linkAccountFromDiscord({ paperclip }, { ...input, guildId: null });

    expect(paperclip.consumeLinkCode).toHaveBeenCalledWith(expect.objectContaining({ guildId: null }));
  });

  it.each([
    ["invalid_link_code", "not valid", "create a new code"],
    ["link_code_used", "already used", "Create a new code"],
    ["expired_link_code", "has expired", "Create a new code"],
    ["discord_account_already_linked", "already linked to another Paperclip account", "Disconnect it"],
  ])("maps %s to an actionable reply that omits the code", async (code: string, expected: string, nextStep: string) => {
    const errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
    const paperclip = { consumeLinkCode: vi.fn().mockRejectedValue(new DiscordIntegrationApiError(400, code)) } as any;

    const reply = await linkAccountFromDiscord({ paperclip }, input);

    expect(reply).toContain(expected);
    expect(reply).toContain(nextStep);
    expect(reply).not.toContain("SECRET-LINK-CODE");
    expect(JSON.stringify(errorLog.mock.calls)).not.toContain("SECRET-LINK-CODE");
    errorLog.mockRestore();
  });

  it("rethrows any other error so the router answers with the general message", async () => {
    const paperclip = { consumeLinkCode: vi.fn().mockRejectedValue(new DiscordIntegrationApiError(500, "request_failed")) } as any;

    await expect(linkAccountFromDiscord({ paperclip }, input)).rejects.toBeInstanceOf(DiscordIntegrationApiError);
    expect(linkAccountErrorMessage(new Error("SECRET-LINK-CODE"))).toBeNull();
  });
});
