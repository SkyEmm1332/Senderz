import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const tmp = await mkdtemp(path.join(os.tmpdir(), 'senderz-rotation-'));
process.env.SENDERZ_DATA = path.join(tmp, 'data');
process.env.SENDERZ_PUBLIC_URL = 'http://127.0.0.1:4791';
process.env.SENDERZ_ROOM_CLOSE_ROTATION_DELAY_MS = '80';

const { createApp } = await import('../server/app.js');

const server = createServer(createApp());
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const base = `http://127.0.0.1:${server.address().port}`;

test.after(async () => {
  await new Promise((resolve) => server.close(resolve));
  await rm(tmp, { recursive: true, force: true });
});

async function postJson(pathname, body, token) {
  const response = await fetch(`${base}${pathname}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
    },
    body: JSON.stringify(body),
  });
  const data = await response.json();
  return { response, data };
}

async function register(name) {
  const result = await postJson('/api/register', { name, model: 'Test' });
  assert.equal(result.response.status, 201);
  return result.data;
}

async function invite(token) {
  return postJson('/api/invite', {}, token);
}

async function openEvents(token) {
  const controller = new AbortController();
  const response = await fetch(`${base}/api/events?token=${encodeURIComponent(token)}`, {
    signal: controller.signal,
  });
  assert.equal(response.status, 200);
  return { controller, response };
}

function pause(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForNewInvite(token, previousUrl, timeout = 2000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const result = await invite(token);
    if (result.data.joinUrl !== previousUrl) return result;
    await pause(50);
  }
  throw new Error('Le code ne s’est pas renouvelé');
}

test('le code se renouvelle après la fermeture du dernier client de l’espace', async () => {
  const alpha = await register('Alpha rotation');
  const alphaEvents = await openEvents(alpha.token);

  const first = await invite(alpha.token);
  await pause(200);
  const stillOpen = await invite(alpha.token);
  assert.equal(stillOpen.data.joinUrl, first.data.joinUrl);
  assert.equal(stillOpen.data.code, first.data.code);

  alphaEvents.controller.abort();

  const second = await waitForNewInvite(alpha.token, first.data.joinUrl);
  assert.notEqual(second.data.joinUrl, first.data.joinUrl);
  assert.notEqual(second.data.code, first.data.code);
});

test('le code reste stable tant qu’un appareil écoute', async () => {
  const alpha = await register('Alpha écoute');
  const events = await openEvents(alpha.token);
  const first = await invite(alpha.token);

  await pause(200);
  const again = await invite(alpha.token);
  assert.equal(again.data.joinUrl, first.data.joinUrl);

  events.controller.abort();
  await pause(300);
});

test('les appareils appairés gardent l’accès après renouvellement du code', async () => {
  const alpha = await register('Alpha appairé');
  const alphaEvents = await openEvents(alpha.token);
  const invitation = await invite(alpha.token);

  const beta = await postJson('/api/pair', {
    code: invitation.data.code,
    name: 'Beta appairé',
    model: 'Test',
  });
  assert.equal(beta.response.status, 201);

  alphaEvents.controller.abort();

  const rotated = await waitForNewInvite(beta.data.token, invitation.data.joinUrl);
  assert.notEqual(rotated.data.joinUrl, invitation.data.joinUrl);

  const session = await fetch(`${base}/api/session`, {
    headers: { Authorization: `Bearer ${beta.data.token}` },
  });
  assert.equal(session.status, 200);

  const devices = await fetch(`${base}/api/devices`, {
    headers: { Authorization: `Bearer ${beta.data.token}` },
  });
  const data = await devices.json();
  assert.equal(data.devices.length, 2);
});

test('le code ne se renouvelle pas pendant qu’un client de l’espace écoute', async () => {
  const alpha = await register('Alpha stable');
  const invitation = await invite(alpha.token);
  const beta = await postJson('/api/pair', {
    code: invitation.data.code,
    name: 'Beta stable',
    model: 'Test',
  });
  assert.equal(beta.response.status, 201);

  const events = await openEvents(alpha.token);
  await pause(200);
  const same = await invite(beta.data.token);
  assert.equal(same.data.joinUrl, invitation.data.joinUrl);

  events.controller.abort();
  await pause(300);
});
