import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import express from 'express';
import QRCode from 'qrcode';
import { WebSocketServer } from 'ws';

import { HOST_TOKEN_FILE, INBOX_DIR, PORT, PUBLIC_DIR, ensureDirs } from './config.js';
import {
  createDevice,
  getDevice,
  leaveRoom,
  listDevices,
  listRoomMembers,
  renameDevice,
  revokeDevice,
  roomIdFor,
  sameRoom,
  setDeviceModel,
  setRoom,
  verifyToken,
} from './devices.js';
import { currentSession, refreshSession, validatePairing } from './pairing.js';
import { clearHistory, listHistory } from './history.js';
import { clearClipboard, getClipboard, setClipboard } from './clipboard.js';
import {
  cancelUpload,
  completeUpload,
  deleteInboxItem,
  deleteOutboxItem,
  getInboxItem,
  getOutboxItem,
  initUpload,
  listInbox,
  listOutbox,
  uploadStatus,
  writeChunk,
} from './uploads.js';

ensureDirs();

function loadHostToken() {
  try {
    const existing = fs.readFileSync(HOST_TOKEN_FILE, 'utf8').trim();
    if (existing) return existing;
  } catch {
    // first run
  }
  const created = crypto.randomBytes(24).toString('hex');
  fs.writeFileSync(HOST_TOKEN_FILE, created, { mode: 0o600 });
  return created;
}

const HOST_TOKEN = (process.env.PHONEBRIDGE_HOST_KEY || '').trim() || loadHostToken();

const app = express();
app.disable('x-powered-by');
app.use(express.json({ limit: '2mb' }));
app.use(express.static(PUBLIC_DIR, { index: 'index.html' }));

const PROXY_HEADERS = [
  'x-forwarded-for',
  'x-real-ip',
  'forwarded',
  'x-forwarded-proto',
  'x-forwarded-host',
];

function isProxied(req) {
  return PROXY_HEADERS.some((name) => Boolean(req.headers[name]));
}

function isLoopback(req) {
  if (isProxied(req)) return false;
  const ip = req.socket.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

function requestHostToken(req) {
  const header = req.headers['x-host-token'];
  if (typeof header === 'string' && header) return header;
  if (req.query && typeof req.query.host === 'string' && req.query.host) {
    return req.query.host;
  }
  return '';
}

function matchesHostToken(value) {
  if (!value || !HOST_TOKEN) return false;
  const left = Buffer.from(String(value));
  const right = Buffer.from(HOST_TOKEN);
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

function isHostRequest(req) {
  if (isLoopback(req)) return true;
  return matchesHostToken(requestHostToken(req));
}

function clientIp(req) {
  const forwarded = req.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return req.socket.remoteAddress || '';
}

const PAIR_MAX_FAILURES = 20;
const PAIR_WINDOW_MS = 10 * 60 * 1000;
const pairFailures = new Map();

function pairAllowed(ip) {
  const entry = pairFailures.get(ip);
  if (!entry) return true;
  if (entry.reset <= Date.now()) {
    pairFailures.delete(ip);
    return true;
  }
  return entry.count < PAIR_MAX_FAILURES;
}

function recordPairFailure(ip) {
  const now = Date.now();
  const entry = pairFailures.get(ip);
  if (!entry || entry.reset <= now) {
    pairFailures.set(ip, { count: 1, reset: now + PAIR_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function auth(req, res, next) {
  const token = req.get('x-device-token') || req.query.token;
  if (token) {
    const device = verifyToken(token);
    if (device) {
      req.device = { ...device, host: false };
      req.sessionId = device.id;
      req.roomId = roomIdFor(device.id);
      return next();
    }
    if (!isHostRequest(req)) {
      return res.status(401).json({ error: 'Appareil non appairé' });
    }
  }
  if (isHostRequest(req)) {
    const requested = req.get('x-session-id') || req.query.session || '';
    req.device = { id: 'host', name: 'Cet ordinateur', host: true };
    req.sessionId = requested && getDevice(requested) ? requested : null;
    req.roomId = req.sessionId ? roomIdFor(req.sessionId) : null;
    return next();
  }
  return res.status(401).json({ error: 'Appareil non appairé' });
}

function hostOnly(req, res, next) {
  if (!isHostRequest(req)) {
    return res.status(403).json({ error: 'Réservé à l’ordinateur hôte' });
  }
  return next();
}

function ownsUpload(req, status) {
  return Boolean(req.device.host || (status && status.deviceId === req.device.id));
}

const VIRTUAL_IFACE = /vEthernet|WSL|Docker|VirtualBox|VMware|Hyper-V|Tailscale|ZeroTier|Bluetooth|Loopback/i;

function lanUrls() {
  const interfaces = os.networkInterfaces();
  const found = [];
  for (const [name, list] of Object.entries(interfaces)) {
    for (const net of list || []) {
      if (net.family !== 'IPv4' || net.internal) continue;
      found.push({ name, address: net.address });
    }
  }

  const score = (item) => {
    let value = 0;
    if (VIRTUAL_IFACE.test(item.name)) value -= 100;
    if (item.address.startsWith('169.254.')) value -= 50;
    if (/Wi-?Fi|WLAN|Wireless/i.test(item.name)) value += 30;
    if (/Ethernet|LAN/i.test(item.name)) value += 20;
    return value;
  };

  return found
    .sort((a, b) => score(b) - score(a))
    .map((item) => `http://${item.address}:${PORT}`);
}

function normalizeBase(value) {
  if (!value) return null;
  try {
    const url = new URL(String(value).trim());
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (!url.hostname) return null;
    if (url.username || url.password) return null;
    return url.origin;
  } catch {
    return null;
  }
}

function envPublicBase() {
  const candidates = [
    process.env.PHONEBRIDGE_PUBLIC_URL,
    process.env.PUBLIC_URL,
    process.env.APP_URL,
    process.env.RENDER_EXTERNAL_URL,
    process.env.RAILWAY_STATIC_URL,
    process.env.RAILWAY_PUBLIC_DOMAIN,
    process.env.FLY_APP_NAME ? `https://${process.env.FLY_APP_NAME}.fly.dev` : null,
  ];
  for (const candidate of candidates) {
    if (!candidate) continue;
    let value = String(candidate).trim();
    if (!value) continue;
    if (!/^https?:\/\//i.test(value)) value = `https://${value}`;
    const base = normalizeBase(value);
    if (base) return base;
  }
  return null;
}

let tunnelCache = { at: 0, urls: [] };

function tunnelTargetsPort(tunnel) {
  const addr = tunnel && tunnel.config && tunnel.config.addr;
  if (!addr) return false;
  try {
    const url = new URL(String(addr).includes('://') ? addr : `http://${addr}`);
    return Number(url.port || 80) === PORT;
  } catch {
    return false;
  }
}

async function detectTunnelUrls() {
  if (Date.now() - tunnelCache.at < 5000) return tunnelCache.urls;
  let urls = [];
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 700);
    const response = await fetch('http://127.0.0.1:4040/api/tunnels', {
      signal: controller.signal,
    });
    clearTimeout(timer);
    if (response.ok) {
      const data = await response.json();
      urls = (data.tunnels || [])
        .filter((tunnel) => tunnelTargetsPort(tunnel))
        .map((tunnel) => normalizeBase(tunnel.public_url))
        .filter((url) => url && url.startsWith('https://'));
    }
  } catch {
    // ngrok is not running or uses another port
  }
  tunnelCache = { at: Date.now(), urls };
  return urls;
}

async function pairingPayload(base) {
  const session = currentSession();
  const urls = lanUrls();
  const tunnels = await detectTunnelUrls();
  const envBase = envPublicBase();
  const bases = [...new Set([...(envBase ? [envBase] : []), ...tunnels, ...urls])];
  const localhost = `http://localhost:${PORT}`;
  const requested = normalizeBase(base);
  if (requested && !bases.includes(requested)) bases.unshift(requested);
  const primary = requested || envBase || tunnels[0] || bases[0] || localhost;
  const joinUrl = `${primary}/?pair=${session.token}`;
  const hostJoinUrl = `${primary}/?host=${HOST_TOKEN}`;
  let qr = null;
  try {
    qr = await QRCode.toDataURL(joinUrl, { margin: 1, width: 320 });
  } catch {
    // QR is optional; PIN still works
  }
  return {
    pin: session.pin,
    expiresAt: session.expiresAt,
    urls: bases,
    tunnels,
    primary,
    joinUrl,
    hostJoinUrl,
    qr,
  };
}

const INVITE_TTL_MS = 10 * 60 * 1000;
const invites = new Map();
const guestHits = new Map();
const GUEST_WINDOW_MS = 10 * 60 * 1000;
const GUEST_MAX_PER_WINDOW = 60;

function requestBase(req, desired) {
  const requested = normalizeBase(desired);
  if (requested) return requested;
  const origin = normalizeBase(req.get('origin'));
  if (origin) return origin;
  const proto = String(req.get('x-forwarded-proto') || req.protocol || 'http').split(',')[0].trim();
  const host = req.get('x-forwarded-host') || req.get('host');
  const fromHeaders = normalizeBase(`${proto}://${host}`);
  if (fromHeaders) return fromHeaders;
  return envPublicBase() || lanUrls()[0] || `http://localhost:${PORT}`;
}

function pruneInvites() {
  const now = Date.now();
  for (const [token, invite] of invites) {
    if (invite.expiresAt <= now) invites.delete(token);
  }
}

function findInvite({ token, pin } = {}) {
  pruneInvites();
  if (token) return invites.get(String(token)) || null;
  if (pin) {
    for (const invite of invites.values()) {
      if (invite.pin === String(pin)) return invite;
    }
  }
  return null;
}

function guestAllowed(ip) {
  const now = Date.now();
  const entry = guestHits.get(ip);
  if (!entry || entry.reset <= now) {
    guestHits.set(ip, { count: 1, reset: now + GUEST_WINDOW_MS });
    return true;
  }
  if (entry.count >= GUEST_MAX_PER_WINDOW) return false;
  entry.count += 1;
  return true;
}

async function invitePayload(req, invite) {
  const base = requestBase(req, invite.base);
  const joinUrl = `${base}/?join=${invite.token}`;
  let qr = null;
  try {
    qr = await QRCode.toDataURL(joinUrl, { margin: 1, width: 320 });
  } catch {
    // QR is optional; the link still works
  }
  return {
    pin: invite.pin,
    token: invite.token,
    joinUrl,
    qr,
    primary: base,
    urls: [base],
    expiresAt: new Date(invite.expiresAt).toISOString(),
  };
}

app.get('/api/health', (req, res) => res.json({ ok: true }));

app.get('/api/info', hostOnly, (req, res) => {
  res.json({
    inboxDir: INBOX_DIR,
    port: PORT,
    urls: lanUrls(),
    hostToken: isLoopback(req) ? HOST_TOKEN : undefined,
  });
});

app.get('/api/pairing-info', hostOnly, async (req, res) => {
  const base = req.query.base;
  if (base && !normalizeBase(base)) {
    return res.status(400).json({ error: 'Adresse publique invalide' });
  }
  res.json(await pairingPayload(base));
});

app.post('/api/pairing/refresh', hostOnly, async (req, res) => {
  const base = (req.body || {}).base;
  if (base && !normalizeBase(base)) {
    return res.status(400).json({ error: 'Adresse publique invalide' });
  }
  refreshSession();
  res.json(await pairingPayload(base));
});

app.post('/api/pair', (req, res) => {
  const ip = clientIp(req);
  if (!pairAllowed(ip)) {
    return res.status(429).json({ error: 'Trop de tentatives. Réessayez dans quelques minutes.' });
  }
  const { pin, pairToken, name, model } = req.body || {};
  if (!validatePairing({ pin, token: pairToken })) {
    recordPairFailure(ip);
    return res.status(401).json({ error: 'Code ou QR invalide ou expiré' });
  }
  pairFailures.delete(ip);
  const { device, token } = createDevice(name, { legacy: true, model });
  broadcast('devices', { devices: listDevices() });
  return res.json({ ...device, token });
});

app.post('/api/guest', (req, res) => {
  const ip = clientIp(req);
  if (!guestAllowed(ip)) {
    return res.status(429).json({ error: 'Trop de nouvelles sessions. Réessayez plus tard.' });
  }
  const { device, token } = createDevice((req.body || {}).name, {
    local: isLoopback(req),
    model: (req.body || {}).model,
  });
  broadcast('devices', { roomId: device.roomId, devices: listRoomMembers(device.roomId) }, { roomId: device.roomId });
  return res.json({ ...device, token });
});

app.post('/api/invite', auth, async (req, res) => {
  if (req.device.host) {
    return res.status(400).json({ error: 'Ouvrez l’interface appareil pour créer une connexion.' });
  }
  const base = (req.body || {}).base;
  if (base && !normalizeBase(base)) {
    return res.status(400).json({ error: 'Adresse publique invalide' });
  }
  pruneInvites();
  for (const [token, invite] of invites) {
    if (invite.ownerId === req.device.id) invites.delete(token);
  }
  const invite = {
    token: crypto.randomBytes(18).toString('hex'),
    pin: String(crypto.randomInt(0, 1_000_000)).padStart(6, '0'),
    ownerId: req.device.id,
    ownerName: req.device.name,
    roomId: req.roomId || req.device.id,
    base: normalizeBase(base) || null,
    createdAt: Date.now(),
    expiresAt: Date.now() + INVITE_TTL_MS,
  };
  invites.set(invite.token, invite);
  return res.json(await invitePayload(req, invite));
});

app.post('/api/invite/join', (req, res) => {
  const invite = findInvite({
    token: (req.body || {}).token || req.query.invite,
    pin: (req.body || {}).pin,
  });
  if (!invite) {
    return res.status(401).json({ error: 'Lien d’appairage invalide ou expiré' });
  }
  const token = req.get('x-device-token') || req.query.token;
  let device = token ? verifyToken(token) : null;
  let deviceToken = token;
  const previousRoom = device ? roomIdFor(device.id) : null;

  if (device) {
    const model = (req.body || {}).model;
    if (model) device = setDeviceModel(device.id, model) || device;
    device = setRoom(device.id, invite.roomId);
  } else {
    const created = createDevice((req.body || {}).name, {
      roomId: invite.roomId,
      local: isLoopback(req),
      model: (req.body || {}).model,
    });
    device = created.device;
    deviceToken = created.token;
  }

  if (previousRoom && previousRoom !== invite.roomId) {
    clearHistory(device.id);
    clearClipboard(device.id);
    broadcast(
      'history',
      { roomId: previousRoom },
      { roomId: previousRoom },
    );
    broadcast(
      'devices',
      { roomId: previousRoom, devices: listRoomMembers(previousRoom) },
      { roomId: previousRoom },
    );
  }
  broadcast(
    'devices',
    { roomId: invite.roomId, devices: listRoomMembers(invite.roomId) },
    { roomId: invite.roomId },
  );
  return res.json({ ...device, token: deviceToken });
});

app.post('/api/room/leave', auth, (req, res) => {
  if (req.device.host) {
    return res.status(400).json({ error: 'Action réservée à un appareil' });
  }
  const previousRoom = req.roomId;
  const device = leaveRoom(req.device.id);
  clearHistory(req.device.id);
  if (previousRoom && previousRoom !== req.device.id) {
    broadcast(
      'history',
      { roomId: previousRoom },
      { roomId: previousRoom },
    );
    broadcast(
      'devices',
      { roomId: previousRoom, devices: listRoomMembers(previousRoom) },
      { roomId: previousRoom },
    );
  }
  broadcast(
    'devices',
    { roomId: device.roomId, devices: listRoomMembers(device.roomId) },
    { roomId: device.roomId },
  );
  return res.json({ ok: true, device });
});

app.get('/api/me', auth, (req, res) => res.json(req.device));

app.post('/api/logout', auth, (req, res) => {
  if (req.device.host) {
    return res.status(400).json({ error: 'Action réservée à un téléphone' });
  }
  const roomId = req.roomId;
  revokeDevice(req.device.id);
  clearHistory(req.device.id);
  clearClipboard(req.device.id);
  closeDeviceSockets(req.device.id);
  if (roomId) {
    broadcast('history', { roomId }, { roomId });
    broadcast('devices', { roomId, devices: listRoomMembers(roomId) }, { roomId });
  } else {
    broadcast('devices', { devices: listDevices() });
  }
  return res.json({ ok: true });
});

app.get('/api/devices', auth, (req, res) => {
  if (req.device.host) return res.json(listDevices());
  return res.json(listRoomMembers(req.roomId));
});

app.patch('/api/devices/:id', auth, (req, res) => {
  const id = req.params.id;
  if (!req.device.host && req.device.id !== id) {
    return res.status(403).json({ error: 'Vous ne pouvez renommer que cet appareil' });
  }
  const body = req.body || {};
  let device = body.name ? renameDevice(id, body.name) : null;
  if (body.model) device = setDeviceModel(id, body.model) || device;
  if (!device) {
    return res.status(400).json({ error: 'Nom invalide ou appareil introuvable' });
  }
  const roomId = roomIdFor(id);
  if (roomId) {
    broadcast('devices', { roomId, devices: listRoomMembers(roomId) }, { roomId });
  }
  broadcast('devices', { devices: listDevices() });
  return res.json(device);
});

app.delete('/api/devices/:id', hostOnly, (req, res) => {
  const roomId = roomIdFor(req.params.id);
  const ok = revokeDevice(req.params.id);
  clearHistory(req.params.id);
  clearClipboard(req.params.id);
  closeDeviceSockets(req.params.id);
  if (roomId) {
    broadcast('history', { roomId }, { roomId });
    broadcast('devices', { roomId, devices: listRoomMembers(roomId) }, { roomId });
  } else {
    broadcast('devices', { devices: listDevices() });
  }
  res.json({ ok });
});

app.get('/api/history', auth, (req, res) => res.json(listHistory(200, req.sessionId)));

app.get('/api/clipboard', auth, (req, res) => res.json(getClipboard(req.roomId)));

app.post('/api/clipboard', auth, (req, res) => {
  if (!req.roomId) {
    return res.status(400).json({ error: 'Sélectionnez d’abord un appareil' });
  }
  const state = setClipboard(req.roomId, (req.body || {}).text, req.device.name);
  broadcast(
    'clipboard',
    { roomId: req.roomId, sessionId: req.sessionId, ...state },
    { roomId: req.roomId },
  );
  return res.json(state);
});

app.post('/api/upload/init', auth, (req, res) => {
  const { name, size, relativePath, direction, targetId } = req.body || {};
  const requested =
    direction === 'toPeer' ? 'toPeer' : direction === 'toPhone' ? 'toPhone' : 'toPC';

  let meta;
  if (req.device.host) {
    if (requested !== 'toPhone') {
      return res.status(400).json({ error: 'Sens de transfert invalide' });
    }
    if (!req.sessionId) {
      return res.status(400).json({ error: 'Sélectionnez un téléphone' });
    }
    const target = getDevice(req.sessionId);
    meta = {
      direction: 'toPhone',
      deviceId: 'host',
      deviceName: 'Cet ordinateur',
      sessionId: req.sessionId,
      targetDeviceId: req.sessionId,
      targetName: target ? target.name : null,
      roomId: req.roomId,
    };
  } else if (requested === 'toPeer') {
    const target = getDevice(targetId);
    if (!target) {
      return res.status(400).json({ error: 'Appareil cible introuvable' });
    }
    if (!sameRoom(req.device.id, target.id)) {
      return res.status(403).json({ error: 'Cet appareil n’est pas connecté à la session' });
    }
    meta = {
      direction: 'toPC',
      deviceId: req.device.id,
      deviceName: req.device.name,
      sessionId: target.id,
      targetDeviceId: target.id,
      targetName: target.name,
      roomId: req.roomId,
    };
  } else {
    if (requested !== 'toPC') {
      return res.status(400).json({ error: 'Sens de transfert invalide' });
    }
    meta = {
      direction: 'toPC',
      deviceId: req.device.id,
      deviceName: req.device.name,
      sessionId: req.device.id,
      targetDeviceId: 'host',
      targetName: 'Cet ordinateur',
      roomId: req.roomId,
    };
  }

  const session = initUpload({ name, size, relativePath, ...meta });
  return res.json(session);
});

app.put(
  '/api/upload/:id/:index',
  auth,
  express.raw({ type: '*/*', limit: '64mb' }),
  async (req, res) => {
    const status = uploadStatus(req.params.id);
    if (!status) return res.status(404).json({ error: 'Transfert inconnu' });
    if (!ownsUpload(req, status)) {
      return res.status(403).json({ error: 'Transfert d’une autre session' });
    }
    try {
      const result = await writeChunk(req.params.id, req.params.index, req.body);
      res.json(result);
    } catch (error) {
      res.status(error.status || 500).json({ error: error.message });
    }
  },
);

app.get('/api/upload/:id', auth, (req, res) => {
  const status = uploadStatus(req.params.id);
  if (!status) return res.status(404).json({ error: 'Transfert inconnu' });
  if (!ownsUpload(req, status)) {
    return res.status(403).json({ error: 'Transfert d’une autre session' });
  }
  return res.json(status);
});

app.delete('/api/upload/:id', auth, (req, res) => {
  const ok = cancelUpload(req.params.id, {
    sessionId: req.device.id,
    deviceId: req.device.id,
    host: req.device.host,
  });
  res.json({ ok });
});

app.post('/api/upload/:id/complete', auth, async (req, res) => {
  const status = uploadStatus(req.params.id);
  if (!status) return res.status(404).json({ error: 'Transfert inconnu' });
  if (!ownsUpload(req, status)) {
    return res.status(403).json({ error: 'Transfert d’une autre session' });
  }
  try {
    const result = await completeUpload(req.params.id);
    if (result.roomId) {
      broadcast('history', { roomId: result.roomId }, { roomId: result.roomId });
    } else {
      broadcast('history', { sessionId: result.sessionId }, { sessionId: result.sessionId });
    }
    if (result.direction === 'toPhone') {
      broadcast('outbox', { sessionId: result.sessionId }, { sessionId: result.sessionId });
    }
    broadcast('inbox', { sessionId: result.sessionId }, { sessionId: result.sessionId });
    res.json(result);
  } catch (error) {
    res.status(error.status || 500).json({ error: error.message, received: error.received });
  }
});

app.get('/api/outbox', auth, (req, res) => res.json(listOutbox(req.sessionId)));

app.get('/api/outbox/:id/download', auth, (req, res) => {
  const meta = getOutboxItem(req.params.id, req.sessionId);
  if (!meta) return res.status(404).json({ error: 'Fichier introuvable' });
  return res.download(meta.finalPath, meta.name);
});

app.delete('/api/outbox/:id', auth, (req, res) => {
  if (!req.device.host) return res.status(403).json({ error: 'Réservé à l’ordinateur' });
  const ok = deleteOutboxItem(req.params.id, req.sessionId);
  broadcast('outbox', { sessionId: req.sessionId });
  return res.json({ ok });
});

app.get('/api/inbox', auth, (req, res) => res.json(listInbox(req.sessionId)));

app.get('/api/inbox/:id/download', auth, (req, res) => {
  const meta = getInboxItem(req.params.id, req.sessionId);
  if (!meta) return res.status(404).json({ error: 'Fichier introuvable' });
  return res.download(meta.finalPath, meta.name);
});

app.delete('/api/inbox/:id', auth, (req, res) => {
  const targetId = req.device.host ? req.sessionId : req.device.id;
  if (!targetId) return res.status(400).json({ error: 'Sélectionnez un appareil' });
  const ok = deleteInboxItem(req.params.id, targetId);
  broadcast('inbox', { sessionId: targetId }, { sessionId: targetId });
  return res.json({ ok });
});

app.use((error, req, res, next) => {
  if (res.headersSent) return next(error);
  res.status(500).json({ error: 'Erreur serveur' });
});

const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

function broadcast(event, data, options = {}) {
  const message = JSON.stringify({ event, data });
  for (const client of wss.clients) {
    if (client.readyState !== 1) continue;
    if (options.roomId && !client.isHost && client.roomId !== options.roomId) {
      continue;
    }
    if (options.sessionId && !client.isHost && client.sessionId !== options.sessionId) {
      continue;
    }
    client.send(message);
  }
}

function closeDeviceSockets(id) {
  for (const client of wss.clients) {
    if (!client.isHost && client.sessionId === id) {
      try {
        client.close(4001, 'revoked');
      } catch {
        // ignore
      }
    }
  }
}

wss.on('connection', (socket, req) => {
  const url = new URL(req.url, 'http://localhost');
  const hostToken = url.searchParams.get('host') || req.headers['x-host-token'] || '';
  const loopback = isLoopback(req);
  const token = url.searchParams.get('token');
  const device = token ? verifyToken(token) : null;
  const host = !device && (loopback || matchesHostToken(hostToken));
  if (!host && !device) {
    socket.close(4001, 'unauthorized');
    return;
  }
  socket.isHost = host;
  socket.sessionId = device ? device.id : null;
  socket.roomId = device ? roomIdFor(device.id) : null;
  socket.send(JSON.stringify({ event: 'hello', data: { ok: true } }));
});

server.listen(PORT, '0.0.0.0', () => {
  console.log('PhoneBridge est démarré.');
  console.log(`Ordinateur : http://localhost:${PORT}`);
  for (const url of lanUrls()) {
    console.log(`Téléphone  : ${url}`);
  }
  const publicUrl = envPublicBase();
  if (publicUrl) {
    console.log(`Public     : ${publicUrl}`);
    if (process.env.PHONEBRIDGE_HOST_KEY) {
      console.log(`Hôte       : ${publicUrl}/?host=<valeur de PHONEBRIDGE_HOST_KEY>`);
    } else {
      console.warn('Définissez PHONEBRIDGE_HOST_KEY pour un accès hôte distant fiable.');
    }
  }
});
