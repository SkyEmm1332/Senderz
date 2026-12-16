import fs from 'node:fs';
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
export const HTTPS_PORT = positiveInt(
  process.env.SENDERZ_HTTPS_PORT,
  PORT >= 65535 ? PORT - 1 : PORT + 1,
);
export const HOST = process.env.SENDERZ_HOST || '0.0.0.0';
export const DATA_DIR = resolvePath(process.env.SENDERZ_DATA, path.join(ROOT_DIR, 'data'));
export const OUTBOX_DIR = path.join(DATA_DIR, 'outbox');
export const TEMP_DIR = path.join(DATA_DIR, 'tmp');
export const TLS_DIR = path.join(DATA_DIR, 'tls');
export const CA_KEY_FILE = path.join(TLS_DIR, 'ca-key.pem');
export const CA_CERT_FILE = path.join(TLS_DIR, 'ca-cert.pem');
export const SERVER_KEY_FILE = path.join(TLS_DIR, 'server-key.pem');
export const SERVER_CERT_FILE = path.join(TLS_DIR, 'server-cert.pem');
export const SERVER_META_FILE = path.join(TLS_DIR, 'server-meta.json');
export const DEVICES_FILE = path.join(DATA_DIR, 'devices.json');
export const FILES_FILE = path.join(DATA_DIR, 'files.json');
export const ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');
export const MAX_FILE_SIZE = positiveInt(
  process.env.SENDERZ_MAX_FILE_SIZE,
  20 * 1024 * 1024 * 1024,
);
export const ROOM_CLOSE_ROTATION_DELAY_MS = positiveInt(
  process.env.SENDERZ_ROOM_CLOSE_ROTATION_DELAY_MS ||
    process.env.SENDERZ_HOST_CLOSE_ROTATION_DELAY_MS,
  5000,
);

export function ensureDirs() {
  for (const dir of [DATA_DIR, OUTBOX_DIR, TEMP_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
