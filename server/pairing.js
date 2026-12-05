import crypto from 'node:crypto';
import { PAIR_TTL_MS } from './config.js';

let current = null;

function create() {
  const now = Date.now();
  return {
    code: String(crypto.randomInt(0, 1_000_000)).padStart(6, '0'),
    token: crypto.randomBytes(18).toString('hex'),
    createdAt: now,
    expiresAt: now + PAIR_TTL_MS,
  };
}

export function getInvite() {
  if (!current || current.expiresAt <= Date.now()) current = create();
  return current;
}

export function refreshInvite() {
  current = create();
  return current;
}

export function findInvite({ code, token } = {}) {
  const invite = getInvite();
  if (token && String(token) === invite.token) return invite;
  if (code && String(code).trim() === invite.code) return invite;
  return null;
}
