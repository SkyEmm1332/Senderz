import crypto from 'node:crypto';
import { DEVICES_FILE } from './config.js';
import { readJson, writeJson } from './store.js';

let devices = readJson(DEVICES_FILE, []);
if (!Array.isArray(devices)) devices = [];

function hash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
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

export function createDevice(name) {
  const token = crypto.randomBytes(32).toString('hex');
  const device = {
    id: crypto.randomUUID(),
    name: (name || 'Téléphone').toString().slice(0, 60),
    tokenHash: hash(token),
    createdAt: new Date().toISOString(),
    lastSeen: new Date().toISOString(),
  };
  devices.push(device);
  writeJson(DEVICES_FILE, devices);
  return { device: publicDevice(device), token };
}

export function verifyToken(token) {
  if (!token) return null;
  const tokenHash = hash(token);
  const device = devices.find((item) => item.tokenHash === tokenHash);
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
