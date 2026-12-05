import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'senderz-test-'));
process.env.SENDERZ_DATA = path.join(tmp, 'data');
process.env.SENDERZ_INBOX = path.join(tmp, 'inbox');
process.env.SENDERZ_HOST_KEY = 'senderz-test-host-key';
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

  const remoteInfo = await json('/api/info', {
    headers: { 'x-forwarded-for': '203.0.113.10' },
  });
  assert.equal(remoteInfo.response.status, 200);
  assert.equal(remoteInfo.data.localAutoSave, false);
  assert.equal(remoteInfo.data.hostToken, undefined);

  const invite = await json('/api/invite', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{}',
  });
  assert.equal(invite.response.status, 200);
  assert.match(invite.data.code, /^\d{6}$/);
  assert.match(invite.data.joinUrl, /\?pair=[a-f0-9]+/);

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
