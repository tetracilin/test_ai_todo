import { readFileSync } from "node:fs";

export const SIGN_UP_CODE_MIN_LENGTH = 12;

/**
 * Reads one secret from the file that the setting `name` points to, without its line end.
 * A missing, unreadable or empty file stops the server. No message contains the secret.
 */
export function readSecretFile(name: string, path: string): string {
  let value: string;
  try {
    value = readFileSync(path, "utf8").replace(/[\r\n]+$/, "");
  } catch (error) {
    const reason = (error as NodeJS.ErrnoException).code ?? "unknown error";
    throw new Error(`${name}: the file ${path} cannot be read (${reason})`);
  }
  if (!value.trim()) throw new Error(`${name}: the file ${path} is empty`);
  return value;
}

/**
 * Reads the shared sign-up code. Unset or blank means no code. Every other problem stops
 * the server, because ignoring it would open sign-up.
 */
export function readSignUpCode(path: string | undefined): string | undefined {
  if (!path?.trim()) return undefined;
  const name = "PAPERCLIP_AUTH_SIGN_UP_CODE_FILE";
  const code = readSecretFile(name, path.trim());
  // The server trims what a person types, so such a code could never match.
  if (code !== code.trim()) throw new Error(`${name}: the code must not start or end with a space`);
  if (code.length < SIGN_UP_CODE_MIN_LENGTH) {
    throw new Error(`${name}: the code must have at least ${SIGN_UP_CODE_MIN_LENGTH} characters`);
  }
  return code;
}
