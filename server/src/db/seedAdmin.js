import bcrypt from 'bcrypt';
import { User } from '../models/User.js';

export const BCRYPT_ROUNDS = 10;

/**
 * Idempotently seed the admin account from environment variables.
 * Returns { seeded: boolean, email?: string, created?: boolean }.
 */
export async function seedAdmin(env) {
  if (!env?.ADMIN_EMAIL || !env?.ADMIN_PASSWORD) {
    console.warn('[warn] ADMIN_EMAIL or ADMIN_PASSWORD not set; skipping admin seed.');
    return { seeded: false };
  }

  const email = env.ADMIN_EMAIL.trim().toLowerCase();
  const name = env.ADMIN_NAME?.trim() || 'Admin';
  const existing = await User.findOne({ email });

  if (existing) {
    let changed = false;
    if (existing.role !== 'admin') {
      existing.role = 'admin';
      changed = true;
    }
    const passwordMatches = await bcrypt.compare(env.ADMIN_PASSWORD, existing.passwordHash);
    if (!passwordMatches) {
      existing.passwordHash = await bcrypt.hash(env.ADMIN_PASSWORD, BCRYPT_ROUNDS);
      changed = true;
    }
    if (changed) {
      await existing.save();
    }
    return { seeded: true, email, created: false };
  }

  const passwordHash = await bcrypt.hash(env.ADMIN_PASSWORD, BCRYPT_ROUNDS);
  await User.create({
    email,
    passwordHash,
    name,
    role: 'admin',
  });

  return { seeded: true, email, created: true };
}
