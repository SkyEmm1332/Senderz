import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'senderz-rotation-'));
process.env.SENDERZ_DATA = path.join(tmp, 'data');
process.env.SENDERZ_INBOX = path.join(tmp, 'inbox');
process.env.SENDERZ_PUBLIC_URL = 'http://127.0.0.1:4791';
process.env.SENDERZ_HOST_CLOSE_ROTATION_DELAY_MS = '80';

const { createApp } = await import('../server/app.js');

const server = createServer(createApp());
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(tmp, { recursive: true, force: true });
});

async function postJson(pathname, body, headers = {}) {
  const response = await fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  return { response, data };
}

async function openHostEvents(deviceKey) {
  const controller = new AbortController();
  const response = await fetch(
    `${base}/api/events?device=${encodeURIComponent(deviceKey)}`,
    { signal: controller.signal },
  );
  assert.equal(response.status, 200);
  return { controller, response };
}

function inviteHeader(deviceKey) {
  return { 'x-senderz-device': deviceKey };
}

function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('le code se renouvelle à la fermeture uniquement sans appareil appairé', async () => {
  const hostKey = 'rotation-host';
  const firstHost = await openHostEvents(hostKey);
  const first = await postJson('/api/invite', {}, inviteHeader(hostKey));

  await pause(200);
  const stillOpen = await postJson('/api/invite', {}, inviteHeader(hostKey));
  assert.equal(stillOpen.data.joinUrl, first.data.joinUrl);
  assert.equal(stillOpen.data.code, first.data.code);

  firstHost.controller.abort();
  await pause(200);

  const second = await postJson('/api/invite', {}, inviteHeader(hostKey));
  assert.notEqual(second.data.joinUrl, first.data.joinUrl);
  assert.notEqual(second.data.code, first.data.code);

  const secondHost = await openHostEvents(hostKey);
  const pairedInvite = await postJson('/api/invite', {}, inviteHeader(hostKey));
  assert.equal(pairedInvite.data.joinUrl, second.data.joinUrl);

  const pair = await postJson('/api/pair', {
    token: new URL(pairedInvite.data.joinUrl).searchParams.get('pair'),
    name: 'Téléphone appairé',
    model: 'Test',
  });
  assert.equal(pair.response.status, 201);

  secondHost.controller.abort();
  await pause(200);

  const afterPair = await postJson('/api/invite', {}, inviteHeader(hostKey));
  assert.equal(afterPair.data.joinUrl, pairedInvite.data.joinUrl);
  assert.equal(afterPair.data.code, pairedInvite.data.code);
});
