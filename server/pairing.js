import crypto from 'node:crypto';
import { PAIRING_TTL_MS } from './config.js';

let session = null;

export function currentSession() {
  const now = Date.now();
  if (!session || session.expiresAt <= now) {
    session = {
      pin: String(crypto.randomInt(0, 1_000_000)).padStart(6, '0'),
      token: crypto.randomBytes(18).toString('hex'),
      createdAt: now,
      expiresAt: now + PAIRING_TTL_MS,
    };
  }
  return {
    pin: session.pin,
    token: session.token,
    expiresAt: new Date(session.expiresAt).toISOString(),
  };
}

export function refreshSession() {
  session = null;
  return currentSession();
}

export function validatePairing({ pin, token }) {
  const active = currentSession();
  if (token && token === active.token) return true;
  if (pin && String(pin) === active.pin) return true;
  return false;
}
