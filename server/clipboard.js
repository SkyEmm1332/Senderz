import { CLIPBOARD_FILE } from './config.js';
import { readJson, writeJson } from './store.js';

const EMPTY = { text: '', updatedAt: null, updatedBy: null };

function load() {
  const raw = readJson(CLIPBOARD_FILE, {});
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  if (typeof raw.text === 'string') return {};
  return raw;
}

let states = load();

export function getClipboard(sessionId) {
  if (!sessionId) return { ...EMPTY };
  return states[sessionId] || { ...EMPTY };
}

export function setClipboard(sessionId, text, by) {
  if (!sessionId) return { ...EMPTY };
  states[sessionId] = {
    text: String(text ?? ''),
    updatedAt: new Date().toISOString(),
    updatedBy: by || null,
  };
  writeJson(CLIPBOARD_FILE, states);
  return states[sessionId];
}

export function clearClipboard(sessionId) {
  if (sessionId && states[sessionId]) {
    delete states[sessionId];
    writeJson(CLIPBOARD_FILE, states);
  }
}
