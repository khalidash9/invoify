import nodemailer, { type Transporter } from "nodemailer";

import { envValue } from "./env";

/**
 * A small shared mailer for notices the server sends to the owner. It uses the
 * same Gmail account as the invoice email (NODEMAILER_EMAIL and NODEMAILER_PW,
 * the latter a Gmail App Password), but reads the settings when a mail is sent
 * rather than when the module loads. The invoice email service is untouched.
 *
 * Server only.
 */

export type Mail = {
    to: string;
    subject: string;
    html: string;
    /** Plain-text alternative for clients that do not show HTML. */
    text: string;
};

export type MailSender = (mail: Mail) => Promise<void>;

/** The mail credentials are missing. */
export class MailerConfigError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "MailerConfigError";
    }
}

let override: MailSender | null = null;
let cached: { key: string; transporter: Transporter } | null = null;

/** Replaces the transport (a fake in tests). Pass null to restore it. */
export function setMailerForTests(sender: MailSender | null): void {
    override = sender;
}

function transporterFor(user: string, pass: string): Transporter {
    const key = `${user}\n${pass}`;
    if (!cached || cached.key !== key) {
        cached = {
            key,
            transporter: nodemailer.createTransport({
                service: "gmail",
                auth: { user, pass },
            }),
        };
    }
    return cached.transporter;
}

/** Sends one mail. Throws on any failure; the caller decides what that means. */
export async function sendMail(mail: Mail): Promise<void> {
    if (override) return override(mail);

    const user = envValue("NODEMAILER_EMAIL");
    const pass = envValue("NODEMAILER_PW");
    if (!user || !pass) {
        throw new MailerConfigError("mail credentials are not set");
    }

    await transporterFor(user, pass).sendMail({
        from: `"qzzkc orders" <${user}>`,
        to: mail.to,
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
    });
}
