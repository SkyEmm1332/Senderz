import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { FILES_FILE, INBOX_DIR, MAX_FILE_SIZE, OUTBOX_DIR } from './config.js';
import { readJson, writeJson } from './store.js';

let files = readJson(FILES_FILE, []);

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
  if (!fs.existsSync(target)) return target;
  const dir = path.dirname(target);
  const extension = path.extname(target);
  const base = path.basename(target, extension);
  let index = 1;
  let candidate;
  do {
    candidate = path.join(dir, `${base} (${index})${extension}`);
    index += 1;
  } while (fs.existsSync(candidate));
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
  stream,
  name,
  direction,
  owner,
  targetDeviceId,
  roomId,
  onProgress,
}) {
  const id = crypto.randomUUID();
  const filename = safeFilename(name);
  let tempPath = null;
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
      if (onProgress) onProgress(size);
      callback(null, chunk);
    },
  });

  try {
    let folder;
    let finalName;
    if (direction === 'toPc') {
      const folderName = `${cleanPart(owner.name) || 'Telephone'} - ${String(owner.id || 'device').slice(0, 6)}`;
      folder = path.join(INBOX_DIR, folderName);
      await fsp.mkdir(folder, { recursive: true });
      finalName = filename;
    } else {
      folder = OUTBOX_DIR;
      finalName = `${id}${path.extname(filename)}`;
    }

    tempPath = path.join(folder, `.${id}.part`);
    await pipeline(stream, limiter, fs.createWriteStream(tempPath, { flags: 'wx' }));

    const finalPath =
      direction === 'toPc' ? uniquePath(path.join(folder, finalName)) : path.join(folder, finalName);
    await fsp.rename(tempPath, finalPath);
    tempPath = null;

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
      createdAt: new Date().toISOString(),
    };
    files = [file, ...files];
    save();
    return publicFile(file, { includePath: direction === 'toPc' });
  } catch (error) {
    if (tempPath) await fsp.rm(tempPath, { force: true }).catch(() => {});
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
