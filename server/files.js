import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { FILES_FILE, MAX_FILE_SIZE, OUTBOX_DIR } from './config.js';
import { readJson, writeJson } from './store.js';

let files = readJson(FILES_FILE, []);
const pendingUploads = new Map();
const reservedPaths = new Set();

function save() {
  writeJson(FILES_FILE, files);
}

function cleanPart(value) {
  return String(value || '')
    .replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/g, '')
    .trim();
}

function safeFilename(value) {
  const base = path.basename(String(value || '').replace(/\\/g, '/'));
  let cleaned = cleanPart(base);
  if (!cleaned || cleaned === '.' || cleaned === '..') cleaned = 'fichier';
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(cleaned)) cleaned = `_${cleaned}`;
  return cleaned.slice(0, 180);
}

function uniquePath(target) {
  if (!fs.existsSync(target) && !reservedPaths.has(target)) return target;
  const dir = path.dirname(target);
  const extension = path.extname(target);
  const base = path.basename(target, extension);
  let index = 1;
  let candidate;
  do {
    candidate = path.join(dir, `${base} (${index})${extension}`);
    index += 1;
  } while (fs.existsSync(candidate) || reservedPaths.has(candidate));
  return candidate;
}

export function publicFile(file) {
  return {
    id: file.id,
    name: file.name,
    size: file.size,
    ownerDeviceId: file.ownerDeviceId,
    ownerName: file.ownerName,
    targetDeviceId: file.targetDeviceId,
    createdAt: file.createdAt,
    p2p: Boolean(file.p2p),
  };
}

export function registerPeerFile({ id, name, size, owner, targetDeviceId, roomId }) {
  const existing = files.find((file) => file.id === id);
  if (existing) return publicFile(existing);
  const file = {
    id,
    roomId: roomId || 'default',
    name: safeFilename(name),
    size: Number(size) || 0,
    ownerDeviceId: owner.id || null,
    ownerName: owner.name || 'Appareil',
    targetDeviceId: targetDeviceId || null,
    storedPath: null,
    p2p: true,
    createdAt: new Date().toISOString(),
  };
  files = [file, ...files];
  save();
  return publicFile(file);
}

export async function saveUpload({
  id = crypto.randomUUID(),
  stream,
  name,
  owner,
  targetDeviceId,
  roomId,
  expectedSize,
  onProgress,
  onStart,
}) {
  const filename = safeFilename(name);
  const total = Number(expectedSize) || 0;
  const createdAt = new Date().toISOString();
  let tempPath = null;
  let finalPath = null;
  let pending = null;
  let size = 0;

  const limiter = new Transform({
    transform(chunk, encoding, callback) {
      size += chunk.length;
      if (size > MAX_FILE_SIZE) {
        const error = new Error('Fichier trop volumineux');
        error.status = 413;
        callback(error);
        return;
      }
      if (pending) pending.size = size;
      if (onProgress) onProgress(size);
      callback(null, chunk);
    },
  });

  try {
    await fsp.mkdir(OUTBOX_DIR, { recursive: true });
    finalPath = uniquePath(path.join(OUTBOX_DIR, `${id}${path.extname(filename)}`));
    reservedPaths.add(finalPath);
    tempPath = path.join(OUTBOX_DIR, `.${id}.part`);
    pending = {
      id,
      roomId: roomId || 'default',
      filename,
      ownerDeviceId: owner.id || null,
      ownerName: owner.name || 'Appareil',
      targetDeviceId: targetDeviceId || null,
      expectedSize: total || null,
      size: 0,
      status: 'uploading',
      error: null,
      tempPath,
      finalPath,
      readers: 0,
      createdAt,
    };
    pendingUploads.set(id, pending);
    if (onStart) onStart(pending);

    await pipeline(stream, limiter, fs.createWriteStream(tempPath, { flags: 'wx' }));
    await fsp.rename(tempPath, finalPath);
    tempPath = null;
    pending.status = 'done';
    pending.size = size;
    pendingUploads.delete(id);
    reservedPaths.delete(finalPath);

    const file = {
      id,
      roomId: roomId || 'default',
      name: filename,
      size,
      ownerDeviceId: owner.id || null,
      ownerName: owner.name || 'Appareil',
      targetDeviceId: targetDeviceId || null,
      storedPath: finalPath,
      createdAt,
    };
    files = [file, ...files];
    save();
    return publicFile(file);
  } catch (error) {
    if (pending) {
      pending.status = 'error';
      pending.error = error;
      pendingUploads.delete(id);
    }
    if (tempPath) await fsp.rm(tempPath, { force: true }).catch(() => {});
    if (finalPath) {
      reservedPaths.delete(finalPath);
      if (!pending || pending.readers === 0) {
        await fsp.rm(finalPath, { force: true }).catch(() => {});
      }
    }
    throw error;
  }
}

function availableFiles() {
  const available = files.filter((file) => file.p2p || fs.existsSync(file.storedPath));
  if (available.length !== files.length) {
    files = available;
    save();
  }
  return available;
}

function isVisibleTo(file, actor) {
  if ((file.roomId || 'default') !== actor.roomId) return false;
  if (!file.targetDeviceId) return true;
  return file.targetDeviceId === actor.device.id;
}

export function listFiles(actor) {
  return availableFiles()
    .filter((file) => isVisibleTo(file, actor) && file.ownerDeviceId !== actor.device.id)
    .map(publicFile);
}

export function listSentFiles(actor) {
  return availableFiles()
    .filter(
      (file) =>
        (file.roomId || 'default') === actor.roomId && file.ownerDeviceId === actor.device.id,
    )
    .map(publicFile);
}

export function canAccessFile(file, actor) {
  return Boolean(file) && isVisibleTo(file, actor);
}

export function getFile(id) {
  return files.find((file) => file.id === id) || null;
}

export function getPendingUpload(id) {
  return pendingUploads.get(id) || null;
}

export function canAccessPending(pending, actor) {
  return Boolean(pending) && isVisibleTo(pending, actor);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function createLiveReadStream(pending) {
  pending.readers += 1;
  let handle = null;
  let closed = false;

  const iterator = (async function* streamPendingFile() {
    try {
      try {
        handle = await fsp.open(pending.tempPath, 'r');
      } catch (error) {
        if (error.code !== 'ENOENT') throw error;
        handle = await fsp.open(pending.finalPath, 'r');
      }

      let offset = 0;
      while (!closed) {
        if (pending.status === 'error') {
          throw pending.error || new Error('Réception interrompue');
        }

        const available = pending.size - offset;
        if (available > 0) {
          const length = Math.min(64 * 1024, available);
          const buffer = Buffer.allocUnsafe(length);
          const { bytesRead } = await handle.read(buffer, 0, length, offset);
          if (bytesRead > 0) {
            offset += bytesRead;
            yield buffer.subarray(0, bytesRead);
            continue;
          }
        } else if (pending.status === 'done' && offset >= pending.size) {
          return;
        }

        await sleep(25);
      }
    } finally {
      if (handle) await handle.close().catch(() => {});
      pending.readers = Math.max(0, pending.readers - 1);
    }
  })();

  const stream = Readable.from(iterator, { objectMode: false });
  stream.on('close', () => {
    closed = true;
    iterator.return?.().catch(() => {});
  });
  return stream;
}
