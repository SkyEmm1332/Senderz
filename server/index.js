import fs from 'node:fs';
import { createServer } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import path from 'node:path';
import { createApp } from './app.js';
import { HOST, HTTPS_PORT, OUTBOX_DIR, PORT, TEMP_DIR, ensureDirs } from './config.js';
import { closeEvents } from './events.js';
import { lanUrls } from './network.js';
import { ensureTlsMaterial } from './tls.js';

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

const app = createApp();
const server = createServer(app);

server.listen(PORT, HOST, () => {
  console.log(`Senderz démarré sur le port ${PORT}`);
  console.log(`Ordinateur : http://localhost:${PORT}`);
  for (const url of lanUrls(PORT)) console.log(`Téléphone  : ${url}`);
  console.log(`Stockage   : ${OUTBOX_DIR}`);
});

let httpsServer = null;
try {
  const tls = ensureTlsMaterial();
  httpsServer = createHttpsServer({ key: tls.key, cert: tls.cert }, app);
  httpsServer.on('error', (error) => {
    console.error(`HTTPS indisponible sur le port ${HTTPS_PORT} : ${error.message}`);
  });
  httpsServer.listen(HTTPS_PORT, HOST, () => {
    console.log(`Caméra directe (HTTPS) : https://localhost:${HTTPS_PORT}`);
    for (const url of lanUrls(HTTPS_PORT)) {
      console.log(`Téléphone (caméra HTTPS) : ${url.replace(/^http:/, 'https:')}`);
    }
    for (const url of lanUrls(PORT)) {
      console.log(`Certificat optionnel (sans avertissement) : ${url}/ca.crt`);
    }
  });
} catch (error) {
  console.error(`HTTPS non démarré : ${error.message}`);
}

function shutdown() {
  closeEvents();
  const servers = [server, httpsServer].filter(Boolean);
  let remaining = servers.length;
  for (const item of servers) {
    item.close(() => {
      remaining -= 1;
      if (remaining === 0) process.exit(0);
    });
  }
  setTimeout(() => process.exit(1), 5000).unref();
}

process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
