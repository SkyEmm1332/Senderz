import crypto from 'node:crypto';
import fs from 'node:fs';
import { HISTORY_FILE } from './config.js';
import { appendJsonl, readJsonl } from './store.js';

export function addHistory(entry) {
  const record = {
    id: crypto.randomUUID(),
    time: new Date().toISOString(),
    ...entry,
  };
  appendJsonl(HISTORY_FILE, record);
  return record;
}

function belongsTo(entry, sessionId) {
  return (
    entry.sessionId === sessionId ||
    entry.targetDeviceId === sessionId ||
    entry.deviceId === sessionId
  );
}

export function listHistory(limit = 200, sessionId = null) {
  if (!sessionId) return [];
  return readJsonl(HISTORY_FILE, 100000)
    .filter((entry) => belongsTo(entry, sessionId))
    .slice(0, limit);
}

export function clearHistory(sessionId) {
  if (!sessionId) return false;
  const all = readJsonl(HISTORY_FILE, 100000);
  const kept = all.filter((entry) => !belongsTo(entry, sessionId));
  if (kept.length === all.length) return false;
  const content = kept.length ? `${kept.map((entry) => JSON.stringify(entry)).join('\n')}\n` : '';
  fs.writeFileSync(HISTORY_FILE, content);
  return true;
}
