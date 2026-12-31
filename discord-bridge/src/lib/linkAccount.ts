import { DiscordIntegrationApiError, DiscordIntegrationClient, type DiscordLinkCodeRequest } from "./discordIntegrationClient.js";

export interface LinkAccountContext {
  paperclip: DiscordIntegrationClient;
}

export type LinkAccountInput = DiscordLinkCodeRequest;

/**
 * Maps the server's link-code errors to replies that tell the user what to do next.
 * Returns null for any other error, so the caller can answer with the general message.
 * The link code itself never appears in a reply.
 */
export function linkAccountErrorMessage(error: unknown): string | null {
  if (!(error instanceof DiscordIntegrationApiError)) {
    return null;
  }

  switch (error.code) {
    case "invalid_link_code":
      return "That link code is not valid. Check the code in Paperclip Account Settings, or create a new code and run /paperclip link again.";
    case "link_code_used":
      return "That link code was already used. Create a new code in Paperclip Account Settings, then run /paperclip link again.";
    case "expired_link_code":
      return "That link code has expired. Create a new code in Paperclip Account Settings, then run /paperclip link again.";
    case "discord_account_already_linked":
      return "This Discord account is already linked to another Paperclip account. Disconnect it in Paperclip Account Settings, then create a new code and run /paperclip link again.";
    default:
      return null;
  }
}

export async function linkAccountFromDiscord(
  ctx: LinkAccountContext,
  input: LinkAccountInput,
): Promise<string> {
  try {
    await ctx.paperclip.consumeLinkCode({
      code: input.code.trim(),
      discordUserId: input.discordUserId,
      guildId: input.guildId,
    });
    return "Connected. Your Discord account is now linked to Paperclip.";
  } catch (error) {
    const reply = linkAccountErrorMessage(error);
    if (reply) return reply;
    throw error;
  }
}
