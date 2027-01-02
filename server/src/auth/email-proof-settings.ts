import { readSecretFile } from "./secret-file.js";

/**
 * Reads PAPERCLIP_AUTH_EMAIL_PROOF_SINCE, a UTC time such as `2027-01-02T08:00:00Z`. Unset
 * or blank means no proof. A time in the future is refused, because every account made
 * before that time would stay without proof.
 */
export function parseEmailProofSince(raw: string | undefined, now = new Date()): Date | undefined {
  const value = raw?.trim();
  if (!value) return undefined;
  const since = new Date(value);
  const isUtcTime = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?Z$/.test(value) && !Number.isNaN(since.getTime());
  // JavaScript moves a day that does not exist, such as 30 February, into the next month.
  if (!isUtcTime || !since.toISOString().startsWith(value.slice(0, -1))) {
    throw new Error("PAPERCLIP_AUTH_EMAIL_PROOF_SINCE must be a UTC time such as 2027-01-02T08:00:00Z");
  }
  if (since > now) throw new Error("PAPERCLIP_AUTH_EMAIL_PROOF_SINCE must not be in the future");
  return since;
}

export interface MailSettings {
  host: string;
  port: number;
  user: string;
  password: string;
  from: string;
}

/** Reads the PAPERCLIP_SMTP_* settings. An incomplete set stops the server. */
export function readMailSettings(env: NodeJS.ProcessEnv): MailSettings {
  const read = (name: string) => env[name]?.trim() ?? "";
  const missing = ["PAPERCLIP_SMTP_HOST", "PAPERCLIP_SMTP_USER", "PAPERCLIP_SMTP_PASSWORD_FILE", "PAPERCLIP_SMTP_FROM"].filter(
    (name) => !read(name),
  );
  if (missing.length > 0) {
    throw new Error(`PAPERCLIP_AUTH_EMAIL_PROOF_SINCE needs mail settings. Missing: ${missing.join(", ")}`);
  }
  const port = Number(read("PAPERCLIP_SMTP_PORT") || "587");
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error("PAPERCLIP_SMTP_PORT is not a port number");
  if (!read("PAPERCLIP_SMTP_FROM").includes("@")) throw new Error("PAPERCLIP_SMTP_FROM is not an email address");
  return {
    host: read("PAPERCLIP_SMTP_HOST"),
    port,
    user: read("PAPERCLIP_SMTP_USER"),
    password: readSecretFile("PAPERCLIP_SMTP_PASSWORD_FILE", read("PAPERCLIP_SMTP_PASSWORD_FILE")),
    from: read("PAPERCLIP_SMTP_FROM"),
  };
}

/**
 * Anybody who can sign up can make the server send mail and can take the place of a person who
 * waits for a code. The shared code keeps strangers out, so the proof does not start without it.
 */
export function readEmailProof(env: NodeJS.ProcessEnv, signUpCode: string | undefined) {
  const since = parseEmailProofSince(env.PAPERCLIP_AUTH_EMAIL_PROOF_SINCE);
  if (!since) return undefined;
  if (!signUpCode) throw new Error("PAPERCLIP_AUTH_EMAIL_PROOF_SINCE needs PAPERCLIP_AUTH_SIGN_UP_CODE_FILE");
  return { since, mail: readMailSettings(env) };
}
