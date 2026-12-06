const clients = new Set();
const recentTransfers = new Map();
const RECENT_TRANSFER_TTL_MS = 8000;
const MAX_RECENT_TRANSFERS = 200;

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

export function addEventClient(req, res, roomId) {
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

  const client = { res, heartbeat, roomId };
  clients.add(client);

  pruneRecentTransfers();
  for (const entry of recentTransfers.values()) {
    if (entry.roomId === roomId) writeEvent(client, 'transfer', entry.transfer);
  }

  req.on('close', () => {
    clearInterval(heartbeat);
    clients.delete(client);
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
  for (const client of clients) {
    clearInterval(client.heartbeat);
    client.res.end();
  }
  clients.clear();
  recentTransfers.clear();
}
