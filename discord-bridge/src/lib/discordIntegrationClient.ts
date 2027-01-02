export interface DiscordTaskCreateRequest {
  discordInteractionId: string;
  discordUserId: string;
  guildId: string | null;
  channelId: string;
  parentChannelId: string | null;
  commandName: "paperclip task create";
  title: string;
  description?: string;
  priority?: "low" | "medium" | "high" | "urgent";
}

export interface DiscordTaskCreateResult {
  issue: {
    id: string;
    identifier: string;
    title: string;
    url: string;
  };
  duplicate: boolean;
}

export interface DiscordLinkCodeRequest {
  code: string;
  discordUserId: string;
  guildId: string | null;
}

export interface DiscordLinkCodeResult {
  status: "linked";
}

export interface DiscordDirectMessageRequest {
  discordUserId: string;
  messageId: string;
  channelId: string;
  content: string;
  /** Metadata plus the CDN URL; the server gates type and size before it fetches any byte (F-CAP-1). */
  attachments: Array<{ id: string; filename: string; contentType: string | null; size: number; url?: string; title?: string }>;
  /** A Discord forward's snapshot (F-004-1 job-order intake); ids are null when Discord omits the reference. */
  forwarded?: {
    messageId: string | null;
    channelId: string | null;
    content: string;
    attachments: Array<{ id: string; filename: string; contentType: string | null; size: number; title?: string }>;
  };
  /** Discord's creation time (ISO 8601); orders the replay ledger. */
  messageCreatedAt: string;
  /** True when the message is re-read from DM history rather than delivered live. */
  replay?: boolean;
  /** F-CAP-1: the text message paired with this media message; the two are one capture. */
  caption?: { messageId: string; content: string; messageCreatedAt: string };
}

export type DiscordDirectMessageResult =
  | { linked: false }
  /** The server already answered this message id; the bridge must not answer again. */
  | { linked: true; companyId: string; duplicate: true }
  | {
    linked: true;
    companyId: string;
    duplicate: false;
    reply: string;
    attachments: Array<{ id: string; accepted: boolean; reason?: string }>;
    /** F-CAP-1: this text may be the caption of a photo still on its way; hold the reply for the pairing window. */
    holdReplyForCaption?: boolean;
    /** F-CAP-1: `false` when the paired text was a message of its own (a job order, another verb); send it by itself. */
    captionUsed?: boolean;
  };

export interface DiscordDmReplayPlan {
  cursors: Array<{ discordUserId: string; afterMessageId: string }>;
  /** Rendered from the WP-0 phrase table; the bridge fills `{{since}}` / `{{count}}`. */
  statusMessages: { downtime: string; recovered: string };
}

export interface DiscordDmDowntime {
  startedAt: string;
  endedAt: string;
  cause: "paperclip_unreachable" | "gateway_disconnected" | "bridge_restarted";
  affectedUsers: number;
  replayedMessages: number;
}

export interface DiscordNotificationEvent {
  id: string;
  idempotencyKey: string;
  occurredAt: string;
  projectId: string;
  issueId: string;
  issueIdentifier: string;
  title?: string | null;
  eventType: "issue.created" | "issue.status_changed" | "issue.assignee_changed" | "issue.priority_changed" | "issue.comment_created" | "issue.mentioned" | "issue.blocked" | "issue.unblocked" | "issue.completed";
  origin: "dashboard" | "api" | "discord" | "automation";
  originDiscordChannelId?: string | null;
  actor: string;
  before?: Record<string, unknown>;
  after?: Record<string, unknown>;
  commentExcerpt?: string | null;
  issueUrl: string;
}

export interface DiscordDelivery {
  id: string;
  event: DiscordNotificationEvent;
  recipient: { type: "channel" | "dm"; id: string };
}

export interface DiscordDeliveryAcknowledgement {
  outcome: "delivered" | "suppressed" | "retryable_failure" | "terminal_failure";
  discordMessageId?: string;
  errorCode?: string;
  retryAfterSeconds?: number;
}

export class DiscordIntegrationApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
  ) {
    super(`Discord integration API ${status}: ${code}`);
    this.name = "DiscordIntegrationApiError";
  }
}

/**
 * Bridge-scoped Paperclip client. It deliberately exposes only integration
 * endpoints, so a deployed bridge credential cannot become a generic issue
 * writer or submit caller-controlled Paperclip identity fields.
 */
export class DiscordIntegrationClient {
  constructor(
    private readonly opts: { apiUrl: string; apiKey: string },
  ) {}

  async createTask(request: DiscordTaskCreateRequest): Promise<DiscordTaskCreateResult> {
    return this.request("/api/integrations/discord/commands/task-create", { method: "POST", body: JSON.stringify(request) });
  }

  async consumeLinkCode(request: DiscordLinkCodeRequest): Promise<DiscordLinkCodeResult> {
    return this.request("/api/integrations/discord/link-codes/consume", { method: "POST", body: JSON.stringify(request) });
  }

  async sendDirectMessage(request: DiscordDirectMessageRequest): Promise<DiscordDirectMessageResult> {
    return this.request("/api/integrations/discord/dm/inbound", { method: "POST", body: JSON.stringify(request) });
  }

  async getDmReplayPlan(): Promise<DiscordDmReplayPlan> {
    return this.request("/api/integrations/discord/dm/replay-cursors");
  }

  async reportDmDowntime(downtime: DiscordDmDowntime): Promise<void> {
    await this.request("/api/integrations/discord/dm/downtime", { method: "POST", body: JSON.stringify(downtime) });
  }

  async getPendingDiscordDeliveries(): Promise<DiscordDelivery[]> {
    return this.request("/api/integrations/discord/deliveries/pending");
  }

  async acknowledgeDiscordDelivery(eventId: string, deliveryId: string, acknowledgement: DiscordDeliveryAcknowledgement): Promise<void> {
    await this.request(`/api/integrations/discord/events/${encodeURIComponent(eventId)}/deliveries/${encodeURIComponent(deliveryId)}`, {
      method: "POST", body: JSON.stringify(acknowledgement),
    });
  }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await fetch(`${this.opts.apiUrl}${path}`, {
      ...init,
      headers: { Authorization: `Bearer ${this.opts.apiKey}`, "Content-Type": "application/json", ...init.headers },
    });
    const text = await response.text();
    let body: unknown = null;
    if (text) {
      try {
        body = JSON.parse(text);
      } catch {
        throw new DiscordIntegrationApiError(response.status, "invalid_response");
      }
    }

    if (!response.ok) {
      const code =
        typeof body === "object" && body !== null && "code" in body && typeof body.code === "string"
          ? body.code
          : "request_failed";
      throw new DiscordIntegrationApiError(response.status, code);
    }
    return body as T;
  }
}