import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer, request as httpRequest } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'senderz-test-'));
process.env.SENDERZ_DATA = path.join(tmp, 'data');
process.env.SENDERZ_PUBLIC_URL = 'http://127.0.0.1:4790';

const { OUTBOX_DIR } = await import('../server/config.js');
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

async function register(name, model = 'Test') {
  const result = await json('/api/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, model }),
  });
  assert.equal(result.response.status, 201);
  return result.data;
}

async function invite(token) {
  return json('/api/invite', {
    method: 'POST',
    headers: authHeaders(token, { 'Content-Type': 'application/json' }),
    body: '{}',
  });
}

async function pairDevice(code, name, model = 'Test') {
  const result = await json('/api/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code, name, model }),
  });
  assert.equal(result.response.status, 201);
  return result.data;
}

async function listDevices(token) {
  return json('/api/devices', { headers: authHeaders(token) });
}

async function listFiles(token) {
  return json('/api/files', { headers: authHeaders(token) });
}

async function upload(token, name, body, target = '') {
  const params = new URLSearchParams({ name });
  if (target) params.set('target', target);
  const response = await fetch(`${base}/api/files?${params.toString()}`, {
    method: 'POST',
    headers: authHeaders(token, { 'Content-Type': 'application/octet-stream' }),
    body: Buffer.from(body),
  });
  const data = await response.json();
  return { response, data };
}

function openEvents(token) {
  const controller = new AbortController();
  const ready = fetch(`${base}/api/events?token=${encodeURIComponent(token)}`, {
    signal: controller.signal,
  }).then((response) => {
    assert.equal(response.status, 200);
    return response.body.getReader();
  });
  return { controller, ready };
}

async function nextTransfer(reader, predicate, timeout = 5000) {
  const decoder = new TextDecoder();
  let buffer = '';
  const deadline = Date.now() + timeout;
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
      if (predicate(transfer)) return transfer;
    }
  }
  throw new Error('Événement de transfert manquant');
}

test('un appareil crée un espace et obtient un code', async () => {
  const health = await json('/api/health');
  assert.equal(health.response.status, 200);
  assert.equal(health.data.name, 'Senderz');

  const anonymous = await json('/api/session');
  assert.equal(anonymous.response.status, 401);

  const created = await register('Mon téléphone', 'iPhone');
  assert.ok(created.token);
  assert.equal(created.device.name, 'Mon téléphone');
  assert.match(created.room.code, /^\d{6}$/);

  const session = await json('/api/session', { headers: authHeaders(created.token) });
  assert.equal(session.response.status, 200);
  assert.equal(session.data.device.id, created.device.id);

  const createdInvite = await invite(created.token);
  assert.equal(createdInvite.response.status, 200);
  assert.match(createdInvite.data.code, /^\d{6}$/);
  assert.match(createdInvite.data.joinUrl, /\?pair=[a-z0-9]{33,}$/);
});

test('deux appareils partagent le même espace et le même écran', async () => {
  const alpha = await register('Alpha');
  const firstInvite = await invite(alpha.token);
  const beta = await pairDevice(firstInvite.data.code, 'Beta');

  const alphaDevices = await listDevices(alpha.token);
  const betaDevices = await listDevices(beta.token);
  assert.equal(alphaDevices.data.devices.length, 2);
  assert.equal(betaDevices.data.devices.length, 2);
  assert.ok(alphaDevices.data.devices.some((device) => device.id === beta.device.id));
  assert.ok(betaDevices.data.devices.some((device) => device.id === alpha.device.id));

  const alphaInvite = await invite(alpha.token);
  const betaInvite = await invite(beta.token);
  assert.equal(alphaInvite.data.code, betaInvite.data.code);
  assert.equal(alphaInvite.data.joinUrl, betaInvite.data.joinUrl);
});

test('chaque nouvel espace est isolé', async () => {
  const alpha = await register('Alpha isolé');
  const beta = await register('Beta isolé');

  const alphaInvite = await invite(alpha.token);
  const betaInvite = await invite(beta.token);
  assert.notEqual(alphaInvite.data.code, betaInvite.data.code);

  const alphaDevices = await listDevices(alpha.token);
  const betaDevices = await listDevices(beta.token);
  assert.equal(alphaDevices.data.devices.length, 1);
  assert.equal(betaDevices.data.devices.length, 1);
  assert.ok(!betaDevices.data.devices.some((device) => device.id === alpha.device.id));
});

test('un transfert fonctionne dans les deux sens entre appareils égaux', async () => {
  const alpha = await register('Alpha transfert');
  const alphaInvite = await invite(alpha.token);
  const beta = await pairDevice(alphaInvite.data.code, 'Beta transfert');

  const first = await upload(alpha.token, 'de-alpha.txt', 'contenu alpha');
  assert.equal(first.response.status, 201);
  assert.equal(first.data.file.ownerDeviceId, alpha.device.id);

  const betaFiles = await listFiles(beta.token);
  const alphaFiles = await listFiles(alpha.token);
  assert.equal(betaFiles.data.files.length, 1);
  assert.equal(alphaFiles.data.files.length, 0);
  assert.equal(alphaFiles.data.history.length, 1);
  assert.equal(alphaFiles.data.history[0].name, 'de-alpha.txt');

  const download = await fetch(
    `${base}/api/files/${first.data.file.id}/download?token=${encodeURIComponent(beta.token)}`,
  );
  assert.equal(download.status, 200);
  assert.equal(await download.text(), 'contenu alpha');

  const second = await upload(beta.token, 'de-beta.txt', 'contenu beta', alpha.device.id);
  assert.equal(second.response.status, 201);
  assert.equal(second.data.file.targetDeviceId, alpha.device.id);

  const alphaFilesAgain = await listFiles(alpha.token);
  assert.equal(alphaFilesAgain.data.files.length, 1);
  assert.equal(alphaFilesAgain.data.files[0].name, 'de-beta.txt');

  const alphaDownload = await fetch(
    `${base}/api/files/${second.data.file.id}/download?token=${encodeURIComponent(alpha.token)}`,
  );
  assert.equal(alphaDownload.status, 200);
  assert.equal(await alphaDownload.text(), 'contenu beta');
});

test('un fichier ciblé reste invisible pour les autres appareils', async () => {
  const alpha = await register('Alpha ciblé');
  const alphaInvite = await invite(alpha.token);
  const beta = await pairDevice(alphaInvite.data.code, 'Beta ciblé');
  const gamma = await pairDevice(alphaInvite.data.code, 'Gamma ciblé');

  const sent = await upload(beta.token, 'pour-gamma.txt', 'secret', gamma.device.id);
  assert.equal(sent.response.status, 201);

  const gammaFiles = await listFiles(gamma.token);
  const alphaFiles = await listFiles(alpha.token);
  assert.equal(gammaFiles.data.files.length, 1);
  assert.equal(alphaFiles.data.files.length, 0);

  const forbidden = await fetch(
    `${base}/api/files/${sent.data.file.id}/download?token=${encodeURIComponent(alpha.token)}`,
  );
  assert.equal(forbidden.status, 404);
});

test('la progression de transfert est diffusée au destinataire', async () => {
  const alpha = await register('Alpha progression');
  const alphaInvite = await invite(alpha.token);
  const beta = await pairDevice(alphaInvite.data.code, 'Beta progression');

  const events = openEvents(beta.token);
  const reader = await events.ready;
  const transferEvent = nextTransfer(
    reader,
    (transfer) => transfer.fromDeviceId === alpha.device.id && transfer.status === 'done',
  );

  const sent = await upload(alpha.token, 'progress.txt', 'progression');
  assert.equal(sent.response.status, 201);

  const transfer = await transferEvent;
  events.controller.abort();
  assert.equal(transfer.name, 'progress.txt');
  assert.equal(transfer.percent, 100);
});

test('un destinataire tardif reçoit l’état récent', async () => {
  const alpha = await register('Alpha tardif');
  const alphaInvite = await invite(alpha.token);
  const beta = await pairDevice(alphaInvite.data.code, 'Beta tardif');

  const sent = await upload(alpha.token, 'late.txt', 'déjà terminé');
  assert.equal(sent.response.status, 201);

  const events = openEvents(beta.token);
  const reader = await events.ready;
  const transfer = await nextTransfer(
    reader,
    (entry) => entry.fileId === sent.data.file.id && entry.status === 'done',
  );
  events.controller.abort();
  assert.equal(transfer.name, 'late.txt');
  assert.equal(transfer.percent, 100);
});

async function waitForNoPartFiles(timeout = 3000) {
  const deadline = Date.now() + timeout;
  let leftovers = [];
  while (Date.now() < deadline) {
    leftovers = (await readdir(OUTBOX_DIR)).filter((name) => name.endsWith('.part'));
    if (!leftovers.length) return leftovers;
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  return leftovers;
}

test('le fichier reste disponible après la déconnexion de l’envoyeur', async () => {
  const alpha = await register('Alpha import');
  const alphaInvite = await invite(alpha.token);
  const beta = await pairDevice(alphaInvite.data.code, 'Beta import');
  const content = 'contenu persistant après import';

  const sent = await upload(alpha.token, 'persistant.txt', content, beta.device.id);
  assert.equal(sent.response.status, 201);

  const leave = await fetch(`${base}/api/session`, {
    method: 'DELETE',
    headers: authHeaders(alpha.token),
  });
  assert.equal(leave.status, 204);

  const senderAfter = await json('/api/session', { headers: authHeaders(alpha.token) });
  assert.equal(senderAfter.response.status, 401);

  const filesAfter = await listFiles(beta.token);
  assert.equal(filesAfter.data.files.length, 1);
  assert.equal(filesAfter.data.files[0].name, 'persistant.txt');

  const download = await fetch(
    `${base}/api/files/${encodeURIComponent(sent.data.file.id)}/download?token=${encodeURIComponent(beta.token)}`,
  );
  assert.equal(download.status, 200);
  assert.equal(await download.text(), content);
});

test('un import interrompu ne laisse aucun fichier partiel', async () => {
  const alpha = await register('Alpha interrompu');
  const alphaInvite = await invite(alpha.token);
  const beta = await pairDevice(alphaInvite.data.code, 'Beta interrompu');
  const before = await readdir(OUTBOX_DIR);
  const size = 1024 * 1024;

  const req = httpRequest(
    `${base}/api/files?name=interrompu.bin&target=${encodeURIComponent(beta.device.id)}`,
    {
      method: 'POST',
      headers: authHeaders(alpha.token, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(size),
      }),
    },
  );
  req.on('error', () => {});
  req.write(Buffer.alloc(64 * 1024, 7));
  await new Promise((resolve) => setTimeout(resolve, 60));
  req.destroy();

  const leftovers = await waitForNoPartFiles();
  assert.deepEqual(leftovers, []);
  const files = await listFiles(beta.token);
  assert.equal(files.data.files.length, 0);
  const after = await readdir(OUTBOX_DIR);
  assert.equal(after.length, before.length);
});

test('les noms dangereux restent dans le dossier de stockage', async () => {
  const alpha = await register('Alpha noms');
  const alphaInvite = await invite(alpha.token);
  await pairDevice(alphaInvite.data.code, 'Beta noms');

  const sent = await upload(alpha.token, '..\\..\\evil.txt', 'contenu');
  assert.equal(sent.response.status, 201);
  assert.equal(sent.data.file.name, 'evil.txt');

  const names = await readdir(OUTBOX_DIR);
  assert.ok(names.includes(`${sent.data.file.id}.txt`));
});

test('un appareil seul ne peut pas envoyer', async () => {
  const alpha = await register('Alpha seul');
  const sent = await upload(alpha.token, 'perdu.txt', 'personne');
  assert.equal(sent.response.status, 400);
  assert.equal(sent.data.error, 'Aucun autre appareil connecté');
});

test('un appareil peut quitter son espace', async () => {
  const alpha = await register('Alpha quitte');
  const alphaInvite = await invite(alpha.token);
  const beta = await pairDevice(alphaInvite.data.code, 'Beta quitte');

  const before = await listDevices(alpha.token);
  assert.equal(before.data.devices.length, 2);

  const leave = await fetch(`${base}/api/session`, {
    method: 'DELETE',
    headers: authHeaders(beta.token),
  });
  assert.equal(leave.status, 204);

  const after = await listDevices(alpha.token);
  assert.equal(after.data.devices.length, 1);
  assert.ok(!after.data.devices.some((device) => device.id === beta.device.id));

  const sessionAfter = await json('/api/session', { headers: authHeaders(beta.token) });
  assert.equal(sessionAfter.response.status, 401);
});

test('un appareil peut retirer un autre appareil de son espace', async () => {
  const alpha = await register('Alpha retire');
  const alphaInvite = await invite(alpha.token);
  const beta = await pairDevice(alphaInvite.data.code, 'Beta retire');
  const outsider = await register('Intrus retire');

  const denied = await fetch(`${base}/api/devices/${beta.device.id}`, {
    method: 'DELETE',
    headers: authHeaders(outsider.token),
  });
  assert.equal(denied.status, 404);

  const stillThere = await listDevices(alpha.token);
  assert.ok(stillThere.data.devices.some((device) => device.id === beta.device.id));

  const removed = await fetch(`${base}/api/devices/${beta.device.id}`, {
    method: 'DELETE',
    headers: authHeaders(alpha.token),
  });
  assert.equal(removed.status, 204);

  const after = await listDevices(alpha.token);
  assert.equal(after.data.devices.length, 1);
  assert.ok(!after.data.devices.some((device) => device.id === beta.device.id));

  const sessionAfter = await json('/api/session', { headers: authHeaders(beta.token) });
  assert.equal(sessionAfter.response.status, 401);
});

test('un appareil ne peut pas rejoindre son propre espace', async () => {
  const alpha = await register('Alpha propre');
  const alphaInvite = await invite(alpha.token);
  const result = await json('/api/pair', {
    method: 'POST',
    headers: authHeaders(alpha.token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      code: alphaInvite.data.code,
      name: 'Alpha bis',
      model: 'Test',
    }),
  });
  assert.equal(result.response.status, 409);
  assert.match(result.data.error, /déjà le tien/);

  const devices = await listDevices(alpha.token);
  assert.equal(devices.data.devices.length, 1);
});

test('un code d’appairage invalide est refusé', async () => {
  const alpha = await register('Alpha code');
  const alphaInvite = await invite(alpha.token);
  const wrongCode = alphaInvite.data.code === '000000' ? '000001' : '000000';
  const response = await fetch(`${base}/api/pair`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code: wrongCode, name: 'Intrus', model: 'Android' }),
  });
  assert.equal(response.status, 401);
});

async function nextEvent(reader, eventName, timeout = 5000) {
  const decoder = new TextDecoder();
  let buffer = '';
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const { value, done } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    const blocks = buffer.split('\n\n');
    buffer = blocks.pop();
    for (const block of blocks) {
      if (!block.startsWith(`event: ${eventName}`)) continue;
      const data = block
        .split('\n')
        .find((line) => line.startsWith('data: '))
        ?.slice(6);
      if (data) return JSON.parse(data);
    }
  }
  throw new Error(`Événement ${eventName} manquant`);
}

test('le signal WebRTC est transmis à l’appareil ciblé', async () => {
  const alpha = await register('Alpha signal');
  const alphaInvite = await invite(alpha.token);
  const beta = await pairDevice(alphaInvite.data.code, 'Beta signal');

  const events = openEvents(beta.token);
  const reader = await events.ready;
  try {
    const sent = await json('/api/peer/signal', {
      method: 'POST',
      headers: authHeaders(alpha.token, { 'Content-Type': 'application/json' }),
      body: JSON.stringify({
        targetDeviceId: beta.device.id,
        signal: { type: 'offer', sdp: { type: 'offer', sdp: 'v=0' } },
      }),
    });
    assert.equal(sent.response.status, 202);

    const event = await nextEvent(reader, 'peer-signal');
    assert.equal(event.fromDeviceId, alpha.device.id);
    assert.equal(event.signal.type, 'offer');
    assert.equal(event.signal.sdp.sdp, 'v=0');
  } finally {
    events.controller.abort();
    await reader.cancel().catch(() => {});
  }
});

test('un fichier P2P est enregistré pour le destinataire sans stockage serveur', async () => {
  const alpha = await register('Alpha p2p');
  const alphaInvite = await invite(alpha.token);
  const beta = await pairDevice(alphaInvite.data.code, 'Beta p2p');
  const id = `p2p-${Date.now()}`;

  const registered = await json('/api/peer/files', {
    method: 'POST',
    headers: authHeaders(alpha.token, { 'Content-Type': 'application/json' }),
    body: JSON.stringify({
      id,
      name: 'video.mp4',
      size: 2048,
      targetDeviceId: beta.device.id,
    }),
  });
  assert.equal(registered.response.status, 201);
  assert.equal(registered.data.file.p2p, true);
  assert.equal(registered.data.file.size, 2048);

  const received = await listFiles(beta.token);
  assert.ok(received.data.files.some((file) => file.id === id && file.p2p));

  const sent = await listFiles(alpha.token);
  assert.ok(sent.data.history.some((file) => file.id === id));

  const download = await fetch(`${base}/api/files/${encodeURIComponent(id)}/download`, {
    headers: authHeaders(beta.token),
  });
  assert.equal(download.status, 404);
});
