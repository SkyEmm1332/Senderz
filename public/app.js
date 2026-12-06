const TOKEN_KEY = 'senderz.deviceToken';
const DEVICE_KEY_STORAGE = 'senderz.deviceKey';
const SAVED_KEY = 'senderz.savedFileIds';
const NOTICE_KEY = 'senderz.notice';
const INBOX_DB = 'senderz.inbox';
const INBOX_STORE = 'handles';

const $ = (selector) => document.querySelector(selector);

function isIosDevice() {
  const userAgent = navigator.userAgent || '';
  return /iPhone|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && navigator.maxTouchPoints > 1);
}

function isPhoneDevice() {
  const userAgent = navigator.userAgent || '';
  return /iPhone|iPod|Android/i.test(userAgent) || (/Macintosh/i.test(userAgent) && navigator.maxTouchPoints > 1);
}

const phoneClient = isPhoneDevice();
const iosClient = isIosDevice();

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
let sentHistory = [];
let devices = [];
let invite = null;
let info = null;
let events = null;
let toastTimer = null;
let incomingTransferTimer = null;
let uploading = false;
let localAutoSave = false;
let inboxHandle = null;
let inboxRoot = null;
let inboxFolderName = 'PhoneDrop';
let inboxPermission = 'unknown';
let inboxReady = false;
let savingFiles = false;
let devicesLoaded = false;
let previousDeviceCount = 0;
let persistChain = Promise.resolve();
let savedIds = loadSavedIds();
let pollTimer = null;
let reloading = false;
let leaving = false;
let bootNotice = sessionStorage.getItem(NOTICE_KEY) || '';
sessionStorage.removeItem(NOTICE_KEY);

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

async function storeInboxHandle() {
  const db = await openInboxDb();
  try {
    await new Promise((resolve, reject) => {
      const transaction = db.transaction(INBOX_STORE, 'readwrite');
      transaction.objectStore(INBOX_STORE).put(
        { handle: inboxHandle, root: inboxRoot, folderName: inboxFolderName },
        'inbox',
      );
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

async function ensureInboxFolder() {
  if (!inboxRoot) return inboxHandle;
  try {
    inboxHandle = await inboxRoot.getDirectoryHandle(inboxFolderName);
  } catch (error) {
    if (error.name !== 'NotFoundError') throw error;
    inboxHandle = await inboxRoot.getDirectoryHandle(inboxFolderName, { create: true });
    savedIds = new Set();
    rememberSavedIds();
  }
  return inboxHandle;
}

function updateInboxUi() {
  const setup = $('#receiveSetup');
  if (!setup) return;
  const path = $('#inboxPath');
  const text = $('#receiveSetupText');
  const button = $('#chooseFolderBtn');

  if (phoneClient) {
    setup.classList.add('hidden');
    path.classList.add('hidden');
    return;
  }

  if (localAutoSave) {
    setup.classList.add('hidden');
    path.classList.remove('hidden');
    path.textContent = `Enregistrement automatique dans ${info ? info.inboxDir : 'PhoneDrop'}.`;
    return;
  }

  path.classList.add('hidden');
  setup.classList.remove('hidden');

  if (!folderApiSupported()) {
    button.classList.add('hidden');
    text.textContent =
      'Ouvre cette page dans Chrome ou Edge sur l’appareil pour autoriser l’écriture dans un dossier local.';
    return;
  }

  button.classList.remove('hidden');
  if ((inboxRoot || inboxHandle) && inboxReady) {
    button.textContent = 'Changer de dossier';
    text.textContent =
      'Le dossier PhoneDrop est autorisé et sera recréé automatiquement s’il est supprimé. Les fichiers reçus y seront enregistrés.';
    return;
  }
  if ((inboxRoot || inboxHandle) && inboxPermission === 'prompt') {
    button.textContent = 'Réautoriser PhoneDrop';
    text.textContent =
      'Le dossier PhoneDrop existe déjà. Clique pour réautoriser son écriture après le redémarrage du navigateur.';
    return;
  }
  button.textContent = 'Autoriser PhoneDrop';
  text.textContent =
    'Choisis le dossier Téléchargements, ou un autre emplacement. Senderz y créera le dossier PhoneDrop.';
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

async function saveReceivedFile(file) {
  const response = await fetch(`/api/files/${encodeURIComponent(file.id)}/download`, {
    headers: authHeaders(),
  });
  if (!response.ok) throw new Error(`Téléchargement impossible (${response.status})`);
  const local = await createUniqueLocalFile(file.name);
  const writable = await local.handle.createWritable();
  try {
    if (response.body) {
      await response.body.pipeTo(writable);
    } else {
      await writable.write(await response.blob());
      await writable.close();
    }
  } catch (error) {
    await writable.abort().catch(() => {});
    throw error;
  }
}

async function persistReceivedFiles() {
  if (role !== 'host' || localAutoSave || (!inboxRoot && !inboxHandle) || !inboxReady || savingFiles) {
    return;
  }
  inboxPermission = await inboxPermissionState(inboxRoot || inboxHandle);
  if (inboxPermission !== 'granted') {
    inboxReady = false;
    updateInboxUi();
    if (
      inboxPermission === 'prompt' &&
      files.some((file) => file.direction === 'toPc' && !savedIds.has(file.id))
    ) {
      openInboxAuthDialog();
    }
    return;
  }
  try {
    await ensureInboxFolder();
  } catch (error) {
    console.error(error);
    inboxReady = false;
    updateInboxUi();
    return;
  }

  const pending = files.filter((file) => file.direction === 'toPc' && !savedIds.has(file.id));
  if (!pending.length) return;

  savingFiles = true;
  let saved = 0;
  let failed = 0;
  let folderMissing = false;
  try {
    for (const file of pending) {
      try {
        await saveReceivedFile(file);
        savedIds.add(file.id);
        rememberSavedIds();
        saved += 1;
      } catch (error) {
        failed += 1;
        console.error(error);
        if (error.name === 'NotAllowedError' || error.name === 'SecurityError') {
          inboxReady = false;
          inboxPermission = 'prompt';
          updateInboxUi();
          openInboxAuthDialog();
          break;
        }
        if (error.name === 'NotFoundError') {
          folderMissing = true;
          inboxHandle = null;
          inboxRoot = null;
          inboxReady = false;
          inboxPermission = 'unknown';
          updateInboxUi();
          openInboxAuthDialog();
          break;
        }
      }
    }
    renderReceived();
    if (saved) showToast(`${saved} fichier(s) enregistré(s) dans PhoneDrop.`);
    if (folderMissing) {
      showToast(
        'Le dossier PhoneDrop a été supprimé. Choisis le dossier parent (Téléchargements) pour le recréer.',
        'bad',
      );
    } else if (failed) {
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
  if (!dialog || dialog.open || phoneClient || !folderApiSupported()) return;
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
  if (phoneClient || !folderApiSupported()) {
    updateInboxUi();
    return;
  }
  try {
    const stored = await getStoredInboxHandle();
    if (stored && stored.kind === 'directory') {
      inboxHandle = stored;
    } else if (stored && stored.root && stored.root.kind === 'directory') {
      inboxRoot = stored.root;
      inboxFolderName = stored.folderName || 'PhoneDrop';
      inboxHandle = stored.handle || null;
    } else if (stored && stored.handle && stored.handle.kind === 'directory') {
      inboxHandle = stored.handle;
    }

    if (inboxRoot || inboxHandle) {
      inboxPermission = await inboxPermissionState(inboxRoot || inboxHandle);
      inboxReady = inboxPermission === 'granted';
      if (inboxReady) await ensureInboxFolder();
    }
  } catch (error) {
    console.error(error);
    inboxHandle = null;
    inboxRoot = null;
    inboxReady = false;
  }
  updateInboxUi();
}

async function chooseInboxFolder() {
  if (phoneClient) return;
  if (!folderApiSupported()) {
    showToast('Utilise Chrome ou Edge sur cet appareil pour choisir un dossier.', 'bad');
    return;
  }

  try {
    const permissionTarget = inboxRoot || inboxHandle;
    if (permissionTarget && inboxPermission === 'prompt') {
      const permission = await permissionTarget.requestPermission({ mode: 'readwrite' });
      inboxPermission = permission;
      inboxReady = permission === 'granted';
      updateInboxUi();
      if (inboxReady) {
        await ensureInboxFolder();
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
    if (parent.name.toLowerCase() === 'phonedrop') {
      showToast(
        'Choisis le dossier parent qui contient PhoneDrop, par exemple Téléchargements.',
        'bad',
      );
      return;
    }
    inboxRoot = parent;
    inboxFolderName = 'PhoneDrop';
    inboxHandle = await parent.getDirectoryHandle('PhoneDrop', { create: true });
    inboxPermission = 'granted';
    inboxReady = true;
    savedIds = new Set();
    rememberSavedIds();
    await storeInboxHandle().catch((error) => console.error(error));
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

function reloadAsHost(notice = '') {
  if (reloading) return;
  reloading = true;
  token = '';
  localStorage.removeItem(TOKEN_KEY);
  if (notice) sessionStorage.setItem(NOTICE_KEY, notice);
  location.reload();
}

async function leaveDeviceSession() {
  leaving = true;
  if (token) {
    try {
      await api('/api/session', { method: 'DELETE' });
    } catch {
      // Leaving locally must still work if the server is unreachable.
    }
  }
  reloadAsHost();
}

function iphoneModelName() {
  const width = Math.min(screen.width || 0, screen.height || 0);
  const height = Math.max(screen.width || 0, screen.height || 0);
  const density = Math.round((window.devicePixelRatio || 1) * 10) / 10;
  const models = [
    [430, 932, 3, 'iPhone 15 Pro Max'],
    [428, 926, 3, 'iPhone 12 Pro Max'],
    [414, 896, 3, 'iPhone 11 Pro Max'],
    [414, 896, 2, 'iPhone 11'],
    [414, 736, 3, 'iPhone 8 Plus'],
    [393, 852, 3, 'iPhone 15 Pro'],
    [390, 844, 3, 'iPhone 14'],
    [375, 812, 3, 'iPhone 13 mini'],
    [375, 667, 2, 'iPhone SE'],
    [320, 568, 2, 'iPhone SE (1re génération)'],
  ];
  const match = models.find(
    ([modelWidth, modelHeight, modelDensity]) =>
      modelWidth === width && modelHeight === height && modelDensity === density,
  );
  return match ? match[3] : 'iPhone';
}

function detectModel() {
  const ua = navigator.userAgent;
  const android = ua.match(/Android[^;]*;\s*([^;)]+?)(?:\s+Build\/[^;)]*)?\)/i);
  if (android && android[1] && android[1].trim().toLowerCase() !== 'wv') {
    return android[1].trim();
  }
  if (/iPhone|iPod/i.test(ua)) return iphoneModelName();
  if (/iPad/i.test(ua)) return 'iPad';
  if (/Windows/i.test(ua)) return 'PC Windows';
  if (/Macintosh/i.test(ua)) return 'Mac';
  if (/Linux|CrOS/i.test(ua)) return 'PC Linux';
  return 'Appareil';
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
  document.body.classList.add('pairing-page');
  document.body.classList.remove('device-page');
  $('#appView').classList.add('hidden');
  $('#connectView').classList.add('hidden');
  $('#pairView').classList.remove('hidden');
  $('#deviceName').classList.add('hidden');
  $('#forgetBtn').classList.add('hidden');
  const error = $('#pairError');
  if (message) {
    error.textContent = message;
    error.classList.remove('hidden');
  } else {
    error.classList.add('hidden');
  }
}

function showConnectView() {
  document.body.classList.add('pairing-page');
  document.body.classList.remove('device-page');
  $('#pairView').classList.add('hidden');
  $('#appView').classList.add('hidden');
  $('#connectView').classList.remove('hidden');
  $('#deviceName').classList.add('hidden');
  $('#forgetBtn').classList.add('hidden');
}

function showHostView() {
  document.body.classList.remove('pairing-page');
  document.body.classList.remove('device-page');
  $('#pairView').classList.add('hidden');
  $('#connectView').classList.add('hidden');
  $('#appView').classList.remove('hidden');
  $('#hostView').classList.remove('hidden');
  $('#deviceView').classList.add('hidden');
  $('#deviceName').classList.add('hidden');
  $('#forgetBtn').classList.add('hidden');
}

function showDeviceView() {
  document.body.classList.remove('pairing-page');
  document.body.classList.add('device-page');
  $('#pairView').classList.add('hidden');
  $('#connectView').classList.add('hidden');
  $('#appView').classList.remove('hidden');
  $('#hostView').classList.add('hidden');
  $('#deviceView').classList.remove('hidden');
  const deviceLabel = me ? (me.name === me.model ? me.name : `${me.name} · ${me.model}`) : '';
  $('#deviceName').textContent = deviceLabel;
  $('#deviceName').classList.remove('hidden');
  $('#forgetBtn').classList.remove('hidden');
}

function syncHostView() {
  if (role !== 'host') return;
  if (!$('#pairView').classList.contains('hidden')) return;
  if (devices.length > 0) showHostView();
  else showConnectView();
}

async function pairDevice({ code, token: inviteToken } = {}) {
  const data = await api('/api/pair', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      code,
      token: inviteToken,
      name: detectModel(),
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
      if (bootNotice) showToast(bootNotice, 'bad');
      return;
    }
    setStatus('online', 'Serveur connecté');
    await restoreInboxFolder();
    await loadHost();
    syncHostView();
    connectEvents();
    if (bootNotice) showToast(bootNotice, 'bad');
  } catch (error) {
    if (error.status === 401) {
      reloadAsHost('Ta connexion a été révoquée. Tu es revenu à ton propre appareil.');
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
    syncHostView();
    return;
  }
  if (role === 'device') {
    const [data, devicesData] = await Promise.all([
      api('/api/files'),
      api('/api/devices'),
    ]);
    files = data.files || [];
    sentHistory = data.history || [];
    devices = devicesData.devices || [];
    renderRemoteFiles();
    renderHistory();
    renderDevices();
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
  const landingCode = $('#landingPairCode');
  if (landingCode) landingCode.textContent = invite.code;
  $('#joinUrl').value = invite.joinUrl;
  $('#inviteExpiry').textContent = 'Ce code est propre à cet appareil et reste le même.';
  const images = [$('#inviteQr'), $('#landingQr')].filter(Boolean);
  for (const image of images) {
    if (invite.qr) {
      image.src = invite.qr;
      image.parentElement.classList.remove('hidden');
    } else {
      image.removeAttribute('src');
      image.parentElement.classList.add('hidden');
    }
  }
  const landingUrl = $('#landingJoinUrl');
  if (landingUrl && !landingUrl.matches(':focus')) landingUrl.value = invite.joinUrl;
  const baseInput = $('#publicBase');
  if (!baseInput.matches(':focus')) baseInput.value = invite.base || '';
}

function updateSendAvailability() {
  const hasDevices = devices.length > 0;
  const select = $('#targetSelect');
  const input = $('#hostFileInput');
  const zone = $('#hostDrop');
  const warning = $('#hostSendWarning');
  if (!select || !input || !zone || !warning) return;
  select.disabled = !hasDevices;
  input.disabled = !hasDevices;
  zone.classList.toggle('is-disabled', !hasDevices);
  warning.classList.toggle('hidden', hasDevices);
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
    option.textContent = device.name === device.model ? device.name : `${device.name} · ${device.model}`;
    select.append(option);
  }
  select.value = [...select.options].some((option) => option.value === current) ? current : 'all';
  updateSendAvailability();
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
    const downloaded = localAutoSave || savedIds.has(file.id);
    const status = phoneClient ? 'Reçu' : downloaded ? 'Enregistré' : 'En attente';
    const meta = document.createElement('div');
    meta.className = 'file-meta';
    meta.textContent = `${formatSize(file.size)} · ${formatDate(file.createdAt)} · de ${file.ownerName} · ${status}`;
    main.append(name, meta);

    item.append(main);

    if (phoneClient) {
      let action;
      if (iosClient && isMediaFile(file)) {
        action = document.createElement('button');
        action.type = 'button';
        action.textContent = 'Dans Photos';
        action.addEventListener('click', () => saveMediaToPhotos(file, action));
      } else {
        action = document.createElement('a');
        action.textContent = iosClient ? 'Dans Fichiers' : 'Télécharger';
        action.href = fileDownloadUrl(file);
        action.setAttribute('download', file.name);
      }
      action.className = 'download small';
      item.append(action);
    }

    list.append(item);
  }
}

const IMAGE_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'heic', 'heif', 'avif', 'bmp', 'tif', 'tiff']);
const VIDEO_EXTENSIONS = new Set(['mp4', 'mov', 'm4v', 'webm', 'avi', 'mkv', '3gp']);
const MIME_TYPES = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  heic: 'image/heic',
  heif: 'image/heif',
  avif: 'image/avif',
  bmp: 'image/bmp',
  tif: 'image/tiff',
  tiff: 'image/tiff',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  m4v: 'video/x-m4v',
  webm: 'video/webm',
  avi: 'video/x-msvideo',
  mkv: 'video/x-matroska',
  '3gp': 'video/3gpp',
};

function fileExtension(name) {
  const index = name.lastIndexOf('.');
  return index > 0 ? name.slice(index + 1).toLowerCase() : '';
}

function fileMimeType(name) {
  return MIME_TYPES[fileExtension(name)] || 'application/octet-stream';
}

function isMediaFile(file) {
  const extension = fileExtension(file.name);
  return IMAGE_EXTENSIONS.has(extension) || VIDEO_EXTENSIONS.has(extension);
}

function fileDownloadUrl(file) {
  return `/api/files/${encodeURIComponent(file.id)}/download?token=${encodeURIComponent(token)}`;
}

function triggerDownload(blob, name) {
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10000);
}

async function saveMediaToPhotos(file, button) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Préparation…';
  let blob = null;
  try {
    const response = await fetch(fileDownloadUrl(file), { headers: authHeaders() });
    if (!response.ok) throw new Error(`Téléchargement impossible (${response.status})`);
    blob = await response.blob();
    const type =
      blob.type && blob.type !== 'application/octet-stream' ? blob.type : fileMimeType(file.name);
    const shareFile = new File([blob], file.name, { type });
    if (navigator.canShare && navigator.canShare({ files: [shareFile] })) {
      await navigator.share({ files: [shareFile], title: file.name });
      showToast('Choisis « Enregistrer dans Photos » dans le menu.');
    } else {
      triggerDownload(blob, file.name);
      showToast('Fichier téléchargé. Enregistre-le dans Photos depuis Fichiers.', 'bad');
    }
  } catch (error) {
    if (error.name !== 'AbortError') {
      if (blob) {
        triggerDownload(blob, file.name);
        showToast('Fichier téléchargé. Enregistre-le dans Photos depuis Fichiers.', 'bad');
      } else {
        showToast(error.message || 'Impossible d’ouvrir ce fichier.', 'bad');
      }
    }
  } finally {
    button.disabled = false;
    button.textContent = label;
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

    let action;
    if (iosClient && isMediaFile(file)) {
      action = document.createElement('button');
      action.type = 'button';
      action.className = 'download small';
      action.textContent = 'Dans Photos';
      action.addEventListener('click', () => saveMediaToPhotos(file, action));
    } else {
      action = document.createElement('a');
      action.className = 'download small';
      action.textContent = iosClient ? 'Dans Fichiers' : 'Télécharger';
      action.href = fileDownloadUrl(file);
      action.setAttribute('download', file.name);
    }

    item.append(main, action);
    list.append(item);
  }
}

function renderHistory() {
  const list = $('#historyList');
  const empty = $('#historyEmpty');
  if (!list || !empty) return;
  list.innerHTML = '';
  empty.classList.toggle('hidden', sentHistory.length > 0);
  for (const file of sentHistory) {
    const item = document.createElement('li');
    item.className = 'file-item';

    const main = document.createElement('div');
    main.className = 'file-main';
    const name = document.createElement('div');
    name.className = 'file-name';
    name.textContent = file.name;
    const meta = document.createElement('div');
    meta.className = 'file-meta';
    meta.textContent = `${formatSize(file.size)} · ${formatDate(file.createdAt)} · Vers l’autre appareil · Envoyé`;
    main.append(name, meta);

    item.append(main);
    list.append(item);
  }
}

function renderDeviceList(list, empty, { revoke = false, markCurrent = false } = {}) {
  if (!list || !empty) return;
  list.innerHTML = '';
  empty.classList.toggle('hidden', devices.length > 0);
  for (const device of devices) {
    const item = document.createElement('li');
    item.className = 'device-item';

    const main = document.createElement('div');
    main.className = 'device-main';
    const title = document.createElement('div');
    title.className = 'device-title';
    const current = markCurrent && me && device.id === me.id;
    title.textContent = current ? `${device.name} (vous)` : device.name;
    const meta = document.createElement('div');
    meta.className = 'device-meta';
    meta.textContent =
      device.model && device.model !== device.name
        ? `${device.model} · ${formatDate(device.lastSeenAt)}`
        : formatDate(device.lastSeenAt);
    main.append(title, meta);

    item.append(main);

    if (revoke) {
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
      item.append(button);
    }

    list.append(item);
  }
}

function renderDevices() {
  renderDeviceList($('#deviceList'), $('#devicesEmpty'), { revoke: true });
  renderDeviceList($('#devicePeerList'), $('#devicePeersEmpty'), { markCurrent: true });

  if (!devicesLoaded) {
    devicesLoaded = true;
    previousDeviceCount = devices.length;
  } else {
    if (devices.length > previousDeviceCount && !phoneClient && !localAutoSave && !inboxReady) {
      showToast(
        'Téléphone connecté. Autorise le dossier PhoneDrop pour enregistrer ses fichiers.',
        'bad',
      );
      openInboxAuthDialog();
    }
    previousDeviceCount = devices.length;
  }
}

async function refreshRealtime() {
  if (!role || leaving) return;
  try {
    await refreshData();
  } catch (error) {
    if (error.status === 401) {
      reloadAsHost('Ta connexion a été révoquée par l’autre appareil.');
      return;
    }
    setStatus('offline', 'Reconnexion…');
  }
}

function startRealtimeFallback() {
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(() => {
    if (!document.hidden) refreshRealtime();
  }, 4000);
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshRealtime();
  });
  window.addEventListener('focus', () => refreshRealtime());
  window.addEventListener('online', () => {
    refreshRealtime();
    if (!events || events.readyState === EventSource.CLOSED) connectEvents();
  });
}

function connectEvents() {
  if (events) events.close();
  const params = new URLSearchParams();
  if (token) params.set('token', token);
  params.set('device', deviceKey);
  const query = params.toString();
  events = new EventSource(`/api/events${query ? `?${query}` : ''}`);
  events.addEventListener('refresh', () => {
    refreshRealtime();
  });
  events.addEventListener('transfer', (event) => {
    try {
      renderIncomingTransfer(JSON.parse(event.data));
    } catch {
      // ignore malformed transfer events
    }
  });
  events.onerror = () => setStatus('offline', 'Reconnexion…');
  events.onopen = () => setStatus('online', role === 'host' ? 'Serveur connecté' : 'Connecté');
}

function canReceiveTransfer(data) {
  if (!data || !data.id) return false;
  if (role === 'host') return data.direction === 'toPc';
  if (role === 'device') {
    if (data.direction !== 'toPhone') return false;
    return !data.targetDeviceId || !me || data.targetDeviceId === me.id;
  }
  return false;
}

function hideIncomingTransfer(delay = 0) {
  clearTimeout(incomingTransferTimer);
  incomingTransferTimer = setTimeout(() => {
    $('#incomingTransfer').classList.add('hidden');
    document.body.classList.remove('has-transfer');
  }, delay);
}

function renderIncomingTransfer(data) {
  if (!canReceiveTransfer(data)) return;
  clearTimeout(incomingTransferTimer);
  const box = $('#incomingTransfer');
  const label = $('#incomingTransferLabel');
  const value = $('#incomingTransferValue');
  const bar = $('#incomingTransferBar');
  const percent = Number.isFinite(data.percent) ? Math.max(0, Math.min(100, data.percent)) : null;

  box.dataset.state = data.status === 'error' ? 'error' : data.status === 'done' ? 'done' : 'active';
  box.classList.remove('hidden');
  document.body.classList.add('has-transfer');

  if (data.status === 'error') {
    label.textContent = `Réception interrompue · ${data.name || 'fichier'}`;
    value.textContent = 'Échec';
  } else if (data.status === 'done') {
    label.textContent = `Réception terminée · ${data.name || 'fichier'}`;
    value.textContent = '100 %';
  } else {
    label.textContent = `Réception · ${data.name || 'fichier'}`;
    value.textContent = percent === null ? '…' : `${Math.round(percent)} %`;
  }

  if (percent === null) bar.removeAttribute('value');
  else bar.value = percent;

  if (data.status === 'done') hideIncomingTransfer(1400);
  if (data.status === 'error') hideIncomingTransfer(4000);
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
      } else if (xhr.status === 401) {
        reloadAsHost('Ta connexion a été révoquée par l’autre appareil.');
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
  if (role === 'host' && devices.length === 0) {
    showToast('Aucun appareil appairé. Connecte d’abord un téléphone.', 'bad');
    return;
  }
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

  $('#connectForm').addEventListener('submit', async (event) => {
    event.preventDefault();
    const code = $('#connectCodeInput').value.trim();
    const error = $('#connectError');
    if (!/^\d{6}$/.test(code)) {
      error.textContent = 'Le code doit contenir 6 chiffres.';
      error.classList.remove('hidden');
      return;
    }
    try {
      await pairDevice({ code });
      stripUrlParams(['pair']);
    } catch (pairError) {
      error.textContent = pairError.message;
      error.classList.remove('hidden');
    }
  });

  $('#copyLandingJoinUrl').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText($('#landingJoinUrl').value);
      showToast('Lien copié.');
    } catch {
      $('#landingJoinUrl').select();
      document.execCommand('copy');
      showToast('Lien copié.');
    }
  });

  $('#copyLandingPairCode').addEventListener('click', async () => {
    const code = $('#landingPairCode').textContent.trim();
    try {
      await navigator.clipboard.writeText(code);
    } catch {
      const area = document.createElement('textarea');
      area.value = code;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
    showToast('Code copié.');
  });

  $('#pairBackBtn').addEventListener('click', () => {
    if (token) leaveDeviceSession();
    else reloadAsHost();
  });

  $('#chooseFolderBtn').addEventListener('click', chooseInboxFolder);

  $('#dialogChooseFolder').addEventListener('click', () => {
    closeInboxAuthDialog();
    chooseInboxFolder();
  });
  $('#dialogLater').addEventListener('click', closeInboxAuthDialog);

  $('#forgetBtn').addEventListener('click', leaveDeviceSession);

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
startRealtimeFallback();
init();
