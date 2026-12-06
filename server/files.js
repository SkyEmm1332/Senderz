import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { FILES_FILE, INBOX_DIR, MAX_FILE_SIZE, OUTBOX_DIR } from './config.js';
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

export function publicFile(file, { includePath = false } = {}) {
  const value = {
    id: file.id,
    name: file.name,
    size: file.size,
    direction: file.direction,
    ownerDeviceId: file.ownerDeviceId,
    ownerName: file.ownerName,
    targetDeviceId: file.targetDeviceId,
    createdAt: file.createdAt,
  };
  if (includePath) value.path = file.storedPath;
  return value;
}

export async function saveUpload({
  id = crypto.randomUUID(),
  stream,
  name,
  direction,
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
    let folder;
    if (direction === 'toPc') {
      const folderName = `${cleanPart(owner.name) || 'Telephone'} - ${String(owner.id || 'device').slice(0, 6)}`;
      folder = path.join(INBOX_DIR, folderName);
      await fsp.mkdir(folder, { recursive: true });
      finalPath = uniquePath(path.join(folder, filename));
    } else {
      folder = OUTBOX_DIR;
      finalPath = path.join(folder, `${id}${path.extname(filename)}`);
    }

    reservedPaths.add(finalPath);
    tempPath = path.join(folder, `.${id}.part`);
    pending = {
      id,
      roomId: roomId || 'default',
      filename,
      direction,
      ownerDeviceId: owner.id || null,
      ownerName: owner.name || 'Ordinateur',
      targetDeviceId: direction === 'toPhone' ? targetDeviceId || null : null,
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
      direction,
      ownerDeviceId: owner.id || null,
      ownerName: owner.name || 'Ordinateur',
      targetDeviceId: direction === 'toPhone' ? targetDeviceId || null : null,
      storedPath: finalPath,
      createdAt,
    };
    files = [file, ...files];
    save();
    return publicFile(file, { includePath: direction === 'toPc' });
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
  const available = files.filter((file) => fs.existsSync(file.storedPath));
  if (available.length !== files.length) {
    files = available;
    save();
  }
  return available;
}

export function listFiles(actor) {
  const visible = availableFiles().filter((file) => {
    if ((file.roomId || 'default') !== actor.roomId) return false;
    if (actor.role === 'host') return file.direction === 'toPc';
    if (file.direction !== 'toPhone') return false;
    return !file.targetDeviceId || file.targetDeviceId === actor.device.id;
  });
  return visible.map((file) => publicFile(file, { includePath: actor.role === 'host' }));
}

export function listSentFiles(actor) {
  if (actor.role !== 'device') return [];
  return availableFiles()
    .filter(
      (file) =>
        (file.roomId || 'default') === actor.roomId &&
        file.direction === 'toPc' &&
        file.ownerDeviceId === actor.device.id,
    )
    .map((file) => publicFile(file));
}

export function canAccessFile(file, actor) {
  if (!file) return false;
  if ((file.roomId || 'default') !== actor.roomId) return false;
  if (actor.role === 'host') return file.direction === 'toPc';
  if (file.direction !== 'toPhone') return false;
  return !file.targetDeviceId || file.targetDeviceId === actor.device.id;
}

export function getFile(id) {
  return files.find((file) => file.id === id) || null;
}

export function getPendingUpload(id) {
  return pendingUploads.get(id) || null;
}

export function canAccessPending(pending, actor) {
  if (!pending) return false;
  if ((pending.roomId || 'default') !== actor.roomId) return false;
  if (actor.role === 'host') return pending.direction === 'toPc';
  if (pending.direction !== 'toPhone') return false;
  return !pending.targetDeviceId || pending.targetDeviceId === actor.device.id;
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
