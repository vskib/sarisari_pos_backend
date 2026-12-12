import nodemailer from 'nodemailer';

const LIMIT_MS = 10_000;   // the app waits 20 seconds for an answer, so give up on a slow email service before that
const HTML = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (char) => HTML[char]);
const when = new Intl.DateTimeFormat('en-PH', { timeZone: 'Asia/Manila', dateStyle: 'full', timeStyle: 'short' });

/** Sends through any SMTP service. Null when none is set up; everything else keeps working without it. */
export function createMailer(config) {
  if (!config.smtp) return null;
  const { host, port, user, pass, from } = config.smtp;
  const transport = nodemailer.createTransport({
    host, port, secure: port === 465, requireTLS: port !== 465, auth: { user, pass },   // never sends the password unencrypted
    connectionTimeout: LIMIT_MS, greetingTimeout: LIMIT_MS, socketTimeout: LIMIT_MS,
  });
  return {
    async send(message) {
      let timer;
      const tooSlow = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('The email service took too long.')), LIMIT_MS); });
      try { await Promise.race([transport.sendMail({ from: { name: 'TindaFlow', address: from }, ...message }), tooSlow]); }
      finally { clearTimeout(timer); }
    },
  };
}

export function shiftEmail({ cashier, store, startedAt }) {
  const time = when.format(new Date(startedAt));
  const advice = 'If you did not expect this, call your cashier. You can also turn off their account in My account, under Manage cashiers.';
  return {
    subject: `${cashier} started selling at ${store}`,
    text: `${cashier} started selling at ${store}.\n${time}\n\n${advice}\n\nTindaFlow`,
    html: `<div style="margin:0;padding:24px 12px;background:#f0f4f1;font-family:Arial,Helvetica,sans-serif;color:#111827">
  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;margin:0 auto;background:#ffffff;border-radius:12px;overflow:hidden">
    <tr><td style="padding:20px 28px;background:#113c2b;border-bottom:5px solid #ffd43b;color:#ffffff;font-size:24px;font-weight:bold">TindaFlow</td></tr>
    <tr><td style="padding:28px">
      <h1 style="margin:0 0 12px;font-size:22px;line-height:1.3">${escapeHtml(cashier)} started selling</h1>
      <p style="margin:0 0 20px;font-size:16px;line-height:1.5">${escapeHtml(store)}<br>${escapeHtml(time)}</p>
      <p style="margin:0;font-size:15px;line-height:1.5">${advice}</p>
    </td></tr>
  </table>
</div>`,
  };
}
