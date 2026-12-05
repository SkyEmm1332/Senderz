import crypto from 'node:crypto';
import { DEVICES_FILE } from './config.js';
import { readJson, writeJson } from './store.js';

let devices = readJson(DEVICES_FILE, []);
if (!Array.isArray(devices)) devices = [];

let normalized = false;
for (const device of devices) {
  if (!Object.prototype.hasOwnProperty.call(device, 'roomId')) {
    device.roomId = device.id;
    normalized = true;
  }
  if (typeof device.local !== 'boolean') {
    device.local = false;
    normalized = true;
  }
  if (typeof device.legacy !== 'boolean') {
    device.legacy = false;
    normalized = true;
  }
}
if (normalized) writeJson(DEVICES_FILE, devices);

function hash(token) {
  return crypto.createHash('sha256').update(String(token)).digest('hex');
}

function publicDevice(device) {
  return {
    id: device.id,
    name: device.name,
    model: device.model || null,
    createdAt: device.createdAt,
    lastSeen: device.lastSeen,
    roomId: device.roomId || null,
    local: Boolean(device.local),
    legacy: Boolean(device.legacy),
  };
}

function rawDevice(id) {
  return devices.find((item) => item.id === id) || null;
}

export function listDevices() {
  return devices.map(publicDevice);
}

export function getDevice(id) {
  const device = rawDevice(id);
  return device ? publicDevice(device) : null;
}

export function createDevice(name, options = {}) {
  const token = crypto.randomBytes(32).toString('hex');
  const id = crypto.randomUUID();
  const hasRoomOption = Object.prototype.hasOwnProperty.call(options, 'roomId');
  const device = {
    id,
    name: (name || 'Téléphone').toString().slice(0, 60),
    model: (options.model || '').toString().slice(0, 40) || null,
    tokenHash: hash(token),
    roomId: hasRoomOption ? options.roomId || null : id,
    local: Boolean(options.local),
    legacy: Boolean(options.legacy),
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

export function roomIdFor(id) {
  const device = rawDevice(id);
  if (!device) return null;
  return device.roomId || device.id;
}

export function sameRoom(leftId, rightId) {
  if (!leftId || !rightId) return false;
  const left = roomIdFor(leftId);
  const right = roomIdFor(rightId);
  return Boolean(left && right && left === right);
}

export function listRoomMembers(roomId) {
  if (!roomId) return [];
  return devices
    .filter((device) => (device.roomId || device.id) === roomId)
    .map(publicDevice);
}

export function setRoom(id, roomId) {
  const device = rawDevice(id);
  if (!device) return null;
  device.roomId = roomId || id;
  writeJson(DEVICES_FILE, devices);
  return publicDevice(device);
}

export function leaveRoom(id) {
  const device = rawDevice(id);
  if (!device) return null;
  device.roomId = device.id;
  writeJson(DEVICES_FILE, devices);
  return publicDevice(device);
}

export function revokeDevice(id) {
  const before = devices.length;
  devices = devices.filter((device) => device.id !== id);
  if (devices.length !== before) writeJson(DEVICES_FILE, devices);
  return devices.length !== before;
}

export function renameDevice(id, name) {
  const device = rawDevice(id);
  if (!device) return null;
  const value = String(name || '').trim().slice(0, 60);
  if (!value) return null;
  device.name = value;
  writeJson(DEVICES_FILE, devices);
  return publicDevice(device);
}

export function setDeviceModel(id, model) {
  const device = rawDevice(id);
  if (!device) return null;
  const value = String(model || '').trim().slice(0, 40);
  if (!value) return null;
  device.model = value;
  writeJson(DEVICES_FILE, devices);
  return publicDevice(device);
}
