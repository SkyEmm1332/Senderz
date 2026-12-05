import crypto from 'node:crypto';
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

export function listHistory(limit = 200, sessionId = null) {
  const all = readJsonl(HISTORY_FILE, 100000);
  if (!sessionId) return all.slice(0, limit);
  return all
    .filter(
      (entry) =>
        entry.sessionId === sessionId ||
        entry.targetDeviceId === sessionId ||
        entry.deviceId === sessionId,
    )
    .slice(0, limit);
}
