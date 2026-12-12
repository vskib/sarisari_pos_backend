import { createHmac, timingSafeEqual } from 'node:crypto';

const DAY = 1440;
const LATE_MINUTES = 20;   // time to finish the last customer. The app itself stops after 15, so nobody is cut off halfway.
const UNLOCK_MS = 60 * 60_000;

/** Cashier accounts work from open to close (hours of the Philippine day, 24 is midnight), and a little longer to finish up. */
export function isStoreOpen({ open, close }, now) {
  const minutes = Math.floor((now / 60_000 + 8 * 60) % DAY);   // UTC+8, no DST
  return (minutes >= open * 60 && minutes < close * 60) || (minutes - close * 60 + DAY) % DAY < LATE_MINUTES;
}

const sign = (secret, text) => createHmac('sha256', secret).update(`after-hours:${text}`).digest('base64url');

/** Given after the owner's PIN. Works for one cashier, and only on the device that has it. */
export function makeUnlock(secret, profileId, now) {
  const until = now + UNLOCK_MS;
  return { token: `${until}.${sign(secret, `${profileId}:${until}`)}`, until: new Date(until).toISOString() };
}
export function unlockValid(secret, profileId, token, now) {
  const [, until, signature] = /^(\d{13})\.([\w-]{43})$/.exec(token ?? '') ?? [];
  if (!until || Number(until) <= now) return false;
  return timingSafeEqual(Buffer.from(signature), Buffer.from(sign(secret, `${profileId}:${until}`)));
}
