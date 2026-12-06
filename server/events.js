const clients = new Set();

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
}

export function closeEvents() {
  for (const client of clients) {
    clearInterval(client.heartbeat);
    client.res.end();
  }
  clients.clear();
}
