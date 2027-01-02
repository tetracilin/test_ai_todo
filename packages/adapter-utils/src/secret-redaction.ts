// The one redactor for secrets an adapter was configured with. Run it on text before it leaves the adapter.

export type TextRedactor = (value: string) => string;

export interface SecretRedactorOptions {
  /** Shorter values are left alone. */
  minLength?: number;
  /** Pattern-based masking of the adapter's own, such as bearer tokens. */
  sanitize?: TextRedactor;
}

const escapeRegExp = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export function createSecretRedactor(
  secrets: Array<string | null | undefined>,
  { minLength = 1, sanitize = (value) => value }: SecretRedactorOptions = {},
): TextRedactor {
  const forms = new Set<string>();
  for (const secret of secrets) {
    if (typeof secret !== "string" || secret.length < Math.max(1, minLength)) continue;
    // The other side may echo a padded value trimmed. Text can also embed JSON-stringified values, where quotes
    // and backslashes appear escaped.
    for (const form of [secret, secret.trim()]) {
      if (form.length < Math.max(1, minLength)) continue;
      forms.add(form);
      forms.add(JSON.stringify(form).slice(1, -1));
    }
  }
  // A secret the adapter's pattern hides completely by itself keeps that pattern's placeholder.
  const placeholder = (form: string) => {
    const sanitized = sanitize(form);
    const hidden = sanitized !== form && sanitized.replace(/(Bearer )?\[redacted[^\]]*\]/g, "").trim() === "";
    return hidden ? sanitized : `[redacted len=${form.length}]`;
  };
  // Longest first, so a secret that contains another one is masked whole.
  const entries = [...forms]
    .sort((a, b) => b.length - a.length)
    .map((form) => ({ regex: new RegExp(escapeRegExp(form), "g"), shown: placeholder(form) }));

  // Secrets are matched before the adapter's pattern runs, so the pattern cannot cut one in two. Each is held as one
  // private-use character: the pattern can still hide it (after a scheme word, say), and no shorter secret matches it.
  const MARK = 0xe000;
  return (value) => {
    const held = entries.reduce((text, { regex }, index) => text.replace(regex, String.fromCharCode(MARK + index)), value);
    return sanitize(held).replace(/[\ue000-\uf8ff]/g, (mark) => entries[mark.charCodeAt(0) - MARK]?.shown ?? mark);
  };
}

// A header that is not named like a credential counts as one only if it is long enough not to be an ordinary word.
const MIN_PLAIN_HEADER_SECRET = 12;

/** The header values to treat as secrets. `isSensitiveKey` is the adapter's rule for credential-like names. */
export function headerSecrets(headers: Record<string, string>, isSensitiveKey: (key: string) => boolean): string[] {
  return Object.entries(headers)
    .filter(([key, value]) => isSensitiveKey(key) || value.trim().length >= MIN_PLAIN_HEADER_SECRET)
    .map(([, value]) => value);
}

/** Applies a redactor to every string and key in plain objects and arrays. Other values are returned as they are. */
export function redactStringsInValue<T>(value: T, redact: TextRedactor): T {
  if (typeof value === "string") return redact(value) as T;
  if (Array.isArray(value)) return value.map((entry) => redactStringsInValue(entry, redact)) as T;
  if (typeof value !== "object" || value === null) return value;
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return value;
  return Object.fromEntries(Object.entries(value).map(([key, entry]) => [redact(key), redactStringsInValue(entry, redact)])) as T;
}
