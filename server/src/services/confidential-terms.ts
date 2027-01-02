import { readFile } from "node:fs/promises";
import { logger } from "../middleware/logger.js";

// F-004-3: the chat bot refuses confidential content. The operator keeps a word
// list in a file on the server. The list is itself confidential, so neither it
// nor anything it is compared with may reach a log, an error or this repository.
//
// This is a second line of defence. The first is that confidential projects
// never use the bot (backlog.md, C16).

/**
 * Words only, without case and without Vietnamese accents, one space apart:
 * "Dự_ÁN  Mật!" and "du an mat" become the same text. Punctuation and `_` end a
 * word, because that is how file names are written.
 */
export function confidentialWords(value: string): string {
  return value
    .normalize("NFKD")
    .toLowerCase()
    // Accents, and the invisible characters that would split a word.
    .replace(/[\p{M}\p{Cf}]/gu, "")
    // These letters do not decompose. U+00F0 is a look-alike that old fonts use for đ.
    .replace(/[đð]/gu, "d")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

/** One term on each line. Lines that start with `#` and lines without a letter or digit are not terms. */
export function parseConfidentialTerms(content: string): string[] {
  return content.split(/\r?\n/u)
    .filter((line) => !line.trimStart().startsWith("#"))
    .map(confidentialWords)
    .filter(Boolean);
}

export type ConfidentialVerdict = "clear" | "refused" | "unavailable";

/**
 * Compares texts with the word list, on whole words and phrases. The file is
 * read for every message, so an edit counts at once and a file that disappears
 * is noticed at once.
 */
export function confidentialTermsFilter(file: string | null) {
  if (!file) {
    logger.warn("PAPERCLIP_WP0_CONFIDENTIAL_TERMS_FILE is not set: the chat bot does not refuse confidential content");
    return { check: async (_texts: string[]): Promise<ConfidentialVerdict> => "clear" };
  }
  return {
    /** `unavailable` when the list cannot be used. Nothing may be accepted then. */
    async check(texts: string[]): Promise<ConfidentialVerdict> {
      let terms: string[];
      try {
        terms = parseConfidentialTerms(new TextDecoder("utf-8", { fatal: true }).decode(await readFile(file)));
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code ?? "unreadable";
        logger.error({ code }, "confidential terms file cannot be read: the chat bot accepts nothing");
        return "unavailable";
      }
      if (terms.length === 0) {
        logger.error({ code: "no_terms" }, "confidential terms file has no terms: the chat bot accepts nothing");
        return "unavailable";
      }
      const padded = texts.map((text) => ` ${confidentialWords(text)} `);
      return terms.some((term) => padded.some((text) => text.includes(` ${term} `))) ? "refused" : "clear";
    },
  };
}
