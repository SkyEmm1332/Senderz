import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'senderz-test-'));
process.env.SENDERZ_DATA = path.join(tmp, 'data');
process.env.SENDERZ_INBOX = path.join(tmp, 'inbox');
process.env.SENDERZ_PUBLIC_URL = 'http://127.0.0.1:4790';

const { INBOX_DIR } = await import('../server/config.js');
const { createApp } = await import('../server/app.js');

const server = createServer(createApp());
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(tmp, { recursive: true, force: true });
});

async function json(pathname, options = {}) {
  const response = await fetch(`${base}${pathname}`, options);
  const data = await response.json();
  return { response, data };
}

function authHeaders(token, extra = {}) {
  return { Authorization: `Bearer ${token}`, ...extra };
}

test('appairage puis transfert téléphone vers PC', async (t) => {
  const health = await json('/api/health');
  assert.equal(health.response.status, 200);
  assert.equal(health.data.name, 'Senderz');

  const session = await json('/api/session');
  assert.equal(session.data.role, 'host');

  const info = await json('/api/info');
  assert.equal(info.data.localAutoSave, true);

  const remoteSession = await json('/api/session', {
    headers: { 'x-forwarded-for': '203.0.113.10' },
  });
  assert.equal(remoteSession.data.role, 'host');

  const proxiedInfo = await json('/api/info', {
    headers: { 'x-forwarded-for': '203.0.113.10' },
  });
  assert.equal(proxiedInfo.response.status, 200);
  assert.equal(proxiedInfo.data.localAutoSave, true);

  const invite = await json('/api/invite', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(invite.response.status, 200);
  assert.match(invite.data.code, /^\d{6}$/);
  assert.match(invite.data.joinUrl, /\?pair=[a-z0-9]{33,}$/);

  const pair = await json('/api/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: invite.data.code,
      name: 'Pixel de test',
      model: 'Pixel 8',
    }),
  });
  assert.equal(pair.response.status, 201);
  assert.ok(pair.data.token);
  assert.equal(pair.data.device.name, 'Pixel de test');

  const deviceToken = pair.data.token;
  const deviceId = pair.data.device.id;

  const deviceDevices = await json('/api/devices', { headers: authHeaders(deviceToken) });
  assert.equal(deviceDevices.response.status, 200);
  assert.ok(deviceDevices.data.devices.some((device) => device.id === deviceId));
  assert.ok(deviceDevices.data.devices.some((device) => device.isHost && device.name === 'Ordinateur'));

  const upload = await fetch(`${base}/api/files?name=bonjour.txt`, {
    method: 'POST',
    headers: authHeaders(deviceToken, { 'Content-Type': 'application/octet-stream' }),
    body: Buffer.from('bonjour depuis le telephone'),
  });
  const uploaded = await upload.json();
  assert.equal(upload.status, 201);
  assert.ok(uploaded.file.path.startsWith(INBOX_DIR));
  assert.equal(await readFile(uploaded.file.path, 'utf8'), 'bonjour depuis le telephone');

  const hostFiles = await json('/api/files');
  assert.equal(hostFiles.data.files.length, 1);
  assert.equal(hostFiles.data.files[0].name, 'bonjour.txt');

  const deviceFiles = await json('/api/files', { headers: authHeaders(deviceToken) });
  assert.equal(deviceFiles.data.files.length, 0);
  assert.equal(deviceFiles.data.history.length, 1);
  assert.equal(deviceFiles.data.history[0].name, 'bonjour.txt');

  const toPhone = await fetch(`${base}/api/files?name=depuis-pc.txt&target=${deviceId}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('fichier du PC'),
  });
  const sent = await toPhone.json();
  assert.equal(toPhone.status, 201);

  const deviceFilesAgain = await json('/api/files', { headers: authHeaders(deviceToken) });
  assert.equal(deviceFilesAgain.data.files.length, 1);
  assert.equal(deviceFilesAgain.data.files[0].name, 'depuis-pc.txt');

  const download = await fetch(
    `${base}/api/files/${sent.file.id}/download?token=${encodeURIComponent(deviceToken)}`,
  );
  assert.equal(download.status, 200);
  assert.equal(await download.text(), 'fichier du PC');

  const forbidden = await fetch(
    `${base}/api/files/${uploaded.file.id}/download?token=${encodeURIComponent(deviceToken)}`,
  );
  assert.equal(forbidden.status, 404);

  t.diagnostic(`réception: ${uploaded.file.path}`);
});

test('la progression de transfert est diffusée au destinataire', async () => {
  const hostHeaders = { 'x-senderz-device': 'progression-host' };
  const invite = await json('/api/invite', {
    method: 'POST',
    headers: { ...hostHeaders, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const pair = await json('/api/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: invite.data.code, name: 'Téléphone progression', model: 'Test' }),
  });

  const controller = new AbortController();
  const events = await fetch(
    `${base}/api/events?token=${encodeURIComponent(pair.data.token)}&device=progression-device`,
    { signal: controller.signal },
  );
  assert.equal(events.status, 200);
  const reader = events.body.getReader();

  const transferEvent = (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop();
      for (const block of blocks) {
        if (!block.startsWith('event: transfer')) continue;
        const data = block
          .split('\n')
          .find((line) => line.startsWith('data: '))
          ?.slice(6);
        if (!data) continue;
        const transfer = JSON.parse(data);
        if (transfer.direction === 'toPhone' && transfer.status === 'done') return transfer;
      }
    }
    throw new Error('Événement de progression manquant');
  })();

  const upload = await fetch(
    `${base}/api/files?name=progress.txt&target=${pair.data.device.id}`,
    {
      method: 'POST',
      headers: { ...hostHeaders, 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('progression de réception'),
    },
  );
  assert.equal(upload.status, 201);

  const transfer = await transferEvent;
  controller.abort();
  assert.equal(transfer.name, 'progress.txt');
  assert.equal(transfer.status, 'done');
  assert.equal(transfer.percent, 100);
});

test('le destinataire reçoit l’état récent après une connexion tardive', async () => {
  const hostHeaders = { 'x-senderz-device': 'late-progress-host' };
  const invite = await json('/api/invite', {
    method: 'POST',
    headers: { ...hostHeaders, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const pair = await json('/api/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code: invite.data.code,
      name: 'Téléphone tardif',
      model: 'Test',
    }),
  });

  const upload = await fetch(`${base}/api/files?name=late.txt`, {
    method: 'POST',
    headers: authHeaders(pair.data.token, { 'Content-Type': 'application/octet-stream' }),
    body: Buffer.from('progression déjà terminée'),
  });
  assert.equal(upload.status, 201);

  const controller = new AbortController();
  const events = await fetch(`${base}/api/events?device=late-progress-host`, {
    signal: controller.signal,
  });
  assert.equal(events.status, 200);
  const reader = events.body.getReader();

  const transferEvent = (async () => {
    const decoder = new TextDecoder();
    let buffer = '';
    const deadline = Date.now() + 5000;
    while (Date.now() < deadline) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split('\n\n');
      buffer = blocks.pop();
      for (const block of blocks) {
        if (!block.startsWith('event: transfer')) continue;
        const data = block
          .split('\n')
          .find((line) => line.startsWith('data: '))
          ?.slice(6);
        if (!data) continue;
        const transfer = JSON.parse(data);
        if (transfer.direction === 'toPc' && transfer.status === 'done') return transfer;
      }
    }
    throw new Error('Événement de transfert récent manquant');
  })();

  const transfer = await transferEvent;
  controller.abort();
  assert.equal(transfer.name, 'late.txt');
  assert.equal(transfer.percent, 100);
});

test('le téléchargement commence avant la fin de l’envoi', async () => {
  const hostHeaders = { 'x-senderz-device': 'live-download-host' };
  const invite = await json('/api/invite', {
    method: 'POST',
    headers: { ...hostHeaders, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const pair = await json('/api/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: invite.data.code, name: 'Téléphone direct', model: 'Test' }),
  });

  const controller = new AbortController();
  const events = await fetch(`${base}/api/events?device=live-download-host`, {
    signal: controller.signal,
  });
  const reader = events.body.getReader();
  const size = 1024 * 1024;
  const chunk = 32 * 1024;
  let uploadFinished = false;

  const upload = new Promise((resolve, reject) => {
    const req = httpRequest(
      `${base}/api/files?name=direct.bin`,
      {
        method: 'POST',
        headers: authHeaders(pair.data.token, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(size),
        }),
      },
      (response) => {
        response.resume();
        response.on('end', () => {
          uploadFinished = true;
          resolve(response.statusCode);
        });
      },
    );
    req.on('error', reject);
    let sent = 0;
    const timer = setInterval(() => {
      if (sent >= size) {
        clearInterval(timer);
        req.end();
        return;
      }
      req.write(Buffer.alloc(Math.min(chunk, size - sent), 3));
      sent += chunk;
    }, 20);
  });

  let transferId = null;
  const decoder = new TextDecoder();
  let buffer = '';
  const deadline = Date.now() + 5000;
  while (!transferId && Date.now() < deadline) {
    const { value } = await reader.read();
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop();
    for (const block of blocks) {
      if (!block.startsWith('event: transfer')) continue;
      const data = block
        .split('\n')
        .find((line) => line.startsWith('data: '))
        ?.slice(6);
      if (!data) continue;
      const transfer = JSON.parse(data);
      if (transfer.direction === 'toPc' && transfer.fileId) transferId = transfer.fileId;
    }
  }
  assert.ok(transferId, 'identifiant du transfert attendu');
  assert.equal(uploadFinished, false);

  const download = await fetch(
    `${base}/api/files/${encodeURIComponent(transferId)}/download?device=live-download-host`,
  );
  assert.equal(download.status, 200);
  assert.equal(Number(download.headers.get('content-length')), size);
  const downloadReader = download.body.getReader();
  const first = await downloadReader.read();
  assert.ok(first.value?.length > 0);
  assert.equal(uploadFinished, false, 'les premiers octets arrivent avant la fin de l’envoi');

  let received = first.value.length;
  while (true) {
    const { value, done } = await downloadReader.read();
    if (done) break;
    received += value.length;
  }
  assert.equal(received, size);
  assert.equal(await upload, 201);
  controller.abort();
});

test('le téléphone peut télécharger pendant que l’ordinateur envoie', async () => {
  const hostHeaders = { 'x-senderz-device': 'live-device-host' };
  const invite = await json('/api/invite', {
    method: 'POST',
    headers: { ...hostHeaders, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const pair = await json('/api/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: invite.data.code, name: 'Téléphone direct', model: 'Test' }),
  });

  const controller = new AbortController();
  const events = await fetch(`${base}/api/events?device=live-device-host`, {
    signal: controller.signal,
  });
  const reader = events.body.getReader();
  const size = 1024 * 1024;
  const chunk = 32 * 1024;
  let uploadFinished = false;

  const upload = new Promise((resolve, reject) => {
    const req = httpRequest(
      `${base}/api/files?name=vers-telephone.bin&target=${encodeURIComponent(pair.data.device.id)}`,
      {
        method: 'POST',
        headers: {
          ...hostHeaders,
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(size),
        },
      },
      (response) => {
        response.resume();
        response.on('end', () => {
          uploadFinished = true;
          resolve(response.statusCode);
        });
      },
    );
    req.on('error', reject);
    let sent = 0;
    const timer = setInterval(() => {
      if (sent >= size) {
        clearInterval(timer);
        req.end();
        return;
      }
      req.write(Buffer.alloc(Math.min(chunk, size - sent), 5));
      sent += chunk;
    }, 20);
  });

  let transferId = null;
  const decoder = new TextDecoder();
  let buffer = '';
  const deadline = Date.now() + 5000;
  while (!transferId && Date.now() < deadline) {
    const { value } = await reader.read();
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop();
    for (const block of blocks) {
      if (!block.startsWith('event: transfer')) continue;
      const data = block
        .split('\n')
        .find((line) => line.startsWith('data: '))
        ?.slice(6);
      if (!data) continue;
      const transfer = JSON.parse(data);
      if (transfer.direction === 'toPhone' && transfer.fileId) transferId = transfer.fileId;
    }
  }
  assert.ok(transferId, 'identifiant du transfert attendu');
  assert.equal(uploadFinished, false);

  const download = await fetch(
    `${base}/api/files/${encodeURIComponent(transferId)}/download?token=${encodeURIComponent(pair.data.token)}`,
  );
  assert.equal(download.status, 200);
  assert.equal(Number(download.headers.get('content-length')), size);
  const downloadReader = download.body.getReader();
  const first = await downloadReader.read();
  assert.ok(first.value?.length > 0);
  assert.equal(uploadFinished, false, 'le téléphone reçoit des octets avant la fin de l’envoi');

  let received = first.value.length;
  while (true) {
    const { value, done } = await downloadReader.read();
    if (done) break;
    received += value.length;
  }
  assert.equal(received, size);
  assert.equal(await upload, 201);
  controller.abort();
});

test('les noms dangereux restent dans le dossier de réception', async () => {
  const invite = await json('/api/invite', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const pair = await json('/api/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: invite.data.code, name: 'Téléphone test', model: 'Android' }),
  });

  const response = await fetch(
    `${base}/api/files?name=${encodeURIComponent('..\\..\\evil.txt')}`,
    {
      method: 'POST',
      headers: authHeaders(pair.data.token, { 'Content-Type': 'application/octet-stream' }),
      body: Buffer.from('contenu'),
    },
  );
  const data = await response.json();
  assert.equal(response.status, 201);
  const relative = path.relative(INBOX_DIR, data.file.path);
  assert.ok(!relative.startsWith('..'));
  assert.equal(path.basename(data.file.path), 'evil.txt');
});

test('tout appareil sans jeton est considéré comme hôte', async () => {
  const session = await json('/api/session', {
    headers: { 'x-forwarded-for': '203.0.113.20' },
  });
  assert.equal(session.data.role, 'host');

  const response = await fetch(`${base}/api/files?name=vers-telephone.txt`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'x-forwarded-for': '203.0.113.20',
    },
    body: Buffer.from('depuis un nouvel hôte'),
  });
  const data = await response.json();
  assert.equal(response.status, 201);
  assert.equal(data.file.direction, 'toPhone');
});

test('chaque appareil a un code propre et son propre espace', async () => {
  const alphaHeaders = { 'x-senderz-device': 'appareil-alpha' };
  const betaHeaders = { 'x-senderz-device': 'appareil-beta' };

  const alpha = await json('/api/invite', {
    method: 'POST',
    headers: { ...alphaHeaders, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const alphaAgain = await json('/api/invite', {
    method: 'POST',
    headers: { ...alphaHeaders, 'Content-Type': 'application/json' },
    body: '{}',
  });
  const beta = await json('/api/invite', {
    method: 'POST',
    headers: { ...betaHeaders, 'Content-Type': 'application/json' },
    body: '{}',
  });

  assert.match(alpha.data.code, /^\d{6}$/);
  assert.equal(alpha.data.code, alphaAgain.data.code);
  assert.notEqual(alpha.data.code, beta.data.code);

  const pair = await json('/api/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: alpha.data.code, name: 'Alpha Phone', model: 'Test' }),
  });
  assert.equal(pair.response.status, 201);

  const alphaDevices = await json('/api/devices', { headers: alphaHeaders });
  const betaDevices = await json('/api/devices', { headers: betaHeaders });
  assert.ok(alphaDevices.data.devices.some((device) => device.name === 'Alpha Phone'));
  assert.ok(!betaDevices.data.devices.some((device) => device.name === 'Alpha Phone'));

  const upload = await fetch(`${base}/api/files?name=alpha.txt`, {
    method: 'POST',
    headers: authHeaders(pair.data.token, { 'Content-Type': 'application/octet-stream' }),
    body: Buffer.from('alpha room'),
  });
  assert.equal(upload.status, 201);

  const alphaFiles = await json('/api/files', { headers: alphaHeaders });
  const betaFiles = await json('/api/files', { headers: betaHeaders });
  assert.equal(alphaFiles.data.files.length, 1);
  assert.equal(betaFiles.data.files.length, 0);

  const wrongTarget = await fetch(`${base}/api/files?name=interdit.txt&target=${pair.data.device.id}`, {
    method: 'POST',
    headers: { ...betaHeaders, 'Content-Type': 'application/octet-stream' },
    body: Buffer.from('interdit'),
  });
  assert.equal(wrongTarget.status, 400);

  const revoke = await fetch(`${base}/api/devices/${pair.data.device.id}`, {
    method: 'DELETE',
    headers: alphaHeaders,
  });
  assert.equal(revoke.status, 204);

  const revokedSession = await json('/api/session', {
    headers: authHeaders(pair.data.token),
  });
  assert.equal(revokedSession.response.status, 401);

  const revokedFiles = await fetch(`${base}/api/files`, {
    headers: authHeaders(pair.data.token),
  });
  assert.equal(revokedFiles.status, 401);
});

test('un appareil peut quitter sa connexion et disparaît de l’hôte', async () => {
  const invite = await json('/api/invite', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const pair = await json('/api/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: invite.data.code, name: 'Téléphone mobile', model: 'iPhone' }),
  });
  assert.equal(pair.response.status, 201);

  const devicesBefore = await json('/api/devices');
  assert.ok(devicesBefore.data.devices.some((device) => device.id === pair.data.device.id));

  const leave = await fetch(`${base}/api/session`, {
    method: 'DELETE',
    headers: authHeaders(pair.data.token),
  });
  assert.equal(leave.status, 204);

  const devicesAfter = await json('/api/devices');
  assert.ok(!devicesAfter.data.devices.some((device) => device.id === pair.data.device.id));

  const sessionAfter = await json('/api/session', {
    headers: authHeaders(pair.data.token),
  });
  assert.equal(sessionAfter.response.status, 401);
});

test('l’hôte ne peut pas envoyer sans appareil appairé', async () => {
  const response = await fetch(`${base}/api/files?name=perdu.txt`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/octet-stream',
      'x-senderz-device': 'hote-sans-appareil',
    },
    body: Buffer.from('personne ne le recevra'),
  });
  const data = await response.json();
  assert.equal(response.status, 400);
  assert.equal(data.error, 'Aucun appareil appairé');
});

test('un code d’appairage invalide est refusé', async () => {
  const invite = await json('/api/invite', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  const wrongCode = invite.data.code === '000000' ? '000001' : '000000';
  const response = await fetch(`${base}/api/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: wrongCode, name: 'Intrus', model: 'Android' }),
  });
  assert.equal(response.status, 401);
});
