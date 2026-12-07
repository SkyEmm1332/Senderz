import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

function resolvePath(value, fallback) {
  if (!value) return fallback;
  return path.isAbsolute(value) ? value : path.resolve(ROOT_DIR, value);
}

function positiveInt(value, fallback) {
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

export const PORT = positiveInt(process.env.SENDERZ_PORT || process.env.PORT, 4790);
export const HOST = process.env.SENDERZ_HOST || '0.0.0.0';
export const BROWSER_SAVE =
  ['1', 'true'].includes(String(process.env.SENDERZ_BROWSER_SAVE || '').toLowerCase()) ||
  Boolean(process.env.RENDER);
export const DATA_DIR = resolvePath(process.env.SENDERZ_DATA, path.join(ROOT_DIR, 'data'));
export const INBOX_DIR = resolvePath(
  process.env.SENDERZ_INBOX,
  path.join(os.homedir(), 'Downloads', 'PhoneDrop'),
);
export const OUTBOX_DIR = path.join(DATA_DIR, 'outbox');
export const TEMP_DIR = path.join(DATA_DIR, 'tmp');
export const DEVICES_FILE = path.join(DATA_DIR, 'devices.json');
export const FILES_FILE = path.join(DATA_DIR, 'files.json');
export const ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');
export const MAX_FILE_SIZE = positiveInt(
  process.env.SENDERZ_MAX_FILE_SIZE,
  20 * 1024 * 1024 * 1024,
);
export const HOST_CLOSE_ROTATION_DELAY_MS = positiveInt(
  process.env.SENDERZ_HOST_CLOSE_ROTATION_DELAY_MS,
  5000,
);

export function ensureDirs() {
  for (const dir of [DATA_DIR, INBOX_DIR, OUTBOX_DIR, TEMP_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
