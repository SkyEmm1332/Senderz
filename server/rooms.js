import crypto from 'node:crypto';
import { ROOMS_FILE } from './config.js';
import { readJson, writeJson } from './store.js';

const DEFAULT_ROOM = 'default';
const INVITE_TOKEN_PATTERN = /^[a-z0-9]{33,}$/i;
let rooms = readJson(ROOMS_FILE, []);

function save() {
  writeJson(ROOMS_FILE, rooms);
}

function codeFromId(id) {
  const digest = crypto.createHash('sha256').update(id).digest('hex');
  return String(parseInt(digest.slice(0, 10), 16) % 1_000_000).padStart(6, '0');
}

function uniqueCode(id, previousCode = null) {
  const base = Number(codeFromId(id));
  for (let offset = 0; offset < 1_000_000; offset += 1) {
    const code = String((base + offset) % 1_000_000).padStart(6, '0');
    if (code !== previousCode && !rooms.some((room) => room.code === code && room.id !== id)) {
      return code;
    }
  }
  throw new Error('Impossible de générer un code de connexion');
}

function newInviteToken() {
  return crypto.randomBytes(16).toString('hex');
}

function safeEqual(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string' || left.length !== right.length) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(left), Buffer.from(right));
}

function initializeRoom(room) {
  let changed = false;
  if (!/^\d{6}$/.test(String(room.code || ''))) {
    room.code = uniqueCode(room.id);
    changed = true;
  }
  if (!/^[a-f0-9]{32}$/.test(String(room.inviteToken || ''))) {
    room.inviteToken = newInviteToken();
    changed = true;
  }
  return changed;
}

export function roomIdFromRequest(req) {
  const header = req.get('x-senderz-device');
  const query = typeof req.query.device === 'string' ? req.query.device : '';
  const key = String(header || query || '').trim().slice(0, 1000);
  if (!key) return DEFAULT_ROOM;
  return crypto.createHash('sha256').update(key).digest('hex').slice(0, 32);
}

export function ensureRoom(id) {
  const roomId = String(id || DEFAULT_ROOM);
  const now = Date.now();
  let room = rooms.find((item) => item.id === roomId);
  let changed = false;
  if (!room) {
    room = {
      id: roomId,
      code: uniqueCode(roomId),
      createdAt: new Date(now).toISOString(),
      lastSeenAt: new Date(now).toISOString(),
    };
    initializeRoom(room);
    rooms.push(room);
    save();
    return room;
  }
  changed = initializeRoom(room);
  if (now - new Date(room.lastSeenAt).getTime() > 60 * 60 * 1000) {
    room.lastSeenAt = new Date(now).toISOString();
    changed = true;
  }
  if (changed) save();
  return room;
}

export function rotateInvite(roomId) {
  const room = ensureRoom(roomId);
  room.code = uniqueCode(room.id, room.code);
  room.inviteToken = newInviteToken();
  room.rotatedAt = new Date().toISOString();
  save();
  return room;
}

export function getRoomByCode(value) {
  const code = String(value || '').trim();
  if (!/^\d{6}$/.test(code)) return null;
  return rooms.find((room) => room.code === code) || null;
}

export function getRoomByToken(value) {
  const token = String(value || '').trim().toLowerCase();
  if (!INVITE_TOKEN_PATTERN.test(token)) return null;
  const roomId = token.slice(0, -32);
  const supplied = token.slice(-32);
  const room = rooms.find((item) => item.id === roomId);
  if (!room || initializeRoom(room)) {
    if (room) save();
    return null;
  }
  return safeEqual(supplied, room.inviteToken) ? room : null;
}

export function inviteToken(room) {
  return `${room.id}${room.inviteToken}`;
}
