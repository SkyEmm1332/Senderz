import { ROOM_CLOSE_ROTATION_DELAY_MS } from './config.js';
import { rotateInvite } from './rooms.js';

const clients = new Set();
const recentTransfers = new Map();
const roomCloseTimers = new Map();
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

function hasRoomClient(roomId) {
  for (const client of clients) {
    if (client.roomId === roomId) return true;
  }
  return false;
}

function cancelRoomCloseRotation(roomId) {
  const timer = roomCloseTimers.get(roomId);
  if (!timer) return;
  clearTimeout(timer);
  roomCloseTimers.delete(roomId);
}

function scheduleRoomCloseRotation(roomId) {
  if (shuttingDown || roomCloseTimers.has(roomId)) return;
  const timer = setTimeout(() => {
    roomCloseTimers.delete(roomId);
    if (shuttingDown || hasRoomClient(roomId)) return;
    rotateInvite(roomId);
  }, ROOM_CLOSE_ROTATION_DELAY_MS);
  timer.unref?.();
  roomCloseTimers.set(roomId, timer);
}

export function addEventClient(req, res, actor) {
  const { roomId } = actor;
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

  const client = { res, heartbeat, roomId, deviceId: actor.device.id };
  clients.add(client);
  cancelRoomCloseRotation(roomId);

  pruneRecentTransfers();
  for (const entry of recentTransfers.values()) {
    if (entry.roomId === roomId) writeEvent(client, 'transfer', entry.transfer);
  }

  res.on('close', () => {
    clearInterval(heartbeat);
    clients.delete(client);
    if (!hasRoomClient(roomId)) scheduleRoomCloseRotation(roomId);
  });
}

export function sendToDevice(roomId, deviceId, event, data) {
  let delivered = false;
  for (const client of [...clients]) {
    if (client.roomId !== roomId || client.deviceId !== deviceId) continue;
    if (writeEvent(client, event, data)) delivered = true;
  }
  return delivered;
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
  for (const timer of roomCloseTimers.values()) clearTimeout(timer);
  roomCloseTimers.clear();
  for (const client of clients) {
    clearInterval(client.heartbeat);
    client.res.end();
  }
  clients.clear();
  recentTransfers.clear();
}
