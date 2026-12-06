import crypto from 'node:crypto';
import { DEVICES_FILE } from './config.js';
import { readJson, writeJson } from './store.js';

const DEFAULT_ROOM = 'default';
let devices = readJson(DEVICES_FILE, []);

function save() {
  writeJson(DEVICES_FILE, devices);
}

function roomOf(device) {
  return device.roomId || DEFAULT_ROOM;
}

function cleanText(value, fallback, maxLength) {
  const text = String(value || '')
    .replace(/[\u0000-\u001f]/g, '')
    .trim()
    .slice(0, maxLength);
  return text || fallback;
}

function hashToken(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

export function publicDevice(device) {
  if (!device) return null;
  return {
    id: device.id,
    name: device.name,
    model: device.model,
    createdAt: device.createdAt,
    lastSeenAt: device.lastSeenAt,
  };
}

export function listDevices(roomId = DEFAULT_ROOM) {
  return devices
    .filter((device) => roomOf(device) === roomId)
    .map(publicDevice)
    .sort((a, b) => new Date(b.lastSeenAt) - new Date(a.lastSeenAt));
}

export function hostDevice(roomId = DEFAULT_ROOM) {
  const now = new Date().toISOString();
  const model =
    process.platform === 'win32' ? 'PC Windows' : process.platform === 'darwin' ? 'Mac' : 'PC Linux';
  return {
    id: `host:${roomId}`,
    name: 'Ordinateur',
    model,
    createdAt: now,
    lastSeenAt: now,
    isHost: true,
  };
}

export function getDevice(id, roomId = null) {
  return (
    devices.find(
      (device) => device.id === id && (roomId === null || roomOf(device) === roomId),
    ) || null
  );
}

export function createDevice({ name, model, roomId = DEFAULT_ROOM } = {}) {
  const token = crypto.randomBytes(24).toString('hex');
  const now = new Date().toISOString();
  const device = {
    id: crypto.randomUUID(),
    roomId: roomId || DEFAULT_ROOM,
    name: cleanText(name, 'Appareil', 40),
    model: cleanText(model, 'Appareil', 40),
    tokenHash: hashToken(token),
    createdAt: now,
    lastSeenAt: now,
  };
  devices.push(device);
  save();
  return { device: publicDevice(device), token };
}

export function verifyDeviceToken(token) {
  if (!token) return null;
  const tokenHash = hashToken(token);
  const device = devices.find((item) => item.tokenHash === tokenHash);
  if (!device) return null;
  if (Date.now() - new Date(device.lastSeenAt).getTime() > 30_000) {
    device.lastSeenAt = new Date().toISOString();
    save();
  }
  return { ...publicDevice(device), roomId: roomOf(device) };
}

export function revokeDevice(id, roomId = null) {
  const index = devices.findIndex(
    (device) => device.id === id && (roomId === null || roomOf(device) === roomId),
  );
  if (index === -1) return false;
  devices.splice(index, 1);
  save();
  return true;
}
