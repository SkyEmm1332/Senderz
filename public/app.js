const TOKEN_KEY = 'phonebridge.token';
const HOST_TOKEN_KEY = 'phonebridge.hostToken';
const RESUME_KEY = 'phonebridge.resume';
const SESSION_KEY = 'phonebridge.session';
const PUBLIC_BASE_KEY = 'phonebridge.publicBase';
const INBOX_DB_NAME = 'phonebridge';
const INBOX_DB_STORE = 'handles';
const INBOX_DIR_KEY = 'inboxDir';
const SAVED_INBOX_PREFIX = 'phonebridge.savedInbox.';
const HOSTNAMES = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);
const IS_LOCAL_PAGE = HOSTNAMES.has(location.hostname);

const $ = (selector) => document.querySelector(selector);
const $$ = (selector) => [...document.querySelectorAll(selector)];

let token = localStorage.getItem(TOKEN_KEY) || '';
let hostToken = localStorage.getItem(HOST_TOKEN_KEY) || '';
let me = null;
let isHost = HOSTNAMES.has(location.hostname) || Boolean(hostToken);
let socket = null;
let reconnectTimer = null;
let hasShownPairingHint = false;
let pairingTabAutoOpened = false;
let selectedSessionId = localStorage.getItem(SESSION_KEY) || '';
let activeBatch = null;
let currentDirection = isHost ? 'toPhone' : 'toPC';
let selectedTargetId = '';
let roomMembers = [];
let knownDevices = [];
let detectedModel = '';
let currentInvite = null;
let creatingGuest = false;
let inboxDirHandle = null;
let autoReceivePermission = 'none';
let autoReceiveBusy = false;
let autoReceivePending = false;
let lastReceivePromptSignature = '';
let inboxRequestSeq = 0;
let devicesRequestSeq = 0;

class UploadCanceled extends Error {}

function authHeaders(extra = {}) {
  const headers = { ...extra };
  if (isHost) {
    if (hostToken) headers['x-host-token'] = hostToken;
    if (selectedSessionId) headers['x-session-id'] = selectedSessionId;
    return headers;
  }
  if (token) headers['x-device-token'] = token;
  return headers;
}

function authQuery() {
  const params = new URLSearchParams();
  if (isHost) {
    if (hostToken) params.set('host', hostToken);
  } else if (token) {
    params.set('token', token);
  }
  return params.toString();
}

async function api(path, options = {}) {
  const headers = authHeaders(options.headers || {});
  if (typeof options.body === 'string' && !headers['Content-Type']) {
    headers['Content-Type'] = 'application/json';
  }
  const response = await fetch(path, { ...options, headers });
  let data = null;
  try {
    data = await response.json();
  } catch {
    // no JSON body
  }
  if (!response.ok) {
    const error = new Error((data && data.error) || `Erreur ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function setToken(value) {
  token = value || '';
  if (token) localStorage.setItem(TOKEN_KEY, token);
  else localStorage.removeItem(TOKEN_KEY);
}

function clearToken() {
  setToken('');
}

function handleAuthError(error) {
  if (!error || error.status !== 401) return false;
  if (hostToken) {
    hostToken = '';
    localStorage.removeItem(HOST_TOKEN_KEY);
    isHost = HOSTNAMES.has(location.hostname);
    clearToken();
    showPairing('Lien hôte invalide ou expiré. Ouvrez le lien hôte fourni par l’ordinateur principal.');
    return true;
  }
  if (!isHost) {
    clearToken();
    me = null;
    createGuest();
    return true;
  }
  return false;
}

function guessName() {
  const ua = navigator.userAgent;
  if (/Android/i.test(ua)) return 'Téléphone Android';
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/iPod/i.test(ua)) return 'iPod';
  if (/Windows|Macintosh|Linux|CrOS/i.test(ua)) return 'Ordinateur';
  return 'Appareil';
}

async function detectDeviceModel() {
  const ua = navigator.userAgent;
  let model = '';
  try {
    if (navigator.userAgentData && navigator.userAgentData.getHighEntropyValues) {
      const data = await navigator.userAgentData.getHighEntropyValues(['model']);
      if (data && data.model) model = data.model;
    }
  } catch {
    // high entropy hints are optional
  }
  if (!model) {
    const android = ua.match(/Android[^;]*;\s*([^;)]+?)(?:\s+Build\/[^;)]*)?\)/i);
    if (android && android[1] && android[1].trim().toLowerCase() !== 'wv') {
      model = android[1].trim();
    } else if (/iPhone/i.test(ua)) {
      model = 'iPhone';
    } else if (/iPad/i.test(ua)) {
      model = 'iPad';
    } else if (/iPod/i.test(ua)) {
      model = 'iPod';
    } else if (/Windows/i.test(ua)) {
      model = 'PC Windows';
    } else if (/Macintosh/i.test(ua)) {
      model = 'Mac';
    } else if (/Linux|CrOS/i.test(ua)) {
      model = 'PC Linux';
    }
  }
  detectedModel = String(model || guessName()).slice(0, 40);
}

function currentDeviceModel() {
  return detectedModel || guessName();
}

function shortDeviceId(id) {
  return String(id || '').replace(/-/g, '').slice(0, 4).toUpperCase();
}

function defaultDeviceName(name) {
  return /^(Téléphone Android|iPhone|iPad|iPod|Ordinateur|Appareil|PC Windows|Mac|PC Linux)$/i.test(
    String(name || '').trim(),
  );
}

function deviceModelName(device) {
  return String((device && (device.model || device.name)) || 'Appareil').trim();
}

function deviceDisplayName(device) {
  if (!device) return 'Appareil';
  const model = deviceModelName(device);
  const name = String(device.name || '').trim();
  const all = knownDevices.length ? knownDevices : [device];
  const sameModel = all.filter(
    (item) => deviceModelName(item).toLowerCase() === model.toLowerCase(),
  );
  if (sameModel.length > 1) {
    const custom = name && !defaultDeviceName(name) && name.toLowerCase() !== model.toLowerCase();
    const duplicateCustom =
      custom &&
      sameModel.some(
        (item) =>
          item.id !== device.id &&
          String(item.name || '').trim().toLowerCase() === name.toLowerCase(),
      );
    if (custom && !duplicateCustom) return name;
    return `${model} · ${shortDeviceId(device.id)}`;
  }
  return model;
}

function storedDeviceLabel(name, id) {
  const known = knownDevices.find((device) => device.id === id);
  if (known) return deviceDisplayName(known);
  return String(name || 'Appareil').trim();
}

function updateSelfDeviceLabel() {
  const label = $('#deviceLabel');
  if (!label) return;
  if (!me) {
    label.textContent = '';
  } else if (me.host) {
    label.textContent = 'Ordinateur hôte';
  } else {
    label.textContent = deviceDisplayName(me);
  }
}

async function syncOwnModel() {
  if (!me || me.host || me.model || !detectedModel) return;
  try {
    const updated = await api(`/api/devices/${encodeURIComponent(me.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ model: detectedModel }),
    });
    me = { ...me, ...updated };
  } catch {
    // model is optional
  }
}

function fmtSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['o', 'Ko', 'Mo', 'Go', 'To'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  const rounded = index === 0 ? Math.round(value) : value.toFixed(1);
  return `${String(rounded).replace('.', ',')} ${units[index]}`;
}

function fmtDate(iso) {
  if (!iso) return '';
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleString('fr-FR', { dateStyle: 'short', timeStyle: 'short' });
}

let toastTimer = null;
function toast(message, kind = '') {
  const el = $('#toast');
  el.textContent = message;
  el.className = `toast ${kind}`.trim();
  el.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add('hidden'), 3200);
}

function setOnline(online) {
  $('#statusDot').classList.toggle('online', online);
  $('#statusText').textContent = online ? 'Connecté' : 'Hors ligne';
}

function idbOpen() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(INBOX_DB_NAME, 1);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(INBOX_DB_STORE)) {
        db.createObjectStore(INBOX_DB_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function idbGet(key) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(INBOX_DB_STORE, 'readonly');
    const request = transaction.objectStore(INBOX_DB_STORE).get(key);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error);
  });
}

async function idbPut(key, value) {
  const db = await idbOpen();
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(INBOX_DB_STORE, 'readwrite');
    transaction.objectStore(INBOX_DB_STORE).put(value, key);
    transaction.oncomplete = () => resolve();
    transaction.onerror = () => reject(transaction.error);
  });
}

function savedInboxKey() {
  const scope = isHost ? selectedSessionId || 'host' : (me && me.id) || 'device';
  return `${SAVED_INBOX_PREFIX}${scope}`;
}

function readSavedInbox() {
  try {
    const raw = localStorage.getItem(savedInboxKey());
    const values = raw ? JSON.parse(raw) : [];
    return new Set(Array.isArray(values) ? values : []);
  } catch {
    return new Set();
  }
}

function writeSavedInbox(values) {
  try {
    localStorage.setItem(savedInboxKey(), JSON.stringify([...values].slice(-5000)));
  } catch {
    // ignore quota errors
  }
}

function usesAutoReceive() {
  return IS_LOCAL_PAGE || 'showDirectoryPicker' in window;
}

function updateAutoReceiveUi() {
  const hint = $('#autoReceiveHint');
  const button = $('#autoReceiveBtn');
  if (!hint || !button) return;
  if (IS_LOCAL_PAGE) {
    hint.textContent = 'Mode local : les fichiers sont déjà enregistrés dans Téléchargements\\PhoneDrop.';
    button.classList.add('hidden');
    return;
  }
  if (!('showDirectoryPicker' in window)) {
    hint.textContent = 'Réception automatique non disponible dans ce navigateur. Utilise « Télécharger ».';
    button.classList.add('hidden');
    return;
  }
  button.classList.remove('hidden');
  if (!inboxDirHandle) {
    hint.textContent = 'Choisis ton dossier Téléchargements : PhoneDrop sera créé automatiquement. Garde cet onglet ouvert pour recevoir les fichiers.';
    button.textContent = 'Activer PhoneDrop';
    return;
  }
  if (autoReceivePermission === 'granted') {
    const folder = inboxDirHandle.name.toLowerCase() === 'phonedrop' ? inboxDirHandle.name : `${inboxDirHandle.name}\\PhoneDrop`;
    hint.textContent = `Réception automatique activée vers « ${folder} ». Garde cet onglet ouvert pour recevoir les fichiers.`;
    button.textContent = 'Changer';
    return;
  }
  hint.textContent = `Autorise l’accès au dossier « ${inboxDirHandle.name} » pour recevoir les fichiers.`;
  button.textContent = 'Autoriser';
}

async function initAutoReceive() {
  if (IS_LOCAL_PAGE) {
    updateAutoReceiveUi();
    return;
  }
  if (!('showDirectoryPicker' in window)) {
    autoReceivePermission = 'unsupported';
    updateAutoReceiveUi();
    return;
  }
  try {
    const handle = await idbGet(INBOX_DIR_KEY);
    if (!handle) {
      autoReceivePermission = 'none';
      updateAutoReceiveUi();
      return;
    }
    inboxDirHandle = handle;
    autoReceivePermission =
      typeof handle.queryPermission === 'function'
        ? await handle.queryPermission({ mode: 'readwrite' })
        : 'granted';
  } catch {
    autoReceivePermission = 'none';
  }
  updateAutoReceiveUi();
}

async function chooseInboxDir() {
  if (!('showDirectoryPicker' in window)) {
    toast('Réception automatique non disponible dans ce navigateur.', 'bad');
    return;
  }
  try {
    const handle = await window.showDirectoryPicker({
      id: 'phonebridge-inbox',
      mode: 'readwrite',
      startIn: 'downloads',
    });
    inboxDirHandle = handle;
    autoReceivePermission =
      typeof handle.queryPermission === 'function'
        ? await handle.queryPermission({ mode: 'readwrite' })
        : 'granted';
    try {
      await idbPut(INBOX_DIR_KEY, handle);
    } catch {
      // the handle still works for this session
    }
    updateAutoReceiveUi();
    toast('Réception automatique activée dans PhoneDrop.');
    await loadInbox();
  } catch (error) {
    if (error && error.name === 'AbortError') return;
    toast((error && error.message) || 'Dossier non sélectionné.', 'bad');
  }
}

async function handleAutoReceiveClick() {
  if (!('showDirectoryPicker' in window)) {
    toast('Réception automatique non disponible dans ce navigateur.', 'bad');
    return;
  }
  if (!inboxDirHandle) {
    await chooseInboxDir();
    return;
  }
  if (autoReceivePermission === 'granted') {
    await chooseInboxDir();
    return;
  }
  try {
    autoReceivePermission =
      typeof inboxDirHandle.requestPermission === 'function'
        ? await inboxDirHandle.requestPermission({ mode: 'readwrite' })
        : 'granted';
  } catch {
    autoReceivePermission = 'denied';
  }
  updateAutoReceiveUi();
  if (autoReceivePermission === 'granted') {
    toast('Réception automatique activée dans PhoneDrop.');
    await loadInbox();
  } else {
    toast('Autorisation du dossier refusée.', 'bad');
  }
}

function sanitizeName(value, fallback) {
  const cleaned = String(value || '')
    .replace(/[\u0000-\u001f<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 180);
  return cleaned || fallback;
}

function inboxFolderName(item) {
  const from = sanitizeName(item.from, 'Appareil');
  const scope = isHost ? selectedSessionId : me && me.id;
  const short = String(scope || '').slice(0, 6) || 'device';
  return `${from} - ${short}`;
}

async function uniqueInboxName(dir, name) {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  let candidate = name;
  for (let index = 1; index < 1000; index += 1) {
    try {
      await dir.getFileHandle(candidate);
    } catch (error) {
      if (error && error.name === 'NotFoundError') return candidate;
    }
    candidate = `${base} (${index})${extension}`;
  }
  return `${base} (${Date.now()})${extension}`;
}

async function downloadInboxBlob(item) {
  const query = authQuery();
  const response = await fetch(
    `/api/inbox/${encodeURIComponent(item.id)}/download${query ? `?${query}` : ''}`,
    { headers: authHeaders() },
  );
  if (!response.ok) throw new Error(`Téléchargement impossible (${response.status})`);
  return response.blob();
}

async function inboxBaseDir() {
  if (!inboxDirHandle) throw new Error('Dossier de réception non configuré.');
  if (inboxDirHandle.name.toLowerCase() === 'phonedrop') return inboxDirHandle;
  return inboxDirHandle.getDirectoryHandle('PhoneDrop', { create: true });
}

async function saveInboxBlob(item, blob) {
  const base = await inboxBaseDir();
  const folder = await base.getDirectoryHandle(inboxFolderName(item), { create: true });
  const fileName = sanitizeName(item.name, 'fichier');
  const finalName = await uniqueInboxName(folder, fileName);
  const fileHandle = await folder.getFileHandle(finalName, { create: true });
  const writable = await fileHandle.createWritable();
  await writable.write(blob);
  await writable.close();
  return finalName;
}

async function autoSaveInbox(items) {
  if (IS_LOCAL_PAGE || !inboxDirHandle || !me) return;
  if (isHost && !selectedSessionId) return;
  if (autoReceiveBusy) {
    autoReceivePending = true;
    return;
  }
  let permission = autoReceivePermission;
  try {
    if (typeof inboxDirHandle.queryPermission === 'function') {
      permission = await inboxDirHandle.queryPermission({ mode: 'readwrite' });
    }
  } catch {
    permission = 'denied';
  }
  autoReceivePermission = permission;
  if (permission !== 'granted') {
    updateAutoReceiveUi();
    return;
  }
  autoReceiveBusy = true;
  const saved = readSavedInbox();
  try {
    for (const item of items) {
      if (saved.has(item.id)) continue;
      const blob = await downloadInboxBlob(item);
      const name = await saveInboxBlob(item, blob);
      saved.add(item.id);
      writeSavedInbox(saved);
      toast(`Reçu sur ce PC : ${name}`);
    }
  } catch (error) {
    toast((error && error.message) || 'Échec de la réception automatique.', 'bad');
  } finally {
    autoReceiveBusy = false;
    if (autoReceivePending) {
      autoReceivePending = false;
      await loadInbox();
    }
  }
}

function bindAutoReceive() {
  const button = $('#autoReceiveBtn');
  if (button) button.addEventListener('click', handleAutoReceiveClick);

  const allow = $('#receivePermissionAllow');
  if (allow) {
    allow.addEventListener('click', async () => {
      await handleAutoReceiveClick();
      if (autoReceivePermission === 'granted') {
        lastReceivePromptSignature = receivePromptSignature();
        hideReceivePermission();
        await loadInbox();
      }
    });
  }

  const later = $('#receivePermissionLater');
  if (later) {
    later.addEventListener('click', () => {
      lastReceivePromptSignature = receivePromptSignature();
      hideReceivePermission();
      toast('Tu pourras activer PhoneDrop depuis l’onglet Transferts.');
    });
  }
}

function receivePromptSignature() {
  if (isHost) return selectedSessionId ? `host:${selectedSessionId}` : '';
  return roomMembers.length ? `room:${roomMembers.map((member) => member.id).sort().join(',')}` : '';
}

function hideReceivePermission() {
  const modal = $('#receivePermission');
  if (modal) modal.classList.add('hidden');
}

function maybePromptReceivePermission() {
  if (IS_LOCAL_PAGE || !usesAutoReceive()) return;
  const modal = $('#receivePermission');
  if (!modal || !modal.classList.contains('hidden')) return;
  if (!isHost && me && me.legacy) return;
  const connected = isHost ? Boolean(selectedSessionId) : roomMembers.length > 0;
  if (!connected) return;
  if (inboxDirHandle && autoReceivePermission === 'granted') return;
  const signature = receivePromptSignature();
  if (!signature || signature === lastReceivePromptSignature) return;
  modal.classList.remove('hidden');
}

function activateTab(name) {
  for (const tab of $$('.tab')) tab.classList.toggle('active', tab.dataset.tab === name);
  for (const panel of $$('.tabpanel')) panel.classList.remove('active');
  const panel = $(`#tab-${name}`);
  if (panel) panel.classList.add('active');
}

function setupTabs() {
  for (const tab of $$('.tab')) {
    tab.addEventListener('click', () => {
      pairingTabAutoOpened = false;
      activateTab(tab.dataset.tab);
    });
  }
}

async function init() {
  await detectDeviceModel();
  setupTabs();
  bindPairForm();
  bindTransfers();
  bindClipboard();
  bindDevices();
  bindAutoReceive();

  const params = new URLSearchParams(location.search);
  const hostParam = params.get('host');
  if (hostParam) {
    isHost = true;
    currentDirection = 'toPhone';
    if (!HOSTNAMES.has(location.hostname)) {
      hostToken = hostParam;
      localStorage.setItem(HOST_TOKEN_KEY, hostToken);
    }
    params.delete('host');
    const query = params.toString();
    history.replaceState({}, '', `${location.pathname}${query ? `?${query}` : ''}${location.hash}`);
  }

  if (isHost) {
    try {
      me = await api('/api/me');
    } catch (error) {
      if (!handleAuthError(error)) showPairing(error.message);
      return;
    }
    await enterApp();
    return;
  }

  const pairParam = params.get('pair');
  const joinParam = params.get('join');

  if (joinParam) {
    await joinWithToken(joinParam);
    return;
  }

  if (token) {
    try {
      me = await api('/api/me');
      currentDirection = 'toPC';
      await enterApp();
      return;
    } catch {
      clearToken();
    }
  }

  if (pairParam) {
    await pairWithToken(pairParam);
    return;
  }

  await createGuest();
}

async function createGuest() {
  if (creatingGuest) return;
  creatingGuest = true;
  try {
    const device = await api('/api/guest', {
      method: 'POST',
      body: JSON.stringify({ name: guessName(), model: currentDeviceModel() }),
    });
    setToken(device.token);
    me = device;
    await enterApp();
  } catch (error) {
    showPairing((error && error.message) || 'Impossible de créer la session.');
  } finally {
    creatingGuest = false;
  }
}

async function joinWithToken(joinToken) {
  try {
    const device = await api('/api/invite/join', {
      method: 'POST',
      body: JSON.stringify({ token: joinToken, name: guessName(), model: currentDeviceModel() }),
    });
    setToken(device.token);
    me = device;
    selectedTargetId = '';
    const url = new URL(location.href);
    url.searchParams.delete('join');
    history.replaceState({}, '', `${url.pathname}${url.search}`);
    await enterApp();
  } catch (error) {
    toast((error && error.message) || 'Lien de connexion invalide.', 'bad');
    const url = new URL(location.href);
    url.searchParams.delete('join');
    history.replaceState({}, '', `${url.pathname}${url.search}`);
    if (token) {
      try {
        me = await api('/api/me');
        await enterApp();
        return;
      } catch {
        clearToken();
      }
    }
    await createGuest();
  }
}

async function pairWithToken(pairToken) {
  try {
    const device = await api('/api/pair', {
      method: 'POST',
      body: JSON.stringify({ pairToken, name: guessName(), model: currentDeviceModel() }),
    });
    setToken(device.token);
    me = device;
    const url = new URL(location.href);
    url.searchParams.delete('pair');
    history.replaceState({}, '', `${url.pathname}${url.search}`);
    await enterApp();
  } catch (error) {
    showPairing(error.message);
  }
}

function showPairing(message, tone = 'error') {
  $('#mainView').classList.add('hidden');
  $('#pairingView').classList.remove('hidden');
  const error = $('#pairError');
  const notice = $('#pairNotice');
  if (notice) notice.classList.add('hidden');
  if (message && tone === 'info') {
    error.classList.add('hidden');
    if (notice) {
      notice.textContent = message;
      notice.classList.remove('hidden');
    }
  } else if (message) {
    error.textContent = message;
    error.classList.remove('hidden');
  } else {
    error.classList.add('hidden');
  }
  const createGuestBtn = $('#createGuestBtn');
  if (createGuestBtn) createGuestBtn.classList.toggle('hidden', isHost);
  const pin = $('#pinInput');
  if (pin) pin.focus();
}

async function enterApp() {
  knownDevices = [];
  roomMembers = [];
  const legacy = !isHost && me && me.legacy;
  currentDirection = isHost ? 'toPhone' : legacy ? 'toPC' : 'toPeer';
  await syncOwnModel();
  $('#pairingView').classList.add('hidden');
  $('#mainView').classList.remove('hidden');
  updateSelfDeviceLabel();
  $('#hostPairCard').classList.toggle('hidden', !isHost);
  $('#guestInviteCard').classList.toggle('hidden', isHost || legacy);
  $('#sessionWrap').classList.toggle('hidden', !isHost);
  $('#targetRow').classList.toggle('hidden', isHost || legacy);
  $('#disconnectBtn').classList.toggle('hidden', isHost);
  $('#outboxCard').classList.toggle('hidden', !isHost);
  $('#inboxCard').classList.remove('hidden');
  $('#leaveRoomBtn').classList.toggle('hidden', isHost || legacy);
  $('#devicesTitle').textContent = isHost ? 'Appareils appairés' : 'Appareils connectés';
  $('#inboxHint').textContent = isHost
    ? 'Fichiers envoyés par le téléphone sélectionné, téléchargeables ici.'
    : 'Fichiers envoyés par les appareils de cette connexion.';
  $('#sendTitle').textContent = isHost
    ? 'Envoyer vers le téléphone'
    : legacy
      ? 'Envoyer vers l’ordinateur'
      : 'Envoyer un fichier';
  $('#sendHint').textContent = isHost
    ? 'Les fichiers apparaîtront dans « Fichiers disponibles » du téléphone sélectionné.'
    : legacy
      ? 'Les fichiers sont enregistrés dans Téléchargements\\PhoneDrop.'
      : 'Choisissez un destinataire connecté avant d’envoyer.';
  $('#outboxHint').textContent = isHost
    ? 'Fichiers mis à disposition du téléphone sélectionné.'
    : '';

  await initAutoReceive();
  connectSocket();
  await loadDevices();
  await Promise.all([loadHistory(), loadOutbox(), loadInbox(), loadClipboard()]);
  if (isHost) {
    await loadHostInfo();
    await loadPairingInfo();
  } else if (!legacy) {
    await loadInvite();
  }
}

function bindPairForm() {
  const createGuestBtn = $('#createGuestBtn');
  if (createGuestBtn) {
    createGuestBtn.addEventListener('click', async () => {
      createGuestBtn.disabled = true;
      try {
        await createGuest();
      } finally {
        createGuestBtn.disabled = false;
      }
    });
  }

  $('#pairForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const pin = $('#pinInput').value.trim();
    const name = $('#nameInput').value.trim() || guessName();
    const error = $('#pairError');
    if (!/^\d{6}$/.test(pin)) {
      error.textContent = 'Le code doit contenir 6 chiffres.';
      error.classList.remove('hidden');
      return;
    }
    try {
      const device = await api('/api/pair', {
        method: 'POST',
        body: JSON.stringify({ pin, name, model: currentDeviceModel() }),
      });
      setToken(device.token);
      me = device;
      await enterApp();
    } catch (err) {
      error.textContent = err.message;
      error.classList.remove('hidden');
    }
  });
}

function connectSocket() {
  if (socket) {
    try {
      socket.close();
    } catch {
      // ignore
    }
  }
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const params = new URLSearchParams();
  if (isHost) {
    if (hostToken) params.set('host', hostToken);
  } else if (token) {
    params.set('token', token);
  }
  const query = params.toString() ? `?${params.toString()}` : '';
  socket = new WebSocket(`${proto}://${location.host}/ws${query}`);

  socket.addEventListener('open', () => setOnline(true));
  socket.addEventListener('error', () => setOnline(false));
  socket.addEventListener('close', (event) => {
    setOnline(false);
    if (event.code === 4001) {
      if (hostToken) {
        hostToken = '';
        localStorage.removeItem(HOST_TOKEN_KEY);
        isHost = HOSTNAMES.has(location.hostname);
        clearToken();
        showPairing('Lien hôte invalide ou expiré. Ouvrez le lien hôte fourni par l’ordinateur principal.');
        return;
      }
      if (!isHost) {
        clearToken();
        me = null;
        selectedTargetId = '';
        roomMembers = [];
        currentInvite = null;
        lastReceivePromptSignature = '';
        hideReceivePermission();
        $('#deviceLabel').textContent = '';
        showPairing('Ta connexion a été déconnectée. Rejoins une connexion ou crées-en une nouvelle.', 'info');
      }
      return;
    }
    if (!isHost && !token) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connectSocket, 2500);
  });
  socket.addEventListener('message', (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (message.event === 'clipboard') {
      const sessionId = message.data && message.data.sessionId;
      if (!isHost) renderClipboard(message.data);
      else if (!sessionId || sessionId === selectedSessionId) renderClipboard(message.data);
    } else if (message.event === 'history') {
      loadHistory();
    } else if (message.event === 'outbox') {
      loadOutbox();
    } else if (message.event === 'inbox') {
      loadInbox();
    } else if (message.event === 'devices') {
      loadDevices();
    }
  });
}

async function loadDevices() {
  const requestSeq = ++devicesRequestSeq;
  try {
    const devices = await api('/api/devices');
    if (requestSeq !== devicesRequestSeq) return;
    knownDevices = devices;
    roomMembers = devices.filter((device) => !me || device.id !== me.id);
    updateSelfDeviceLabel();
    renderDevices(devices);
    renderTargetSelector(roomMembers);
    const changed = renderSessionSelector(devices);
    if (changed) await refreshScoped();
    if (isHost && devices.length === 0 && !hasShownPairingHint) {
      hasShownPairingHint = true;
      pairingTabAutoOpened = true;
      activateTab('devices');
    } else if (isHost && devices.length > 0 && pairingTabAutoOpened) {
      pairingTabAutoOpened = false;
      activateTab('transfers');
    }
    maybePromptReceivePermission();
  } catch (error) {
    handleAuthError(error);
  }
}

function renderTargetSelector(members) {
  if (isHost) return;
  if (me && me.legacy) {
    $('#targetRow').classList.add('hidden');
    return;
  }
  const select = $('#targetSelect');
  const hint = $('#targetHint');
  if (!select) return;
  const previous = selectedTargetId;
  select.innerHTML = '';
  if (!members.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = 'Aucun appareil connecté';
    select.append(option);
    select.disabled = true;
    selectedTargetId = '';
    if (hint) hint.textContent = 'Ouvrez l’onglet Appareils pour connecter un téléphone ou un autre ordinateur.';
    return;
  }
  select.disabled = false;
  for (const member of members) {
    const option = document.createElement('option');
    option.value = member.id;
    option.textContent = deviceDisplayName(member);
    select.append(option);
  }
  if (!members.some((member) => member.id === selectedTargetId)) {
    selectedTargetId = members[0].id;
  }
  select.value = selectedTargetId;
  if (hint) {
    const target = members.find((member) => member.id === selectedTargetId);
    hint.textContent = target ? `Les fichiers seront envoyés à « ${deviceDisplayName(target)} ».` : '';
  }
  currentDirection = 'toPeer';
  if (previous !== selectedTargetId) renderSendHint();
}

function renderSendHint() {
  if (isHost) return;
  if (me && me.legacy) {
    $('#sendHint').textContent = 'Les fichiers sont enregistrés dans Téléchargements\\PhoneDrop.';
    return;
  }
  const target = roomMembers.find((member) => member.id === selectedTargetId);
  $('#sendHint').textContent = target
    ? `Envoi vers « ${deviceDisplayName(target)} ».`
    : 'Connectez un appareil pour commencer.';
}

function renderSessionSelector(devices) {
  if (!isHost) return false;
  const select = $('#sessionSelect');
  const before = selectedSessionId;
  select.innerHTML = '';

  if (!devices.length) {
    const option = document.createElement('option');
    option.value = '';
    option.textContent = 'Aucun téléphone appairé';
    select.append(option);
    select.disabled = true;
    selectedSessionId = '';
    localStorage.removeItem(SESSION_KEY);
    return before !== '';
  }

  select.disabled = false;
  for (const device of devices) {
    const option = document.createElement('option');
    option.value = device.id;
    option.textContent = deviceDisplayName(device);
    select.append(option);
  }
  if (!devices.some((device) => device.id === selectedSessionId)) {
    selectedSessionId = devices[0].id;
  }
  select.value = selectedSessionId;
  localStorage.setItem(SESSION_KEY, selectedSessionId);
  return before !== selectedSessionId;
}

async function refreshScoped() {
  await Promise.all([loadHistory(), loadOutbox(), loadInbox(), loadClipboard()]);
}

async function loadHistory() {
  try {
    renderHistory(await api('/api/history'));
  } catch (error) {
    handleAuthError(error);
  }
}

async function loadOutbox() {
  try {
    renderOutbox(await api('/api/outbox'));
  } catch (error) {
    handleAuthError(error);
  }
}

async function loadInbox() {
  const requestSeq = ++inboxRequestSeq;
  try {
    const items = await api('/api/inbox');
    if (requestSeq !== inboxRequestSeq) return items;
    const card = $('#inboxCard');
    if (card) card.classList.remove('hidden');
    renderInbox(items);
    maybePromptReceivePermission();
    await autoSaveInbox(items);
    return items;
  } catch (error) {
    handleAuthError(error);
    return [];
  }
}

async function loadClipboard() {
  try {
    renderClipboard(await api('/api/clipboard'));
  } catch (error) {
    handleAuthError(error);
  }
}

async function loadHostInfo() {
  try {
    const info = await api('/api/info');
    $('#inboxInfo').textContent = `Les fichiers reçus sont enregistrés dans : ${info.inboxDir}`;
  } catch {
    // ignore
  }
}

async function loadPairingInfo() {
  const saved = localStorage.getItem(PUBLIC_BASE_KEY) || '';
  try {
    const query = saved ? `?base=${encodeURIComponent(saved)}` : '';
    renderPairing(await api(`/api/pairing-info${query}`));
  } catch {
    try {
      if (saved) localStorage.removeItem(PUBLIC_BASE_KEY);
      renderPairing(await api('/api/pairing-info'));
    } catch {
      // ignore
    }
  }
}

async function loadInvite() {
  if (isHost || (me && me.legacy)) return;
  try {
    currentInvite = await api('/api/invite', {
      method: 'POST',
      body: JSON.stringify({}),
    });
    renderInvite(currentInvite);
  } catch (error) {
    handleAuthError(error);
  }
}

function renderInvite(invite) {
  if (!invite) return;
  const image = $('#guestQrImage');
  if (image && invite.qr) image.src = invite.qr;
  const input = $('#guestJoinUrl');
  if (input) input.value = invite.joinUrl || '';
  const hint = $('#guestInviteHint');
  if (hint) {
    hint.textContent = invite.expiresAt
      ? `Lien valable jusqu’à ${new Date(invite.expiresAt).toLocaleTimeString('fr-FR')}.`
      : '';
  }
  const copy = $('#copyGuestJoinUrl');
  if (copy) {
    copy.onclick = async () => {
      const value = $('#guestJoinUrl').value;
      try {
        await navigator.clipboard.writeText(value);
        toast('Lien de connexion copié.', 'good');
      } catch {
        $('#guestJoinUrl').select();
        document.execCommand('copy');
        toast('Lien copié.', 'good');
      }
    };
  }
}

function renderPairing(info) {
  $('#pairPin').textContent = info.pin || '------';
  if (info.qr) $('#qrImage').src = info.qr;
  const joinUrl = info.joinUrl || '';
  $('#pairJoinUrl').value = joinUrl;

  const list = info.urls && info.urls.length ? info.urls : [info.primary];
  const select = $('#pairBase');
  select.innerHTML = '';
  for (const url of list) {
    const option = document.createElement('option');
    option.value = url;
    option.textContent = url;
    select.append(option);
  }
  select.value = info.primary;
  select.onchange = async () => {
    try {
      renderPairing(await api(`/api/pairing-info?base=${encodeURIComponent(select.value)}`));
    } catch (error) {
      toast(error.message, 'bad');
    }
  };

  const saved = localStorage.getItem(PUBLIC_BASE_KEY) || '';
  $('#pairBaseCustom').value = saved;

  $('#copyJoinUrl').onclick = async () => {
    try {
      await navigator.clipboard.writeText(joinUrl);
      toast('Lien d’appairage copié.', 'good');
    } catch {
      $('#pairJoinUrl').select();
      document.execCommand('copy');
      toast('Lien copié.', 'good');
    }
  };

  const hostLinkWrap = $('#hostLinkWrap');
  if (hostLinkWrap) {
    const showHostLink = isHost;
    hostLinkWrap.classList.toggle('hidden', !showHostLink);
    if (showHostLink) {
      $('#hostJoinUrl').value = info.hostJoinUrl || '';
      $('#copyHostUrl').onclick = async () => {
        const value = $('#hostJoinUrl').value;
        try {
          await navigator.clipboard.writeText(value);
          toast('Lien hôte copié.', 'good');
        } catch {
          $('#hostJoinUrl').select();
          document.execCommand('copy');
          toast('Lien hôte copié.', 'good');
        }
      };
    }
  }

  $('#pairBaseApply').onclick = async () => {
    const value = $('#pairBaseCustom').value.trim();
    try {
      if (!value) {
        localStorage.removeItem(PUBLIC_BASE_KEY);
        renderPairing(await api('/api/pairing-info'));
        toast('Adresse publique retirée.');
        return;
      }
      const data = await api(`/api/pairing-info?base=${encodeURIComponent(value)}`);
      localStorage.setItem(PUBLIC_BASE_KEY, data.primary);
      renderPairing(data);
      toast('Adresse publique appliquée.');
    } catch (error) {
      toast(error.message, 'bad');
    }
  };

  const urls = $('#pairUrls');
  urls.innerHTML = '';
  for (const url of list) {
    const link = document.createElement('a');
    link.href = url;
    link.textContent = url;
    link.target = '_blank';
    link.rel = 'noreferrer';
    urls.append(link);
  }
  if (info.expiresAt) {
    $('#pairExpiry').textContent = `Code valable jusqu’à ${new Date(info.expiresAt).toLocaleTimeString('fr-FR')}.`;
  }
}

function renderOutbox(items) {
  const list = $('#outboxList');
  list.innerHTML = '';
  for (const item of items) {
    const li = document.createElement('li');

    const main = document.createElement('div');
    main.className = 'item-main';
    const name = document.createElement('div');
    name.className = 'item-name';
    name.textContent = item.name;
    const sub = document.createElement('div');
    sub.className = 'item-sub';
    sub.textContent = `${fmtSize(item.size)} • ${fmtDate(item.createdAt)}`;
    main.append(name, sub);

    const actions = document.createElement('div');
    actions.className = 'item-actions';

    const download = document.createElement('a');
    download.className = 'ghost small';
    download.textContent = 'Télécharger';
    const query = authQuery();
    download.href = `/api/outbox/${encodeURIComponent(item.id)}/download${query ? `?${query}` : ''}`;
    actions.append(download);

    if (isHost) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'danger small';
      remove.textContent = 'Supprimer';
      remove.addEventListener('click', async () => {
        try {
          await api(`/api/outbox/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
          await loadOutbox();
          toast('Fichier supprimé.');
        } catch (error) {
          toast(error.message, 'bad');
        }
      });
      actions.append(remove);
    }

    li.append(main, actions);
    list.append(li);
  }
}

function renderInbox(items) {
  const list = $('#inboxList');
  if (!list) return;
  list.innerHTML = '';
  for (const item of items) {
    const li = document.createElement('li');

    const main = document.createElement('div');
    main.className = 'item-main';
    const name = document.createElement('div');
    name.className = 'item-name';
    name.textContent = item.name;
    const sub = document.createElement('div');
    sub.className = 'item-sub';
    sub.textContent = `${fmtSize(item.size)} • ${fmtDate(item.createdAt)} • ${storedDeviceLabel(item.from || 'Téléphone', item.fromId)}`;
    main.append(name, sub);

    const actions = document.createElement('div');
    actions.className = 'item-actions';

    if (usesAutoReceive()) {
      li.append(main);
      list.append(li);
      continue;
    }

    const download = document.createElement('a');
    download.className = 'ghost small';
    download.textContent = 'Télécharger';
    const query = authQuery();
    download.href = `/api/inbox/${encodeURIComponent(item.id)}/download${query ? `?${query}` : ''}`;
    actions.append(download);

    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'danger small';
    remove.textContent = 'Supprimer';
    remove.addEventListener('click', async () => {
      try {
        await api(`/api/inbox/${encodeURIComponent(item.id)}`, { method: 'DELETE' });
        await loadInbox();
        toast('Fichier supprimé.');
      } catch (error) {
        toast(error.message, 'bad');
      }
    });
    actions.append(remove);

    li.append(main, actions);
    list.append(li);
  }
}

function renderHistory(items) {
  const list = $('#historyList');
  list.innerHTML = '';
  for (const item of items) {
    const li = document.createElement('li');

    const main = document.createElement('div');
    main.className = 'item-main';
    const name = document.createElement('div');
    name.className = 'item-name';
    name.textContent = item.name;
    const sub = document.createElement('div');
    sub.className = 'item-sub';
    let direction = item.direction === 'toPC' ? 'Téléphone → PC' : 'PC → Téléphone';
    if (item.direction === 'toPeer') {
      if (me && item.deviceId === me.id) {
        direction = `Envoyé à ${storedDeviceLabel(item.targetName || 'un appareil', item.targetDeviceId)}`;
      } else {
        direction = `Reçu de ${storedDeviceLabel(item.deviceName || 'un appareil', item.deviceId)}`;
      }
    }
    sub.textContent = `${direction} • ${fmtSize(item.size)} • ${fmtDate(item.time)}`;
    main.append(name, sub);

    const badge = document.createElement('span');
    badge.className = 'muted';
    badge.textContent = item.status === 'ok' ? 'OK' : 'Échec';

    li.append(main, badge);
    list.append(li);
  }
}

async function renameDevice(device) {
  const current =
    device.name && !defaultDeviceName(device.name) ? device.name : deviceModelName(device);
  const next = window.prompt('Nom de cet appareil', current);
  if (!next || !next.trim()) return;
  try {
    const updated = await api(`/api/devices/${encodeURIComponent(device.id)}`, {
      method: 'PATCH',
      body: JSON.stringify({ name: next.trim() }),
    });
    if (me && me.id === updated.id) me = { ...me, ...updated };
    await loadDevices();
    toast('Appareil renommé.');
  } catch (error) {
    toast(error.message, 'bad');
  }
}

function renderDevices(devices) {
  const list = $('#deviceList');
  list.innerHTML = '';
  for (const device of devices) {
    const li = document.createElement('li');

    const main = document.createElement('div');
    main.className = 'item-main';
    const name = document.createElement('div');
    name.className = 'item-name';
    name.textContent = deviceDisplayName(device);
    const sub = document.createElement('div');
    sub.className = 'item-sub';
    const self = me && device.id === me.id;
    sub.textContent = `${self ? 'Vous • ' : ''}Dernière connexion : ${fmtDate(device.lastSeen)}`;
    main.append(name, sub);

    li.append(main);

    const actions = document.createElement('div');
    actions.className = 'item-actions';

    if (isHost || self) {
      const rename = document.createElement('button');
      rename.type = 'button';
      rename.className = 'ghost small';
      rename.textContent = 'Renommer';
      rename.addEventListener('click', () => renameDevice(device));
      actions.append(rename);
    }

    if (isHost) {
      const remove = document.createElement('button');
      remove.type = 'button';
      remove.className = 'danger small';
      remove.textContent = 'Révoquer';
      remove.addEventListener('click', async () => {
        try {
          await api(`/api/devices/${encodeURIComponent(device.id)}`, { method: 'DELETE' });
          await loadDevices();
          toast('Appareil révoqué.');
        } catch (error) {
          toast(error.message, 'bad');
        }
      });
      actions.append(remove);
    }

    if (actions.children.length) li.append(actions);
    list.append(li);
  }
}

function renderClipboard(state) {
  $('#clipShared').value = (state && state.text) || '';
  $('#clipMeta').textContent =
    state && state.updatedAt
      ? `${state.updatedBy || 'Inconnu'} • ${fmtDate(state.updatedAt)}`
      : '';
}

function bindClipboard() {
  $('#clipSend').addEventListener('click', async () => {
    const text = $('#clipInput').value;
    try {
      const state = await api('/api/clipboard', {
        method: 'POST',
        body: JSON.stringify({ text }),
      });
      renderClipboard(state);
      $('#clipStatus').textContent = 'Envoyé.';
      toast('Presse-papiers envoyé.', 'good');
    } catch (error) {
      $('#clipStatus').textContent = `Erreur : ${error.message}`;
    }
  });

  $('#clipCopy').addEventListener('click', async () => {
    const text = $('#clipShared').value;
    try {
      await navigator.clipboard.writeText(text);
      toast('Copié dans le presse-papiers.', 'good');
    } catch {
      const field = $('#clipShared');
      field.focus();
      field.select();
      try {
        document.execCommand('copy');
        toast('Copié.', 'good');
      } catch {
        toast('Sélectionné : utilisez Copier (Ctrl+C).', 'bad');
      }
    }
  });

  $('#clipClear').addEventListener('click', () => {
    $('#clipInput').value = '';
    $('#clipInput').focus();
  });
}

function bindDevices() {
  const refreshPair = $('#refreshPair');
  if (refreshPair) {
    refreshPair.addEventListener('click', async () => {
      try {
        const typed = $('#pairBaseCustom') ? $('#pairBaseCustom').value.trim() : '';
        const base = typed || $('#pairBase').value;
        renderPairing(
          await api('/api/pairing/refresh', {
            method: 'POST',
            body: JSON.stringify({ base }),
          }),
        );
        toast('Nouveau code généré.');
      } catch (error) {
        toast(error.message, 'bad');
      }
    });
  }
  const refreshHistory = $('#refreshHistory');
  if (refreshHistory) refreshHistory.addEventListener('click', loadHistory);
  const refreshOutbox = $('#refreshOutbox');
  if (refreshOutbox) refreshOutbox.addEventListener('click', loadOutbox);
  const refreshInbox = $('#refreshInbox');
  if (refreshInbox) refreshInbox.addEventListener('click', loadInbox);

  const sessionSelect = $('#sessionSelect');
  if (sessionSelect) {
    sessionSelect.addEventListener('change', async () => {
      if (activeBatch && (activeBatch.status === 'running' || activeBatch.status === 'paused')) {
        sessionSelect.value = selectedSessionId;
        toast('Attendez la fin de l’envoi pour changer de téléphone.', 'bad');
        return;
      }
      selectedSessionId = sessionSelect.value;
      localStorage.setItem(SESSION_KEY, selectedSessionId);
      await refreshScoped();
    });
  }

  const targetSelect = $('#targetSelect');
  if (targetSelect) {
    targetSelect.addEventListener('change', () => {
      if (activeBatch && (activeBatch.status === 'running' || activeBatch.status === 'paused')) {
        targetSelect.value = selectedTargetId;
        toast('Attendez la fin de l’envoi pour changer de destinataire.', 'bad');
        return;
      }
      selectedTargetId = targetSelect.value;
      renderTargetSelector(roomMembers);
      renderSendHint();
    });
  }

  const refreshInvite = $('#refreshInvite');
  if (refreshInvite) {
    refreshInvite.addEventListener('click', async () => {
      await loadInvite();
      toast('Nouveau lien de connexion généré.');
    });
  }

  const leaveRoomBtn = $('#leaveRoomBtn');
  if (leaveRoomBtn) leaveRoomBtn.addEventListener('click', leaveRoom);

  const disconnectBtn = $('#disconnectBtn');
  if (disconnectBtn) disconnectBtn.addEventListener('click', disconnectDevice);
}

async function leaveRoom() {
  if (!window.confirm('Quitter cette connexion ? L’historique de cette connexion sera effacé.')) {
    return;
  }
  try {
    const result = await api('/api/room/leave', { method: 'POST' });
    if (result && result.device) me = result.device;
  } catch (error) {
    if (handleAuthError(error)) return;
    toast(error.message, 'bad');
    return;
  }
  selectedTargetId = '';
  roomMembers = [];
  currentInvite = null;
  await Promise.all([loadDevices(), loadHistory(), loadClipboard(), loadInbox()]);
  await loadInvite();
  toast('Vous avez quitté la connexion.');
}

async function disconnectDevice() {
  if (!window.confirm('Se déconnecter ? Cet appareil quittera la connexion et son historique sera effacé.')) return;
  try {
    await api('/api/logout', { method: 'POST' });
  } catch {
    // still clear locally
  }
  clearToken();
  clearTimeout(reconnectTimer);
  if (socket) {
    const closing = socket;
    socket = null;
    try {
      closing.close();
    } catch {
      // ignore
    }
  }
  me = null;
  selectedTargetId = '';
  selectedSessionId = '';
  roomMembers = [];
  currentInvite = null;
  lastReceivePromptSignature = '';
  hideReceivePermission();
  $('#deviceLabel').textContent = '';
  showPairing('Tu es déconnecté. Rejoins une connexion avec un code, ou crée une nouvelle connexion.', 'info');
  toast('Déconnecté.');
}

function bindTransfers() {
  const dropzone = $('#dropzone');

  dropzone.addEventListener('click', (event) => {
    if (event.target.closest('button')) return;
    $('#fileInput').click();
  });

  $('#pickFiles').addEventListener('click', (event) => {
    event.stopPropagation();
    $('#fileInput').click();
  });

  $('#pickFolder').addEventListener('click', (event) => {
    event.stopPropagation();
    $('#folderInput').click();
  });

  $('#fileInput').addEventListener('change', async (event) => {
    const files = [...event.target.files];
    event.target.value = '';
    await uploadBatch(files);
  });

  $('#folderInput').addEventListener('change', async (event) => {
    const files = [...event.target.files];
    event.target.value = '';
    await uploadBatch(files);
  });

  for (const type of ['dragenter', 'dragover']) {
    dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      dropzone.classList.add('dragover');
    });
  }

  for (const type of ['dragleave', 'dragend']) {
    dropzone.addEventListener(type, (event) => {
      event.preventDefault();
      dropzone.classList.remove('dragover');
    });
  }

  dropzone.addEventListener('drop', async (event) => {
    event.preventDefault();
    dropzone.classList.remove('dragover');
    const files = await filesFromDataTransfer(event.dataTransfer);
    await uploadBatch(files);
  });
}

async function filesFromDataTransfer(dataTransfer) {
  if (!dataTransfer) return [];
  const items = [...(dataTransfer.items || [])];
  const entries = items
    .filter((item) => item.kind === 'file' && item.webkitGetAsEntry)
    .map((item) => item.webkitGetAsEntry())
    .filter(Boolean);

  if (!entries.length) return [...dataTransfer.files];

  const files = [];
  for (const entry of entries) {
    await walkEntry(entry, '', files);
  }
  return files;
}

function walkEntry(entry, prefix, output) {
  return new Promise((resolve) => {
    if (entry.isFile) {
      entry.file(
        (file) => {
          try {
            Object.defineProperty(file, 'relativePath', {
              value: prefix + entry.name,
              configurable: true,
            });
          } catch {
            // fallback to name
          }
          output.push(file);
          resolve();
        },
        () => resolve(),
      );
    } else if (entry.isDirectory) {
      const reader = entry.createReader();
      const readBatch = () => {
        reader.readEntries(
          async (batch) => {
            if (!batch.length) {
              resolve();
              return;
            }
            for (const child of batch) {
              await walkEntry(child, `${prefix}${entry.name}/`, output);
            }
            readBatch();
          },
          () => resolve(),
        );
      };
      readBatch();
    } else {
      resolve();
    }
  });
}

function readResume() {
  try {
    return JSON.parse(localStorage.getItem(RESUME_KEY) || '{}');
  } catch {
    return {};
  }
}

function writeResume(map) {
  try {
    localStorage.setItem(RESUME_KEY, JSON.stringify(map));
  } catch {
    // ignore quota errors
  }
}

function createBatchItem(batch) {
  const list = $('#progressList');
  const li = document.createElement('li');

  const head = document.createElement('div');
  head.className = 'progress-head';
  const title = document.createElement('span');
  title.className = 'item-name';
  title.textContent = `Envoi de ${batch.files.length} fichier(s)`;
  const percent = document.createElement('span');
  percent.className = 'item-sub';
  percent.textContent = '0 %';
  head.append(title, percent);

  const bar = document.createElement('div');
  bar.className = 'bar';
  const fill = document.createElement('span');
  bar.append(fill);

  const status = document.createElement('div');
  status.className = 'item-sub';
  status.textContent = `0 / ${fmtSize(batch.totalBytes)}`;

  const fileLabel = document.createElement('div');
  fileLabel.className = 'item-sub';
  fileLabel.textContent = 'Préparation…';

  const actions = document.createElement('div');
  actions.className = 'progress-actions';
  const pauseBtn = document.createElement('button');
  pauseBtn.type = 'button';
  pauseBtn.className = 'ghost small';
  pauseBtn.textContent = 'Pause';
  const cancelBtn = document.createElement('button');
  cancelBtn.type = 'button';
  cancelBtn.className = 'danger small';
  cancelBtn.textContent = 'Annuler';
  actions.append(pauseBtn, cancelBtn);

  pauseBtn.addEventListener('click', () => {
    if (batch.status === 'running') {
      batch.status = 'paused';
      pauseBtn.textContent = 'Reprendre';
      status.textContent = 'En pause…';
    } else if (batch.status === 'paused') {
      batch.status = 'running';
      pauseBtn.textContent = 'Pause';
      status.textContent = 'Reprise…';
    }
  });

  cancelBtn.addEventListener('click', () => {
    if (batch.status === 'done' || batch.status === 'canceled') return;
    batch.status = 'canceled';
    pauseBtn.disabled = true;
    cancelBtn.disabled = true;
    status.textContent = 'Annulation…';
  });

  li.append(head, bar, status, fileLabel, actions);
  list.prepend(li);
  return { li, percent, fill, status, fileLabel, pauseBtn, cancelBtn };
}

function setBatchStatus(batch, text) {
  batch.item.status.textContent = text;
}

function setBatchFile(batch, text) {
  batch.item.fileLabel.textContent = text;
}

function setBatchProgress(batch, ratio) {
  const value = Math.round(Math.max(0, Math.min(1, ratio)) * 100);
  batch.item.fill.style.width = `${value}%`;
  batch.item.percent.textContent = `${value} %`;
  const done = Math.min(batch.totalBytes, Math.round(batch.totalBytes * ratio));
  batch.item.status.textContent = `${fmtSize(done)} / ${fmtSize(batch.totalBytes)}`;
}

function batchFileProgress(current) {
  if (!current) return 0;
  if (!current.total) return 1;
  return Math.min(1, current.received.size / current.total);
}

function refreshBatchProgress(batch) {
  const currentBytes = batch.current
    ? batch.current.file.size * batchFileProgress(batch.current)
    : 0;
  const ratio = batch.totalBytes ? (batch.doneBytes + currentBytes) / batch.totalBytes : 1;
  setBatchProgress(batch, ratio);
}

function waitWhilePaused(batch) {
  return new Promise((resolve) => {
    const tick = () => {
      if (batch.status !== 'paused') resolve();
      else setTimeout(tick, 150);
    };
    tick();
  });
}

function cleanupResumeFor(uploadId) {
  const resume = readResume();
  for (const key of Object.keys(resume)) {
    if (resume[key] === uploadId) delete resume[key];
  }
  writeResume(resume);
}

async function cancelCurrent(batch) {
  if (!batch.current) return;
  const uploadId = batch.current.id;
  try {
    await api(`/api/upload/${encodeURIComponent(uploadId)}`, { method: 'DELETE' });
  } catch {
    // ignore
  }
  cleanupResumeFor(uploadId);
  batch.current = null;
}

async function sendChunkWithRetry(id, index, blob, onRetry, batch) {
  let attempt = 0;
  for (;;) {
    if (batch && batch.status === 'canceled') throw new UploadCanceled('Annulé');
    try {
      const response = await fetch(
        `/api/upload/${encodeURIComponent(id)}/${index}`,
        {
          method: 'PUT',
          headers: authHeaders({ 'Content-Type': 'application/octet-stream' }),
          body: blob,
        },
      );
      if (!response.ok) {
        let message = `Erreur ${response.status}`;
        try {
          const body = await response.json();
          if (body && body.error) message = body.error;
        } catch {
          // ignore
        }
        const failure = new Error(message);
        failure.status = response.status;
        if (response.status === 401) handleAuthError(failure);
        throw failure;
      }
      return;
    } catch (error) {
      if (batch && batch.status === 'canceled') throw new UploadCanceled('Annulé');
      if (error && error.status === 401) throw error;
      attempt += 1;
      if (attempt >= 5) throw error;
      if (onRetry) onRetry(attempt);
      await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
    }
  }
}

async function uploadFileInBatch(batch, file) {
  const relativePath = file.relativePath || file.webkitRelativePath || file.name;
  const fingerprint = `${relativePath}|${file.size}|${file.lastModified}`;
  const resume = readResume();
  const knownId = resume[fingerprint];

  let session = null;
  if (knownId) {
    try {
      const status = await api(`/api/upload/${encodeURIComponent(knownId)}`);
      if (status && status.size === file.size) session = status;
    } catch {
      // restart from scratch
    }
  }

  if (!session) {
    session = await api('/api/upload/init', {
      method: 'POST',
      body: JSON.stringify({
        name: file.name,
        size: file.size,
        relativePath,
        direction: batch.direction,
        targetId: batch.targetId,
      }),
    });
  }

  resume[fingerprint] = session.id;
  writeResume(resume);

  batch.current = {
    id: session.id,
    file,
    total: session.totalChunks,
    received: new Set(Array.isArray(session.received) ? session.received : []),
  };
  setBatchFile(batch, file.name);
  refreshBatchProgress(batch);

  for (let index = 0; index < session.totalChunks; index += 1) {
    if (batch.status === 'canceled') {
      await cancelCurrent(batch);
      throw new UploadCanceled('Annulé');
    }
    await waitWhilePaused(batch);
    if (batch.status === 'canceled') {
      await cancelCurrent(batch);
      throw new UploadCanceled('Annulé');
    }
    if (batch.current.received.has(index)) {
      refreshBatchProgress(batch);
      continue;
    }
    const start = index * session.chunkSize;
    const end = Math.min(start + session.chunkSize, file.size);
    await sendChunkWithRetry(
      session.id,
      index,
      file.slice(start, end),
      (attempt) => setBatchStatus(batch, `Nouvelle tentative (${attempt}/4)…`),
      batch,
    );
    batch.current.received.add(index);
    refreshBatchProgress(batch);
  }

  if (batch.status === 'canceled') {
    await cancelCurrent(batch);
    throw new UploadCanceled('Annulé');
  }

  await api(`/api/upload/${encodeURIComponent(session.id)}/complete`, { method: 'POST' });
  delete resume[fingerprint];
  writeResume(resume);
  batch.current = null;
}

async function uploadBatch(files) {
  if (activeBatch && (activeBatch.status === 'running' || activeBatch.status === 'paused')) {
    toast('Un envoi est déjà en cours. Terminez-le ou annulez-le.', 'bad');
    return;
  }
  const list = files.filter(Boolean);
  if (!list.length) return;
  if (isHost && !selectedSessionId) {
    toast('Appairez puis sélectionnez un téléphone avant d’envoyer.', 'bad');
    return;
  }
  const legacy = !isHost && me && me.legacy;
  if (!isHost && !legacy && !selectedTargetId) {
    toast('Connectez un appareil avant d’envoyer un fichier.', 'bad');
    return;
  }

  const direction = isHost ? 'toPhone' : legacy ? 'toPC' : 'toPeer';
  const batch = {
    status: 'running',
    files: list,
    direction,
    targetId: isHost || legacy ? '' : selectedTargetId,
    totalBytes: list.reduce((sum, file) => sum + file.size, 0),
    doneBytes: 0,
    current: null,
    item: null,
  };
  batch.item = createBatchItem(batch);
  activeBatch = batch;
  const sessionSelect = $('#sessionSelect');
  if (sessionSelect) sessionSelect.disabled = true;

  try {
    for (const file of list) {
      if (batch.status === 'canceled') break;
      await waitWhilePaused(batch);
      if (batch.status === 'canceled') break;
      setBatchFile(batch, file.name);
      await uploadFileInBatch(batch, file);
      batch.doneBytes += file.size;
      refreshBatchProgress(batch);
    }

    if (batch.status === 'canceled') {
      batch.item.status.textContent = 'Annulé';
      batch.item.status.style.color = 'var(--danger)';
      batch.item.fileLabel.textContent = '';
    } else {
      batch.status = 'done';
      setBatchProgress(batch, 1);
      batch.item.status.textContent = `Terminé • ${fmtSize(batch.totalBytes)}`;
      batch.item.status.style.color = 'var(--good)';
      batch.item.fileLabel.textContent = `${list.length} fichier(s) envoyé(s)`;
      toast(`${list.length} fichier(s) envoyé(s).`, 'good');
    }
  } catch (error) {
    handleAuthError(error);
    if (batch.status === 'canceled' || error instanceof UploadCanceled) {
      batch.item.status.textContent = 'Annulé';
      batch.item.status.style.color = 'var(--danger)';
    } else {
      batch.status = 'error';
      batch.item.status.textContent = `Erreur : ${error.message}`;
      batch.item.status.style.color = 'var(--danger)';
      toast(`Échec de l’envoi : ${error.message}`, 'bad');
    }
    batch.item.fileLabel.textContent = '';
  } finally {
    batch.item.pauseBtn.disabled = true;
    batch.item.cancelBtn.disabled = true;
    if (sessionSelect) sessionSelect.disabled = !selectedSessionId;
    await Promise.all([loadHistory(), loadOutbox()]);
    if (activeBatch === batch) activeBatch = null;
    setTimeout(() => {
      try {
        batch.item.li.remove();
      } catch {
        // ignore
      }
    }, 4000);
  }
}

init();
