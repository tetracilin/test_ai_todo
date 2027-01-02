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
  const entries = [...forms]
    .sort((a, b) => b.length - a.length)
    .map((form) => ({ form, regex: new RegExp(escapeRegExp(form), "g") }));
  const mask = (value: string, list: typeof entries) =>
    list.reduce((result, { form, regex }) => result.replace(regex, `[redacted len=${form.length}]`), value);
  // A secret the sanitizer would only partly hide (one containing a scheme word, say) is masked whole, before it
  // runs. One the sanitizer hides completely keeps the sanitizer's own placeholder.
  const leftVisible = (form: string) => sanitize(form).replace(/(Bearer )?\[redacted[^\]]*\]/g, "").trim() !== "";
  const first = entries.filter(({ form }) => sanitize(form) !== form && leftVisible(form));
  const rest = entries.filter((entry) => !first.includes(entry));

  return (value) => mask(sanitize(mask(value, first)), rest);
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
