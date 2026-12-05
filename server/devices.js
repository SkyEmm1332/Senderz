import crypto from 'node:crypto';
import { DEVICES_FILE } from './config.js';
import { readJson, writeJson } from './store.js';

let devices = readJson(DEVICES_FILE, []);
if (!Array.isArray(devices)) devices = [];

function hash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

const CLIENT_ID = /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;

function cleanClientId(value) {
  const id = String(value || '').trim().toLowerCase();
  return CLIENT_ID.test(id) ? id : null;
}

function publicDevice(device) {
  return {
    id: device.id,
    name: device.name,
    createdAt: device.createdAt,
    lastSeen: device.lastSeen,
  };
}

export function listDevices() {
  return devices.map(publicDevice);
}

export function getDevice(id) {
  const device = devices.find((item) => item.id === id);
  return device ? publicDevice(device) : null;
}

export function createDevice(name, clientId) {
  const token = crypto.randomBytes(32).toString('hex');
  const now = new Date().toISOString();
  const cleanId = cleanClientId(clientId);

  if (cleanId) {
    const existing =
      devices.find((item) => item.clientId === cleanId) ||
      devices.find((item) => item.id === cleanId && !item.clientId);
    if (existing) {
      existing.clientId = cleanId;
      existing.name = (name || existing.name || 'Téléphone').toString().slice(0, 60);
      existing.tokenHash = hash(token);
      existing.lastSeen = now;
      writeJson(DEVICES_FILE, devices);
      return { device: publicDevice(existing), token };
    }
  }

  const id = cleanId && !devices.some((item) => item.id === cleanId) ? cleanId : crypto.randomUUID();
  const device = {
    id,
    clientId: cleanId,
    name: (name || 'Téléphone').toString().slice(0, 60),
    tokenHash: hash(token),
    createdAt: now,
    lastSeen: now,
  };
  devices.push(device);
  writeJson(DEVICES_FILE, devices);
  return { device: publicDevice(device), token };
}

export function disableDevice(id) {
  const device = devices.find((item) => item.id === id);
  if (!device) return false;
  device.tokenHash = null;
  device.lastSeen = new Date().toISOString();
  writeJson(DEVICES_FILE, devices);
  return true;
}

export function verifyToken(token) {
  if (!token) return null;
  const tokenHash = hash(token);
  const device = devices.find((item) => item.tokenHash && item.tokenHash === tokenHash);
  if (!device) return null;
  device.lastSeen = new Date().toISOString();
  writeJson(DEVICES_FILE, devices);
  return publicDevice(device);
}

export function revokeDevice(id) {
  const before = devices.length;
  devices = devices.filter((device) => device.id !== id);
  if (devices.length !== before) writeJson(DEVICES_FILE, devices);
  return devices.length !== before;
}
