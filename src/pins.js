import { randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { AppError, unwrap } from './errors.js';

const derive = promisify(scrypt);

export async function hashPin(pin) {
  const salt = randomBytes(16);
  return `${salt.toString('hex')}:${(await derive(pin, salt, 32)).toString('hex')}`;
}
async function matches(pin, stored) {
  const [salt, hash] = stored.split(':').map((part) => Buffer.from(part, 'hex'));
  return timingSafeEqual(await derive(pin, salt, 32), hash);
}

/** Checks a PIN typed by the owner on a cashier's device. Returns which owner it was. */
export async function checkOwnerPin(db, pin) {
  const owners = unwrap(await db.from('profiles').select('id, pin:staff_pins(profile_id)').eq('role', 'owner').eq('is_active', true))
    .filter((owner) => owner.pin);
  if (!owners.length) throw new AppError(422, 'OWNER_PIN_NOT_SET', 'The owner has not set a PIN yet. They can set one in My account.');
  return checkPin(db, owners.map((owner) => owner.id), pin);
}

/** Returns the first of these staff whose PIN this is. Five wrong tries lock a PIN, longer each time (in the database). */
export async function checkPin(db, profileIds, pin) {
  let locked = 0;
  for (const id of profileIds) {
    const stored = unwrap(await db.rpc('claim_pin_attempt', { p_profile_id: id }));
    if (!stored) { locked += 1; continue; }
    if (await matches(pin, stored)) {
      unwrap(await db.from('staff_pins').update({ failed_attempts: 0, locked_until: null }).eq('profile_id', id));
      return id;
    }
  }
  // 422, not 401: the person is still signed in, only the PIN was wrong.
  if (locked === profileIds.length) throw new AppError(422, 'PIN_LOCKED', 'Too many wrong PINs. Wait at least 15 minutes, or set a new PIN in My account.');
  throw new AppError(422, 'WRONG_PIN', 'That PIN is not correct.');
}
