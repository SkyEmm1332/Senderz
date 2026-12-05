import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const ROOT_DIR = path.resolve(__dirname, '..');
export const PUBLIC_DIR = path.join(ROOT_DIR, 'public');

export const DATA_DIR = process.env.PHONEBRIDGE_DATA || path.join(ROOT_DIR, 'data');
export const UPLOAD_DIR = path.join(DATA_DIR, 'uploads');
export const OUTBOX_DIR = path.join(DATA_DIR, 'outbox');
export const DEVICES_FILE = path.join(DATA_DIR, 'devices.json');
export const HISTORY_FILE = path.join(DATA_DIR, 'history.jsonl');
export const CLIPBOARD_FILE = path.join(DATA_DIR, 'clipboard.json');
export const HOST_TOKEN_FILE = path.join(DATA_DIR, 'host-token');
export const INBOX_INDEX_DIR = path.join(DATA_DIR, 'inbox-index');

export const INBOX_DIR =
  process.env.PHONEBRIDGE_INBOX || path.join(os.homedir(), 'Downloads', 'PhoneDrop');

export const PORT = Number(process.env.PORT || process.env.PHONEBRIDGE_PORT || 4790);
export const CHUNK_SIZE = 4 * 1024 * 1024;
export const PAIRING_TTL_MS = 10 * 60 * 1000;

export function ensureDirs() {
  for (const dir of [DATA_DIR, UPLOAD_DIR, OUTBOX_DIR, INBOX_DIR, INBOX_INDEX_DIR]) {
    fs.mkdirSync(dir, { recursive: true });
  }
}
