import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DEVICES_FILE, HOST_TOKEN_FILE } from './config.js';
import { readJson, writeJson } from './store.js';

let devices = readJson(DEVICES_FILE, []);

function save() {
  writeJson(DEVICES_FILE, devices);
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

export function listDevices() {
  return devices
    .map(publicDevice)
    .sort((a, b) => new Date(b.lastSeenAt) - new Date(a.lastSeenAt));
}

export function getDevice(id) {
  return devices.find((device) => device.id === id) || null;
}

export function createDevice({ name, model } = {}) {
  const token = crypto.randomBytes(24).toString('hex');
  const now = new Date().toISOString();
  const device = {
    id: crypto.randomUUID(),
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
  return publicDevice(device);
}

export function revokeDevice(id) {
  const index = devices.findIndex((device) => device.id === id);
  if (index === -1) return false;
  devices.splice(index, 1);
  save();
  return true;
}

function loadHostToken() {
  const fromEnv = String(process.env.SENDERZ_HOST_KEY || '').trim();
  if (fromEnv) return fromEnv;
  try {
    const existing = fs.readFileSync(HOST_TOKEN_FILE, 'utf8').trim();
    if (existing) return existing;
  } catch {
    // first launch
  }
  const created = crypto.randomBytes(32).toString('hex');
  fs.mkdirSync(path.dirname(HOST_TOKEN_FILE), { recursive: true });
  fs.writeFileSync(HOST_TOKEN_FILE, created, { mode: 0o600 });
  return created;
}

export const HOST_TOKEN = loadHostToken();
