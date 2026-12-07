import { HOST_CLOSE_ROTATION_DELAY_MS } from './config.js';
import { listDevices } from './devices.js';
import { rotateInvite } from './rooms.js';

const clients = new Set();
const recentTransfers = new Map();
const hostCloseTimers = new Map();
const RECENT_TRANSFER_TTL_MS = 8000;
const MAX_RECENT_TRANSFERS = 200;
let shuttingDown = false;

function pruneRecentTransfers(now = Date.now()) {
  for (const [id, entry] of recentTransfers) {
    if (now - entry.updatedAt > RECENT_TRANSFER_TTL_MS) recentTransfers.delete(id);
  }
  while (recentTransfers.size > MAX_RECENT_TRANSFERS) {
    recentTransfers.delete(recentTransfers.keys().next().value);
  }
}

function writeEvent(client, event, data) {
  const payload = `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
  try {
    client.res.write(payload);
    return true;
  } catch {
    clearInterval(client.heartbeat);
    clients.delete(client);
    return false;
  }
}

function broadcast(event, data, roomId = null) {
  for (const client of [...clients]) {
    if (roomId && client.roomId !== roomId) continue;
    writeEvent(client, event, data);
  }
}

function hasHostClient(roomId) {
  for (const client of clients) {
    if (client.role === 'host' && client.roomId === roomId) return true;
  }
  return false;
}

function cancelHostCloseRotation(roomId) {
  const timer = hostCloseTimers.get(roomId);
  if (!timer) return;
  clearTimeout(timer);
  hostCloseTimers.delete(roomId);
}

function scheduleHostCloseRotation(roomId) {
  if (shuttingDown || hostCloseTimers.has(roomId)) return;
  const timer = setTimeout(() => {
    hostCloseTimers.delete(roomId);
    if (shuttingDown || hasHostClient(roomId)) return;
    if (listDevices(roomId).length > 0) return;
    rotateInvite(roomId);
    broadcastRefresh('invite', roomId);
  }, HOST_CLOSE_ROTATION_DELAY_MS);
  timer.unref?.();
  hostCloseTimers.set(roomId, timer);
}

export function addEventClient(req, res, actor) {
  const { roomId, role } = actor;
  res.status(200);
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache, no-transform');
  res.setHeader('Connection', 'keep-alive');
  res.setHeader('X-Accel-Buffering', 'no');
  res.flushHeaders();
  res.write('retry: 3000\n\n');

  const heartbeat = setInterval(() => {
    res.write(': ping\n\n');
  }, 25_000);

  const client = { res, heartbeat, roomId, role };
  clients.add(client);
  if (role === 'host') cancelHostCloseRotation(roomId);

  pruneRecentTransfers();
  for (const entry of recentTransfers.values()) {
    if (entry.roomId === roomId) writeEvent(client, 'transfer', entry.transfer);
  }

  req.on('close', () => {
    clearInterval(heartbeat);
    clients.delete(client);
    if (role === 'host' && !hasHostClient(roomId)) scheduleHostCloseRotation(roomId);
  });
}

export function broadcastRefresh(reason = 'change', roomId = null) {
  broadcast('refresh', { reason }, roomId);
}

export function broadcastTransfer(roomId, transfer) {
  broadcast('transfer', transfer, roomId);
  if (!transfer || !transfer.id) return;
  recentTransfers.set(transfer.id, { roomId, transfer, updatedAt: Date.now() });
  pruneRecentTransfers();
}

export function closeEvents() {
  shuttingDown = true;
  for (const timer of hostCloseTimers.values()) clearTimeout(timer);
  hostCloseTimers.clear();
  for (const client of clients) {
    clearInterval(client.heartbeat);
    client.res.end();
  }
  clients.clear();
  recentTransfers.clear();
}
