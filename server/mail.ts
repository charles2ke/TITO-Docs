import nodemailer from 'nodemailer';
import type { MailConfig } from './config.ts';

export interface Mailer {
  sendPasswordReset(message: { to: string; name: string; username: string; token: string }): Promise<void>;
}

export function createMailer(config: MailConfig | undefined): Mailer | undefined {
  if (!config) return undefined;
  const transport = nodemailer.createTransport(config.smtpUrl);
  return {
    async sendPasswordReset({ to, name, username, token }) {
      await transport.sendMail({
        from: config.from,
        to: { name: '', address: to },
        subject: 'Reset your TitoDocs password',
        text: [
          `Hello ${name},`,
          `Someone asked to reset the password of your TitoDocs account "${username}". To choose a new one, open this link within an hour:`,
          // The token is in the fragment, so it doesn't end up in server or proxy logs.
          `${config.publicUrl}/reset-password#${token}`,
          "If that wasn't you, ignore this email: your password stays the same.",
        ].join('\n\n'),
      });
    },
  };
}
