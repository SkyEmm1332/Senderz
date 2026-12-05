import crypto from 'node:crypto';
import { ROOMS_FILE } from './config.js';
import { readJson, writeJson } from './store.js';

const DEFAULT_ROOM = 'default';
let rooms = readJson(ROOMS_FILE, []);

function save() {
  writeJson(ROOMS_FILE, rooms);
}

function codeFromId(id) {
  const digest = crypto.createHash('sha256').update(id).digest('hex');
  return String(parseInt(digest.slice(0, 10), 16) % 1_000_000).padStart(6, '0');
}

function uniqueCode(id) {
  const base = Number(codeFromId(id));
  for (let offset = 0; offset < 1_000_000; offset += 1) {
    const code = String((base + offset) % 1_000_000).padStart(6, '0');
    if (!rooms.some((room) => room.code === code && room.id !== id)) return code;
  }
  throw new Error('Impossible de générer un code de connexion');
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
  let room = rooms.find((item) => item.id === roomId);
  const now = new Date().toISOString();
  if (!room) {
    room = { id: roomId, code: uniqueCode(roomId), createdAt: now, lastSeenAt: now };
    rooms.push(room);
    save();
    return room;
  }
  if (Date.now() - new Date(room.lastSeenAt).getTime() > 60 * 60 * 1000) {
    room.lastSeenAt = now;
    save();
  }
  return room;
}

export function getRoomByCode(value) {
  const code = String(value || '').trim();
  if (!/^\d{6}$/.test(code)) return null;
  return rooms.find((room) => room.code === code) || null;
}

export function getRoomByToken(value) {
  const token = String(value || '').trim();
  if (token !== DEFAULT_ROOM && !/^[a-f0-9]{32}$/.test(token)) return null;
  return ensureRoom(token);
}
