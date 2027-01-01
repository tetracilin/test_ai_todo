import { DEFAULT_TIMEOUT_SEC } from "../shared/constants.js";
import { allowsInsecureRemoteHttp, isRemotePlainHttp } from "./transport-security.js";

/** Time for run creation before the timeout clock starts, and for the stop grace after it. */
export const RUN_KEY_TTL_MARGIN_SEC = 120;

// Matches any JWT-shaped text, also a cut-off one and a key of an older run
// that a resumed Hermes session still shows.
const RUN_KEY_PATTERN = /eyJ[A-Za-z0-9_-]{10,}(?:\.[A-Za-z0-9_-]+){0,2}/g;
const RUN_KEY_TAIL_PATTERN = /(?:\b(?:e|ey)|eyJ[A-Za-z0-9_.-]*)$/;

export function redactRunKeys(value: string): string {
  return value.replace(RUN_KEY_PATTERN, "[redacted-run-key]");
}

/**
 * Hermes streams text in small pieces, so a key can arrive in several deltas.
 * Hold back an unfinished key until the text after it arrives.
 */
export function splitUnfinishedRunKey(text: string): { safe: string; held: string } {
  const held = RUN_KEY_TAIL_PATTERN.exec(text)?.[0] ?? "";
  return { safe: text.slice(0, text.length - held.length), held };
}

function parseHttpUrl(value: unknown): URL | null {
  if (typeof value !== "string" || !value.trim()) return null;
  try {
    const url = new URL(value.trim());
    return url.protocol === "http:" || url.protocol === "https:" ? url : null;
  } catch {
    return null;
  }
}

/** Origin plus path prefix, without a trailing `/api`. Null when it is not safe inside shell quotes. */
export function resolvePaperclipBaseUrl(config: Record<string, unknown>): string | null {
  const url = parseHttpUrl(config.paperclipApiUrl);
  if (!url) return null;
  const base = `${url.origin}${url.pathname}`.replace(/\/+$/, "").replace(/\/api$/, "");
  return /^[\w.~:/%[\]-]+$/.test(base) ? base : null;
}

/**
 * Decides whether a run may get a Paperclip run key, and for how long.
 * No key without a Paperclip URL, or when one of the two URLs uses a transport
 * that the adapter refuses for its own Hermes API key.
 */
export function resolveRunBoundAgentJwt(
  config: Record<string, unknown>,
): { ttlSeconds: number | null } | null {
  const hermesUrl = parseHttpUrl(config.apiBaseUrl ?? config.url);
  const paperclipUrl = parseHttpUrl(resolvePaperclipBaseUrl(config));
  if (!hermesUrl || !paperclipUrl) return null;
  // The key travels to Hermes, and then from Hermes to Paperclip.
  if ([hermesUrl, paperclipUrl].some(isRemotePlainHttp) && !allowsInsecureRemoteHttp(config)) return null;
  const parsed = Number.parseFloat(String(config.timeoutSec ?? DEFAULT_TIMEOUT_SEC));
  const timeoutSec = Number.isFinite(parsed) ? Math.max(0, parsed) : DEFAULT_TIMEOUT_SEC;
  // timeoutSec 0 means "no timeout": the server default applies, and the key still ends with the run.
  return { ttlSeconds: timeoutSec > 0 ? Math.ceil(timeoutSec) + RUN_KEY_TTL_MARGIN_SEC : null };
}

export const MENTION_ONLY_RULE =
  "You were mentioned in a comment on this task; the task is not handed to you. Do what the comment asks and answer with a comment. Do not change the status or the assignee of the task unless the comment asks for it. This replaces any other instruction to give the task a final status.";

/** The only place where the key is part of the text that Hermes receives. */
export function buildRunKeyInstructions(input: {
  baseUrl: string;
  runKey: string;
  runId: string;
  agentId: string;
  issueId: string | null;
  /** The agent was only mentioned in a comment: the task and its status belong to someone else. */
  mentionOnly: boolean;
}): string {
  const task = input.issueId ? ` export T="$PAPERCLIP_API_URL/api/issues/${input.issueId}"` : "";
  return [
    `## Paperclip API access (run ${input.runId})`,
    "This key is only for this run and stops when the run ends. Keys and run IDs from earlier messages are dead: use only these. Never put the key in a file, document, comment or answer.",
    "Run this first in the terminal. Run it again if `pc` is not found:",
    "```bash",
    `export PAPERCLIP_API_URL='${input.baseUrl}' PAPERCLIP_RUN_ID='${input.runId}' PAPERCLIP_API_KEY='${input.runKey}'${task ? `;${task}` : ""}`,
    `pc() { curl -sS -w '\\nHTTP %{http_code}\\n' -H "Authorization: Bearer $PAPERCLIP_API_KEY" -H "X-Paperclip-Run-Id: $PAPERCLIP_RUN_ID" -H 'Content-Type: application/json' "$@"; }`,
    "```",
    ...(input.issueId
      ? [
          "Then, as needed (for long text, write the JSON to a file and use `-d @file`):",
          "```bash",
          'pc "$T"            # read the task',
          'pc "$T/comments"   # read the comments',
          `pc -X PUT "$T/documents/result" -d '{"format":"markdown","title":"Result","body":"..."}'   # create a document`,
          '# update it: GET the same URL, then PUT again with "baseRevisionId":"<latestRevisionId>"',
          `pc -X POST "$T/comments" -d '{"body":"..."}'`,
          ...(input.mentionOnly
            ? []
            : [
                `pc -X PATCH "$T" -d '{"status":"done"}'   # last call, before your final answer`,
                `# cannot finish: -d '{"status":"blocked","comment":"why","unblockDescriptor":{"owner":{"agentId":"${input.agentId}"},"action":"what is needed"}}'`,
              ]),
          "```",
          ...(input.mentionOnly ? [MENTION_ONLY_RULE] : []),
        ]
      : ['Your assigned tasks: `pc "$PAPERCLIP_API_URL/api/agents/me/inbox-lite"`']),
    "HTTP 401 means that the run has ended: stop, do not look for another key.",
  ].join("\n");
}
