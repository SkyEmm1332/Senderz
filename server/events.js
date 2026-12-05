const clients = new Set();

export function addEventClient(req, res) {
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

  const client = { res, heartbeat };
  clients.add(client);

  req.on('close', () => {
    clearInterval(heartbeat);
    clients.delete(client);
  });
}

export function broadcastRefresh(reason = 'change') {
  const payload = `event: refresh\ndata: ${JSON.stringify({ reason })}\n\n`;
  for (const client of [...clients]) {
    try {
      client.res.write(payload);
    } catch {
      clearInterval(client.heartbeat);
      clients.delete(client);
    }
  }
}

export function closeEvents() {
  for (const client of clients) {
    clearInterval(client.heartbeat);
    client.res.end();
  }
  clients.clear();
}
