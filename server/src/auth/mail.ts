import { createTransport } from "nodemailer";
import { logger } from "../middleware/logger.js";
import type { MailSettings } from "./email-proof-settings.js";

export type SendMail = (mail: { to: string; subject: string; text: string }) => void;

/**
 * Sends by SMTP, always encrypted: TLS from the first byte on port 465, STARTTLS on every
 * other port. `allowPlainText` exists for the fake server in the tests; no setting turns it on.
 *
 * The caller does not wait for the mail server. Otherwise the time of an answer would show
 * whether a mail was sent. A failure is logged without the address and without the text.
 */
export function createMailer(settings: MailSettings, options: { allowPlainText?: boolean } = {}): SendMail {
  const implicitTls = settings.port === 465;
  const transport = createTransport({
    host: settings.host,
    port: settings.port,
    secure: implicitTls,
    requireTLS: !implicitTls && !options.allowPlainText,
    auth: { user: settings.user, pass: settings.password },
    connectionTimeout: 10_000,
    greetingTimeout: 10_000,
    socketTimeout: 30_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  return ({ to, subject, text }) => {
    // An address object, so that the library does not parse the address of a stranger.
    transport.sendMail({ from: settings.from, to: { name: "", address: to }, subject, text }).catch((error: unknown) => {
      const { code, responseCode } = error as { code?: string; responseCode?: number };
      logger.error({ code, responseCode }, "An account mail could not be sent");
    });
  };
}
