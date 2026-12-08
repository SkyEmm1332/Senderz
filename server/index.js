import fs from 'node:fs';
import { createServer } from 'node:http';
import path from 'node:path';
import { createApp } from './app.js';
import { HOST, OUTBOX_DIR, PORT, TEMP_DIR, ensureDirs } from './config.js';
import { closeEvents } from './events.js';
import { lanUrls } from './network.js';

ensureDirs();

for (const entry of fs.readdirSync(TEMP_DIR)) {
  if (entry.endsWith('.part')) {
    try {
      fs.unlinkSync(path.join(TEMP_DIR, entry));
    } catch {
      // ignore
    }
  }
}

const server = createServer(createApp());

server.listen(PORT, HOST, () => {
  console.log(`Senderz démarré sur le port ${PORT}`);
  console.log(`Ordinateur : http://localhost:${PORT}`);
  for (const url of lanUrls(PORT)) console.log(`Téléphone  : ${url}`);
  console.log(`Stockage   : ${OUTBOX_DIR}`);
});

function shutdown() {
  closeEvents();
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
