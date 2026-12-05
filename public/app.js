const TOKEN_KEY = 'senderz.deviceToken';
const DEVICE_KEY_STORAGE = 'senderz.deviceKey';
const SAVED_KEY = 'senderz.savedFileIds';
const INBOX_DB = 'senderz.inbox';
const INBOX_STORE = 'handles';

const $ = (selector) => document.querySelector(selector);

function deviceFamily(userAgent) {
  if (/iPhone|iPod/i.test(userAgent)) return 'iphone';
  if (/iPad/i.test(userAgent)) return 'ipad';
  if (/Android/i.test(userAgent)) return 'android';
  if (/Windows/i.test(userAgent)) return 'windows';
  if (/Macintosh/i.test(userAgent)) return 'mac';
  if (/Linux|CrOS/i.test(userAgent)) return 'linux';
  return 'other';
}

function deviceFingerprint() {
  const navigatorInfo = window.navigator;
  const languages = (navigatorInfo.languages || [navigatorInfo.language || '']).slice(0, 2).join(',');
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || '';
  return JSON.stringify([
    deviceFamily(navigatorInfo.userAgent || ''),
    `${screen.width}x${screen.height}x${screen.colorDepth}`,
    timezone,
    languages,
    navigatorInfo.maxTouchPoints || 0,
  ]);
}

const deviceKey = localStorage.getItem(DEVICE_KEY_STORAGE) || deviceFingerprint();
localStorage.setItem(DEVICE_KEY_STORAGE, deviceKey);

let token = localStorage.getItem(TOKEN_KEY) || '';
let role = null;
let me = null;
let files = [];
let devices = [];
let invite = null;
let info = null;
let events = null;
let toastTimer = null;
let uploading = false;
let localAutoSave = false;
let inboxHandle = null;
let inboxPermission = 'unknown';
let inboxReady = false;
let savingFiles = false;
let devicesLoaded = false;
let previousDeviceCount = 0;
let persistChain = Promise.resolve();
let savedIds = loadSavedIds();

const initialUrl = new URL(location.href);
const pendingPair = initialUrl.searchParams.get('pair') || '';

stripUrlParams(['pair']);

function stripUrlParams(names) {
  const url = new URL(location.href);
  for (const name of names) url.searchParams.delete(name);
  history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
}

function authHeaders(headers = {}) {
  const result = { ...headers, 'X-Senderz-Device': deviceKey };
  if (token) result.Authorization = `Bearer ${token}`;
  return result;
}

async function api(path, options = {}) {
  const response = await fetch(path, {
    ...options,
    headers: authHeaders(options.headers || {}),
  });
  const text = await response.text();
  let data = null;
  try {
    data = text ? JSON.parse(text) : null;
  } catch {
    data = { error: text };
  }
  if (!response.ok) {
    const error = new Error((data && data.error) || `Erreur HTTP ${response.status}`);
    error.status = response.status;
    throw error;
  }
  return data;
}

function loadSavedIds() {
  try {
    const value = JSON.parse(localStorage.getItem(SAVED_KEY) || '[]');
    return new Set(Array.isArray(value) ? value : []);
  } catch {
    return new Set();
  }
}

function rememberSavedIds() {
  localStorage.setItem(SAVED_KEY, JSON.stringify([...savedIds].slice(-2000)));
}

function folderApiSupported() {
  return Boolean(window.isSecureContext && typeof window.showDirectoryPicker === 'function');
}

function openInboxDb() {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(INBOX_DB, 1);
    request.onupgradeneeded = () => {
      if (!request.result.objectStoreNames.contains(INBOX_STORE)) {
        request.result.createObjectStore(INBOX_STORE);
      }
    };
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function getStoredInboxHandle() {
  const db = await openInboxDb();
  try {
    return await new Promise((resolve, reject) => {
      const transaction = db.transaction(INBOX_STORE, 'readonly');
      const request = transaction.objectStore(INBOX_STORE).get('inbox');
      request.onsuccess = () => resolve(request.result || null);
      request.onerror = () => reject(request.error);
    });
  } finally {
    db.close();
  }
}

async function storeInboxHandle(handle) {
  const db = await openInboxDb();
  try {
    await new Promise((resolve, reject) => {
      const transaction = db.transaction(INBOX_STORE, 'readwrite');
      transaction.objectStore(INBOX_STORE).put(handle, 'inbox');
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
    });
  } finally {
    db.close();
  }
}

async function inboxPermissionState(handle) {
  if (!handle || typeof handle.queryPermission !== 'function') return 'granted';
  return handle.queryPermission({ mode: 'readwrite' });
}

function updateInboxUi() {
  const setup = $('#receiveSetup');
  if (!setup) return;
  const path = $('#inboxPath');
  const text = $('#receiveSetupText');
  const button = $('#chooseFolderBtn');
  const badge = $('#inboxBadge');

  if (localAutoSave) {
    setup.classList.add('hidden');
    path.classList.remove('hidden');
    path.textContent = `Enregistrement automatique dans ${info ? info.inboxDir : 'PhoneDrop'}.`;
    badge.textContent = 'PhoneDrop';
    return;
  }

  path.classList.add('hidden');
  setup.classList.remove('hidden');

  if (!folderApiSupported()) {
    button.classList.add('hidden');
    text.textContent =
      'Ouvre cette page dans Chrome ou Edge sur l’appareil pour autoriser l’écriture dans un dossier local.';
    badge.textContent = 'Non disponible';
    return;
  }

  button.classList.remove('hidden');
  if (inboxHandle && inboxReady) {
    button.textContent = 'Changer de dossier';
    text.textContent =
      'Le dossier PhoneDrop est autorisé. Les fichiers reçus depuis le téléphone y seront enregistrés automatiquement.';
    badge.textContent = 'PhoneDrop';
    return;
  }
  if (inboxHandle && inboxPermission === 'prompt') {
    button.textContent = 'Réautoriser PhoneDrop';
    text.textContent =
      'Le dossier PhoneDrop existe déjà. Clique pour réautoriser son écriture après le redémarrage du navigateur.';
    badge.textContent = 'À autoriser';
    return;
  }
  button.textContent = 'Autoriser PhoneDrop';
  text.textContent =
    'Choisis le dossier Téléchargements, ou un autre emplacement. Senderz y créera le dossier PhoneDrop.';
  badge.textContent = 'À autoriser';
}

async function createUniqueLocalFile(name) {
  const dot = name.lastIndexOf('.');
  const base = dot > 0 ? name.slice(0, dot) : name;
  const extension = dot > 0 ? name.slice(dot) : '';
  let candidate = name;
  for (let index = 1; index < 1000; index += 1) {
    try {
      await inboxHandle.getFileHandle(candidate);
    } catch (error) {
      if (error.name !== 'NotFoundError') throw error;
      return {
        name: candidate,
        handle: await inboxHandle.getFileHandle(candidate, { create: true }),
      };
    }
    candidate = `${base} (${index})${extension}`;
  }
  throw new Error('Impossible de trouver un nom de fichier disponible.');
}

async function persistReceivedFiles() {
  if (role !== 'host' || localAutoSave || !inboxHandle || !inboxReady || savingFiles) return;
  inboxPermission = await inboxPermissionState(inboxHandle);
  if (inboxPermission !== 'granted') {
    inboxReady = false;
    updateInboxUi();
    return;
  }

  const pending = files.filter((file) => file.direction === 'toPc' && !savedIds.has(file.id));
  if (!pending.length) return;

  savingFiles = true;
  let saved = 0;
  let failed = 0;
  try {
    for (const file of pending) {
      try {
        const response = await fetch(`/api/files/${encodeURIComponent(file.id)}/download`, {
          headers: authHeaders(),
        });
        if (!response.ok) throw new Error(`Téléchargement impossible (${response.status})`);
        const blob = await response.blob();
        const local = await createUniqueLocalFile(file.name);
        const writable = await local.handle.createWritable();
        await writable.write(blob);
        await writable.close();
        savedIds.add(file.id);
        rememberSavedIds();
        saved += 1;
      } catch (error) {
        failed += 1;
        console.error(error);
      }
    }
    renderReceived();
    if (saved) showToast(`${saved} fichier(s) enregistré(s) dans PhoneDrop.`);
    if (failed) {
      showToast(`${failed} fichier(s) n’ont pas pu être enregistrés sur cet appareil.`, 'bad');
    }
  } finally {
    savingFiles = false;
  }
}

function queuePersistReceived() {
  persistChain = persistChain
    .then(() => persistReceivedFiles())
    .catch((error) => console.error(error));
}

function openInboxAuthDialog() {
  const dialog = $('#inboxAuthDialog');
  if (!dialog || dialog.open || !folderApiSupported()) return;
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}

function closeInboxAuthDialog() {
  const dialog = $('#inboxAuthDialog');
  if (!dialog) return;
  if (typeof dialog.close === 'function') dialog.close();
  else dialog.removeAttribute('open');
}

async function restoreInboxFolder() {
  if (!folderApiSupported()) {
    updateInboxUi();
    return;
  }
  try {
    inboxHandle = await getStoredInboxHandle();
    if (inboxHandle) {
      inboxPermission = await inboxPermissionState(inboxHandle);
      inboxReady = inboxPermission === 'granted';
    }
  } catch (error) {
    console.error(error);
    inboxHandle = null;
    inboxReady = false;
  }
  updateInboxUi();
}

async function chooseInboxFolder() {
  if (!folderApiSupported()) {
    showToast('Utilise Chrome ou Edge sur cet appareil pour choisir un dossier.', 'bad');
    return;
  }

  try {
    if (inboxHandle && inboxPermission === 'prompt') {
      const permission = await inboxHandle.requestPermission({ mode: 'readwrite' });
      inboxPermission = permission;
      inboxReady = permission === 'granted';
      updateInboxUi();
      if (inboxReady) {
        closeInboxAuthDialog();
        renderReceived();
        await persistReceivedFiles();
      } else {
        showToast('L’autorisation du dossier a été refusée.', 'bad');
      }
      return;
    }

    const parent = await window.showDirectoryPicker({
      id: 'senderz-parent',
      mode: 'readwrite',
      startIn: 'downloads',
    });
    const folder =
      parent.name.toLowerCase() === 'phonedrop'
        ? parent
        : await parent.getDirectoryHandle('PhoneDrop', { create: true });
    inboxHandle = folder;
    inboxPermission = 'granted';
    inboxReady = true;
    savedIds = new Set();
    rememberSavedIds();
    await storeInboxHandle(folder).catch((error) => console.error(error));
    updateInboxUi();
    closeInboxAuthDialog();
    renderReceived();
    showToast('Dossier PhoneDrop autorisé sur cet appareil.');
    await persistReceivedFiles();
  } catch (error) {
    if (error.name !== 'AbortError') showToast(error.message, 'bad');
  }
}

function setStatus(state, text) {
  $('#statusDot').dataset.state = state;
  $('#statusText').textContent = text;
}

function showToast(message, kind = 'good') {
  const toast = $('#toast');
  toast.textContent = message;
  toast.dataset.kind = kind;
  toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add('hidden'), 3200);
}

function updateOptionsUi() {
  const device = role === 'device';
  $('#connectPhoneOption').classList.toggle('hidden', device);
  $('#hostModeOption').classList.toggle('hidden', !device);
  $('#forgetOption').classList.toggle('hidden', !device);
  $('#optionsText').textContent = device
    ? 'Cet appareil est connecté à un autre appareil. Tu peux revenir à ton propre code de connexion.'
    : 'Cet appareil affiche son propre code de connexion. Tu peux rejoindre un autre appareil avec son code.';
}

function openOptionsDialog() {
  updateOptionsUi();
  const dialog = $('#optionsDialog');
  if (typeof dialog.showModal === 'function') dialog.showModal();
  else dialog.setAttribute('open', '');
}

function closeOptionsDialog() {
  const dialog = $('#optionsDialog');
  if (!dialog) return;
  if (typeof dialog.close === 'function') dialog.close();
  else dialog.removeAttribute('open');
}

function enterHostMode() {
  token = '';
  localStorage.removeItem(TOKEN_KEY);
  location.reload();
}

function detectModel() {
  const ua = navigator.userAgent;
  const android = ua.match(/Android[^;]*;\s*([^;)]+?)(?:\s+Build\/[^;)]*)?\)/i);
  if (android && android[1] && android[1].trim().toLowerCase() !== 'wv') {
    return android[1].trim();
  }
  if (/iPhone/i.test(ua)) return 'iPhone';
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Windows/i.test(ua)) return 'PC Windows';
  if (/Macintosh/i.test(ua)) return 'Mac';
  if (/Linux|CrOS/i.test(ua)) return 'PC Linux';
  return 'Appareil';
}

function guessName() {
  return detectModel();
}

function formatSize(bytes) {
  if (!Number.isFinite(bytes) || bytes < 0) return '—';
  const units = ['o', 'Ko', 'Mo', 'Go', 'To'];
  let value = bytes;
  let index = 0;
  while (value >= 1024 && index < units.length - 1) {
    value /= 1024;
    index += 1;
  }
  return `${value.toFixed(index === 0 ? 0 : 1)} ${units[index]}`;
}

function formatDate(value) {
  try {
    return new Intl.DateTimeFormat('fr-FR', {
      dateStyle: 'short',
      timeStyle: 'short',
    }).format(new Date(value));
  } catch {
    return '—';
  }
}

function showPairView(message = '') {
  $('#appView').classList.add('hidden');
  $('#pairView').classList.remove('hidden');
  $('#roleBadge').classList.add('hidden');
  $('#deviceName').classList.add('hidden');
  $('#forgetBtn').classList.add('hidden');
  const error = $('#pairError');
  if (message) {
    error.textContent = message;
    error.classList.remove('hidden');
  } else {
    error.classList.add('hidden');
  }
  updateOptionsUi();
}

function showHostView() {
  $('#pairView').classList.add('hidden');
  $('#appView').classList.remove('hidden');
  $('#hostView').classList.remove('hidden');
  $('#deviceView').classList.add('hidden');
  $('#roleBadge').textContent = 'Mon appareil';
  $('#roleBadge').classList.remove('hidden');
  $('#deviceName').classList.add('hidden');
  $('#forgetBtn').classList.add('hidden');
  updateOptionsUi();
}

function showDeviceView() {
  $('#pairView').classList.add('hidden');
  $('#appView').classList.remove('hidden');
  $('#hostView').classList.add('hidden');
  $('#deviceView').classList.remove('hidden');
  $('#roleBadge').textContent = 'Connecté';
  $('#roleBadge').classList.remove('hidden');
  $('#deviceName').textContent = me ? `${me.name} · ${me.model}` : '';
  $('#deviceName').classList.remove('hidden');
  $('#forgetBtn').classList.remove('hidden');
  updateOptionsUi();
}

async function pairDevice({ code, token: inviteToken } = {}) {
  const data = await api('/api/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code,
      token: inviteToken,
      name: ($('#nameInput').value || '').trim() || guessName(),
      model: detectModel(),
    }),
  });
  token = data.token;
  me = data.device;
  role = 'device';
  localStorage.setItem(TOKEN_KEY, token);
  showDeviceView();
  setStatus('online', 'Connecté');
  await refreshData();
  connectEvents();
  showToast('Appareil connecté.');
}

async function pairWithLink(inviteToken) {
  try {
    await pairDevice({ token: inviteToken });
  } catch (error) {
    setStatus('online', 'Serveur accessible');
    showPairView(error.message);
  }
}

async function init() {
  setStatus('loading', 'Connexion…');
  if (pendingPair) {
    await pairWithLink(pendingPair);
    return;
  }
  try {
    const session = await api('/api/session');
    role = session.role;
    if (role === 'device') {
      me = session.device;
      showDeviceView();
      setStatus('online', 'Connecté');
      await refreshData();
      connectEvents();
      return;
    }
    showHostView();
    setStatus('online', 'Serveur connecté');
    await restoreInboxFolder();
    await loadHost();
    connectEvents();
  } catch (error) {
    if (error.status === 401) {
      token = '';
      localStorage.removeItem(TOKEN_KEY);
      role = null;
      showPairView();
      setStatus('online', 'Serveur accessible');
      return;
    }
    setStatus('offline', 'Serveur indisponible');
    showPairView('Impossible de joindre le serveur Senderz.');
  }
}

async function loadHost() {
  const [infoData, devicesData, filesData] = await Promise.all([
    api('/api/info'),
    api('/api/devices'),
    api('/api/files'),
  ]);
  info = infoData;
  localAutoSave = Boolean(info.localAutoSave);
  devices = devicesData.devices;
  files = filesData.files;
  renderTargets();
  renderReceived();
  renderDevices();
  updateInboxUi();
  queuePersistReceived();
  await loadInvite();
}

async function refreshData() {
  if (role === 'host') {
    const [devicesData, filesData] = await Promise.all([
      api('/api/devices'),
      api('/api/files'),
    ]);
    devices = devicesData.devices;
    files = filesData.files;
    renderTargets();
    renderReceived();
    renderDevices();
    updateInboxUi();
    queuePersistReceived();
    return;
  }
  if (role === 'device') {
    const data = await api('/api/files');
    files = data.files;
    renderRemoteFiles();
  }
}

async function loadInvite({ base = '' } = {}) {
  const body = {};
  if (base) body.base = base;
  invite = await api('/api/invite', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  renderInvite();
}

function renderInvite() {
  if (!invite) return;
  $('#pairCode').textContent = invite.code;
  $('#joinUrl').value = invite.joinUrl;
  $('#inviteExpiry').textContent = 'Ce code est propre à cet appareil et reste le même.';
  const image = $('#inviteQr');
  const wrap = image.parentElement;
  if (invite.qr) {
    image.src = invite.qr;
    wrap.classList.remove('hidden');
  } else {
    image.removeAttribute('src');
    wrap.classList.add('hidden');
  }
  const baseInput = $('#publicBase');
  if (!baseInput.matches(':focus')) baseInput.value = invite.base || '';
}

function renderTargets() {
  const select = $('#targetSelect');
  const current = select.value || 'all';
  select.innerHTML = '';
  const all = document.createElement('option');
  all.value = 'all';
  all.textContent = 'Tous les appareils';
  select.append(all);
  for (const device of devices) {
    const option = document.createElement('option');
    option.value = device.id;
    option.textContent = `${device.name} · ${device.model}`;
    select.append(option);
  }
  select.value = [...select.options].some((option) => option.value === current) ? current : 'all';
}

function renderReceived() {
  const list = $('#receivedList');
  const empty = $('#receivedEmpty');
  list.innerHTML = '';
  empty.classList.toggle('hidden', files.length > 0);
  for (const file of files) {
    const item = document.createElement('li');
    item.className = 'file-item';

    const main = document.createElement('div');
    main.className = 'file-main';
    main.title = file.path || '';
    const name = document.createElement('div');
    name.className = 'file-name';
    name.textContent = file.name;
    const meta = document.createElement('div');
    meta.className = 'file-meta';
    meta.textContent = `${formatSize(file.size)} · ${formatDate(file.createdAt)} · de ${file.ownerName}`;
    main.append(name, meta);

    const badge = document.createElement('span');
    badge.className = 'pill';
    const saved = localAutoSave || savedIds.has(file.id);
    badge.textContent = saved ? 'Enregistré' : 'En attente';
    badge.classList.toggle('pending', !saved);

    item.append(main, badge);
    list.append(item);
  }
}

function renderRemoteFiles() {
  const list = $('#remoteList');
  const empty = $('#remoteEmpty');
  list.innerHTML = '';
  empty.classList.toggle('hidden', files.length > 0);
  for (const file of files) {
    const item = document.createElement('li');
    item.className = 'file-item';

    const main = document.createElement('div');
    main.className = 'file-main';
    const name = document.createElement('div');
    name.className = 'file-name';
    name.textContent = file.name;
    const meta = document.createElement('div');
    meta.className = 'file-meta';
    meta.textContent = `${formatSize(file.size)} · ${formatDate(file.createdAt)} · de ${file.ownerName}`;
    main.append(name, meta);

    const link = document.createElement('a');
    link.className = 'download small';
    link.textContent = 'Télécharger';
    link.href = `/api/files/${encodeURIComponent(file.id)}/download?token=${encodeURIComponent(token)}`;
    link.setAttribute('download', file.name);

    item.append(main, link);
    list.append(item);
  }
}

function renderDevices() {
  const list = $('#deviceList');
  const empty = $('#devicesEmpty');
  list.innerHTML = '';
  empty.classList.toggle('hidden', devices.length > 0);
  for (const device of devices) {
    const item = document.createElement('li');
    item.className = 'device-item';

    const main = document.createElement('div');
    main.className = 'device-main';
    const title = document.createElement('div');
    title.className = 'device-title';
    title.textContent = device.name;
    const meta = document.createElement('div');
    meta.className = 'device-meta';
    meta.textContent = `${device.model} · ${formatDate(device.lastSeenAt)}`;
    main.append(title, meta);

    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'danger small';
    button.textContent = 'Révoquer';
    button.addEventListener('click', async () => {
      try {
        await api(`/api/devices/${encodeURIComponent(device.id)}`, { method: 'DELETE' });
        await refreshData();
        showToast('Appareil révoqué.');
      } catch (error) {
        showToast(error.message, 'bad');
      }
    });

    item.append(main, button);
    list.append(item);
  }

  if (!devicesLoaded) {
    devicesLoaded = true;
    previousDeviceCount = devices.length;
  } else {
    if (devices.length > previousDeviceCount && !localAutoSave && !inboxReady) {
      showToast(
        'Téléphone connecté. Autorise le dossier PhoneDrop pour enregistrer ses fichiers.',
        'bad',
      );
      openInboxAuthDialog();
    }
    previousDeviceCount = devices.length;
  }
}

function connectEvents() {
  if (events) events.close();
  const params = new URLSearchParams();
  if (token) params.set('token', token);
  params.set('device', deviceKey);
  const query = params.toString();
  events = new EventSource(`/api/events${query ? `?${query}` : ''}`);
  events.addEventListener('refresh', async () => {
    try {
      await refreshData();
    } catch {
      // the next event or reconnect will retry
    }
  });
  events.onerror = () => setStatus('offline', 'Reconnexion…');
  events.onopen = () => setStatus('online', role === 'host' ? 'Serveur connecté' : 'Connecté');
}

function showUploadProgress(prefix, label, percent) {
  $(`#${prefix}Progress`).classList.remove('hidden');
  $(`#${prefix}ProgressLabel`).textContent = label;
  $(`#${prefix}ProgressValue`).textContent = `${Math.round(percent)} %`;
  $(`#${prefix}ProgressBar`).value = percent;
}

function hideUploadProgress(prefix) {
  setTimeout(() => $(`#${prefix}Progress`).classList.add('hidden'), 900);
}

function uploadOne(file, target, onProgress) {
  return new Promise((resolve, reject) => {
    const params = new URLSearchParams({ name: file.name });
    if (target) params.set('target', target);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/files?${params.toString()}`);
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.setRequestHeader('X-Senderz-Device', deviceKey);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable) onProgress((event.loaded / event.total) * 100);
    };
    xhr.onload = () => {
      let data = null;
      try {
        data = JSON.parse(xhr.responseText || '{}');
      } catch {
        data = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data.file);
      } else {
        reject(new Error(data.error || `Échec de l’envoi (${xhr.status})`));
      }
    };
    xhr.onerror = () => reject(new Error('Connexion interrompue pendant l’envoi.'));
    xhr.send(file);
  });
}

async function sendFiles(fileList, { prefix, target }) {
  if (uploading) return;
  const selected = [...fileList];
  if (!selected.length) return;
  uploading = true;
  try {
    for (let index = 0; index < selected.length; index += 1) {
      const file = selected[index];
      await uploadOne(file, target, (percent) => {
        const overall = ((index + percent / 100) / selected.length) * 100;
        showUploadProgress(prefix, `Envoi ${index + 1}/${selected.length} · ${file.name}`, overall);
      });
    }
    showToast(`${selected.length} fichier(s) envoyé(s).`);
    await refreshData();
  } catch (error) {
    showToast(error.message, 'bad');
  } finally {
    uploading = false;
    hideUploadProgress(prefix);
  }
}

function bindDropzone(zoneId, inputId, prefix) {
  const zone = $(`#${zoneId}`);
  const input = $(`#${inputId}`);

  input.addEventListener('change', async () => {
    const selected = [...input.files];
    input.value = '';
    await sendFiles(selected, {
      prefix,
      target: role === 'host' ? $('#targetSelect').value : null,
    });
  });

  for (const eventName of ['dragenter', 'dragover']) {
    zone.addEventListener(eventName, (event) => {
      event.preventDefault();
      zone.classList.add('dragover');
    });
  }
  for (const eventName of ['dragleave', 'drop']) {
    zone.addEventListener(eventName, (event) => {
      event.preventDefault();
      zone.classList.remove('dragover');
    });
  }
  zone.addEventListener('drop', async (event) => {
    await sendFiles(event.dataTransfer.files, {
      prefix,
      target: role === 'host' ? $('#targetSelect').value : null,
    });
  });
}

function bindUi() {
  $('#pairForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const code = $('#codeInput').value.trim();
    if (!/^\d{6}$/.test(code)) {
      showPairView('Le code doit contenir 6 chiffres.');
      return;
    }
    try {
      await pairDevice({ code });
      stripUrlParams(['pair']);
    } catch (error) {
      showPairView(error.message);
    }
  });

  $('#optionsBtn').addEventListener('click', openOptionsDialog);
  $('#closeOptions').addEventListener('click', closeOptionsDialog);
  $('#connectPhoneOption').addEventListener('click', () => {
    closeOptionsDialog();
    showPairView();
  });
  $('#hostModeOption').addEventListener('click', enterHostMode);
  $('#forgetOption').addEventListener('click', enterHostMode);
  $('#pairBackBtn').addEventListener('click', enterHostMode);

  $('#chooseFolderBtn').addEventListener('click', chooseInboxFolder);

  $('#dialogChooseFolder').addEventListener('click', () => {
    closeInboxAuthDialog();
    chooseInboxFolder();
  });
  $('#dialogLater').addEventListener('click', closeInboxAuthDialog);

  $('#forgetBtn').addEventListener('click', enterHostMode);

  $('#applyBase').addEventListener('click', async () => {
    try {
      await loadInvite({ base: $('#publicBase').value.trim() });
      showToast('Lien de connexion mis à jour.');
    } catch (error) {
      showToast(error.message, 'bad');
    }
  });

  $('#copyJoinUrl').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('#joinUrl').value);
      showToast('Lien copié.');
    } catch {
      $('#joinUrl').select();
      document.execCommand('copy');
      showToast('Lien copié.');
    }
  });

  bindDropzone('hostDrop', 'hostFileInput', 'host');
  bindDropzone('deviceDrop', 'deviceFileInput', 'device');
}

bindUi();
init();
