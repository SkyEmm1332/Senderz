import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { CHUNK_SIZE, INBOX_DIR, INBOX_INDEX_DIR, OUTBOX_DIR, UPLOAD_DIR } from './config.js';
import { addHistory } from './history.js';

const sessions = new Map();

function safeRelative(rel) {
  return String(rel || '')
    .replace(/\\/g, '/')
    .split('/')
    .filter((part) => part && part !== '.' && part !== '..')
    .map((part) => part.replace(/[<>:"|?*\u0000-\u001f]/g, '_').trim() || '_')
    .join(path.sep);
}

function safeName(value, fallback) {
  const cleaned = String(value || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .trim();
  return cleaned || fallback;
}

function inboxSubdir(meta) {
  const name = safeName(meta.deviceName, 'Telephone');
  const short = String(meta.deviceId || 'x').slice(0, 6);
  return `${name} - ${short}`;
}

function uniquePath(target) {
  if (!fs.existsSync(target)) return target;
  const dir = path.dirname(target);
  const ext = path.extname(target);
  const base = path.basename(target, ext);
  let i = 1;
  let candidate;
  do {
    candidate = path.join(dir, `${base} (${i})${ext}`);
    i += 1;
  } while (fs.existsSync(candidate));
  return candidate;
}

function publicSession(session) {
  const { meta } = session;
  return {
    id: meta.id,
    name: meta.name,
    size: meta.size,
    chunkSize: meta.chunkSize,
    totalChunks: meta.totalChunks,
    direction: meta.direction,
    sessionId: meta.sessionId,
    targetDeviceId: meta.targetDeviceId,
    deviceId: meta.deviceId,
    roomId: meta.roomId || null,
    received: [...meta.received],
  };
}

export function initUpload({
  name,
  size,
  relativePath,
  direction,
  deviceId,
  deviceName,
  sessionId,
  targetDeviceId,
  targetName,
  roomId,
}) {
  const id = crypto.randomUUID();
  const bytes = Number(size) || 0;
  const totalChunks = Math.max(1, Math.ceil(bytes / CHUNK_SIZE));
  const partPath = path.join(UPLOAD_DIR, `${id}.part`);
  fs.writeFileSync(partPath, Buffer.alloc(0));

  const meta = {
    id,
    name: path.basename(String(name || 'fichier')),
    relativePath: relativePath || name || 'fichier',
    size: bytes,
    direction: direction === 'toPhone' ? 'toPhone' : 'toPC',
    deviceId,
    deviceName,
    sessionId,
    targetDeviceId: targetDeviceId || null,
    targetName: targetName || null,
    roomId: roomId || null,
    chunkSize: CHUNK_SIZE,
    totalChunks,
    received: [],
    partPath,
    createdAt: new Date().toISOString(),
  };

  const session = { meta, lock: Promise.resolve() };
  sessions.set(id, session);
  return publicSession(session);
}

export async function writeChunk(id, index, buffer) {
  const session = sessions.get(id);
  if (!session) {
    const error = new Error('Transfert inconnu');
    error.status = 404;
    throw error;
  }

  const idx = Number(index);
  if (!Number.isInteger(idx) || idx < 0 || idx >= session.meta.totalChunks) {
    const error = new Error('Numéro de segment invalide');
    error.status = 400;
    throw error;
  }

  const chunk = Buffer.isBuffer(buffer) ? buffer : Buffer.from(buffer || []);
  session.lock = session.lock.then(async () => {
    const handle = await fsp.open(session.meta.partPath, 'r+');
    try {
      await handle.write(chunk, 0, chunk.length, idx * session.meta.chunkSize);
      if (!session.meta.received.includes(idx)) session.meta.received.push(idx);
    } finally {
      await handle.close();
    }
  });
  await session.lock;

  return { received: session.meta.received.length, totalChunks: session.meta.totalChunks };
}

export async function completeUpload(id) {
  const session = sessions.get(id);
  if (!session) {
    const error = new Error('Transfert inconnu');
    error.status = 404;
    throw error;
  }

  await session.lock;
  const { meta } = session;

  if (meta.received.length !== meta.totalChunks) {
    const error = new Error('Segments manquants');
    error.status = 409;
    error.received = [...meta.received];
    throw error;
  }

  const stat = await fsp.stat(meta.partPath);
  if (stat.size !== meta.size) {
    const error = new Error(`Taille incomplète (${stat.size}/${meta.size})`);
    error.status = 409;
    error.received = [...meta.received];
    throw error;
  }

  let finalPath;
  if (meta.direction === 'toPhone') {
    finalPath = path.join(OUTBOX_DIR, `${meta.id}${path.extname(meta.name)}`);
  } else {
    const target = path.join(INBOX_DIR, inboxSubdir(meta), safeRelative(meta.relativePath));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    finalPath = uniquePath(target);
  }

  await fsp.rename(meta.partPath, finalPath);
  meta.finalPath = finalPath;
  meta.completedAt = new Date().toISOString();

  if (meta.direction === 'toPhone') {
    fs.writeFileSync(path.join(OUTBOX_DIR, `${meta.id}.json`), JSON.stringify(meta, null, 2));
  } else {
    fs.writeFileSync(path.join(INBOX_INDEX_DIR, `${meta.id}.json`), JSON.stringify(meta, null, 2));
  }

  addHistory({
    direction: meta.direction,
    name: meta.name,
    size: meta.size,
    deviceId: meta.deviceId,
    deviceName: meta.deviceName,
    sessionId: meta.sessionId,
    targetDeviceId: meta.targetDeviceId,
    targetName: meta.targetName,
    roomId: meta.roomId || null,
    status: 'ok',
  });

  sessions.delete(id);

  return {
    id: meta.id,
    direction: meta.direction,
    name: meta.name,
    size: meta.size,
    sessionId: meta.sessionId,
    targetDeviceId: meta.targetDeviceId,
    deviceId: meta.deviceId,
    roomId: meta.roomId || null,
    finalPath: meta.direction === 'toPC' ? finalPath : undefined,
    completedAt: meta.completedAt,
  };
}

export function uploadStatus(id) {
  const session = sessions.get(id);
  if (!session) return null;
  return { ...publicSession(session), received: [...session.meta.received] };
}

export function cancelUpload(id, { sessionId, deviceId, host } = {}) {
  const session = sessions.get(id);
  if (!session) return false;
  if (!host && session.meta.deviceId !== deviceId && session.meta.sessionId !== sessionId) {
    return false;
  }
  sessions.delete(id);
  try {
    fs.unlinkSync(session.meta.partPath);
  } catch {
    // ignore
  }
  return true;
}

export function listOutbox(sessionId) {
  const items = [];
  if (!sessionId) return items;
  let files = [];
  try {
    files = fs.readdirSync(OUTBOX_DIR);
  } catch {
    return items;
  }
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(OUTBOX_DIR, file), 'utf8'));
      if (meta.targetDeviceId !== sessionId) continue;
      if (meta.finalPath && fs.existsSync(meta.finalPath)) {
        items.push({
          id: meta.id,
          name: meta.name,
          size: meta.size,
          createdAt: meta.completedAt || meta.createdAt,
          from: meta.deviceName || 'Ordinateur',
        });
      }
    } catch {
      // ignore broken entries
    }
  }
  return items.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

export function getOutboxItem(id, sessionId) {
  const metaPath = path.join(OUTBOX_DIR, `${id}.json`);
  if (!fs.existsSync(metaPath)) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (!sessionId || meta.targetDeviceId !== sessionId) return null;
    return meta.finalPath && fs.existsSync(meta.finalPath) ? meta : null;
  } catch {
    return null;
  }
}

export function deleteOutboxItem(id, sessionId) {
  const meta = getOutboxItem(id, sessionId);
  if (!meta) return false;
  try {
    fs.unlinkSync(meta.finalPath);
  } catch {
    // ignore
  }
  try {
    fs.unlinkSync(path.join(OUTBOX_DIR, `${id}.json`));
  } catch {
    // ignore
  }
  return true;
}

const INBOX_META_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function inboxMetaPath(id) {
  const value = String(id || '');
  if (!INBOX_META_ID.test(value)) return null;
  return path.join(INBOX_INDEX_DIR, `${value}.json`);
}

export function listInbox(sessionId) {
  const items = [];
  if (!sessionId) return items;
  let files = [];
  try {
    files = fs.readdirSync(INBOX_INDEX_DIR);
  } catch {
    return items;
  }
  for (const file of files) {
    if (!file.endsWith('.json')) continue;
    try {
      const meta = JSON.parse(fs.readFileSync(path.join(INBOX_INDEX_DIR, file), 'utf8'));
      if (meta.sessionId !== sessionId) continue;
      if (meta.finalPath && fs.existsSync(meta.finalPath)) {
        items.push({
          id: meta.id,
          name: meta.name,
          size: meta.size,
          createdAt: meta.completedAt || meta.createdAt,
          from: meta.deviceName || 'Téléphone',
          fromId: meta.deviceId || null,
          roomId: meta.roomId || null,
        });
      }
    } catch {
      // ignore broken entries
    }
  }
  return items.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));
}

export function getInboxItem(id, sessionId) {
  const metaPath = inboxMetaPath(id);
  if (!metaPath || !fs.existsSync(metaPath)) return null;
  try {
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    if (!sessionId || meta.sessionId !== sessionId) return null;
    return meta.finalPath && fs.existsSync(meta.finalPath) ? meta : null;
  } catch {
    return null;
  }
}

export function deleteInboxItem(id, sessionId) {
  const meta = getInboxItem(id, sessionId);
  if (!meta) return false;
  try {
    fs.unlinkSync(meta.finalPath);
  } catch {
    // ignore
  }
  try {
    fs.unlinkSync(inboxMetaPath(id));
  } catch {
    // ignore
  }
  return true;
}
