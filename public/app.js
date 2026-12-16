const TOKEN_KEY = 'senderz.deviceToken';
const SAVED_KEY = 'senderz.savedFileIds';
const NOTICE_KEY = 'senderz.notice';

const $ = (selector) => document.querySelector(selector);

function isIosDevice() {
  const userAgent = navigator.userAgent || '';
  return /iPhone|iPod/i.test(userAgent) || (/Macintosh/i.test(userAgent) && navigator.maxTouchPoints > 1);
}

function isPhoneDevice() {
  const userAgent = navigator.userAgent || '';
  return /iPhone|iPod|Android/i.test(userAgent) || (/Macintosh/i.test(userAgent) && navigator.maxTouchPoints > 1);
}

function isPrivateHostname(hostname) {
  const host = String(hostname || '')
    .toLowerCase()
    .replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
  if (host.endsWith('.local') || host.startsWith('169.254.')) return true;
  if (host.startsWith('10.') || host.startsWith('192.168.')) return true;
  const match = host.match(/^172\.(\d{1,3})\./);
  if (match) {
    const second = Number(match[1]);
    return second >= 16 && second <= 31;
  }
  return false;
}

function applyLocalOnlyUi() {
  const field = $('#publicBaseField');
  if (field) field.classList.toggle('hidden', !isPrivateHostname(location.hostname));
  const scanButton = $('#scanQrBtn');
  if (scanButton) scanButton.classList.toggle('hidden', !phoneClient);
}

const iosClient = isIosDevice();
const phoneClient = isPhoneDevice();

let token = localStorage.getItem(TOKEN_KEY) || '';
let me = null;
let files = [];
let sentHistory = [];
let devices = [];
let lastOtherCount = null;
let invite = null;
let events = null;
let toastTimer = null;
let incomingTransferTimer = null;
let scanStream = null;
let scanTimer = null;
let scanCandidate = '';
let scanCandidateSeenAt = 0;
let scanCanvas = null;
let scanActive = false;
let scanBusy = false;
let scanHttpsPort = null;
let uploading = false;
let savingFiles = false;
let persistChain = Promise.resolve();
let savedIds = loadSavedIds();
let liveDownloadIds = new Set();
let announcedFileIds = new Set();
let filesInitialized = false;
let pollTimer = null;
let leaving = false;
let switchingSession = false;
let viewMode = 'pairing';
let activityMode = 'received';
let pairingManual = false;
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
  const result = { ...headers };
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
    data = null;
  }
  if (!response.ok) {
    const error = new Error((data && data.error) || `Erreur ${response.status}`);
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

const P2P_DB = 'senderz-p2p';
const P2P_STORE = 'blobs';
const memoryBlobs = new Map();
let p2pDbPromise = null;

function openP2pDb() {
  if (!('indexedDB' in window)) return Promise.resolve(null);
  if (!p2pDbPromise) {
    p2pDbPromise = new Promise((resolve) => {
      try {
        const request = indexedDB.open(P2P_DB, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(P2P_STORE);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
  }
  return p2pDbPromise;
}

async function storeBlob(id, blob) {
  memoryBlobs.set(id, blob);
  const db = await openP2pDb();
  if (!db) return;
  await new Promise((resolve) => {
    const tx = db.transaction(P2P_STORE, 'readwrite');
    tx.objectStore(P2P_STORE).put(blob, id);
    tx.oncomplete = resolve;
    tx.onerror = resolve;
    tx.onabort = resolve;
  });
}

async function getStoredBlob(id) {
  if (memoryBlobs.has(id)) return memoryBlobs.get(id);
  const db = await openP2pDb();
  if (!db) return null;
  const blob = await new Promise((resolve) => {
    const tx = db.transaction(P2P_STORE, 'readonly');
    const request = tx.objectStore(P2P_STORE).get(id);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => resolve(null);
  });
  if (blob) memoryBlobs.set(id, blob);
  return blob;
}

async function downloadFile(file) {
  const blob = await getStoredBlob(file.id);
  if (blob) {
    triggerDownload(blob, file.name);
    return;
  }
  triggerFileDownload(file);
}

function updateReceivedHint() {
  const hint = $('#activityHint');
  if (!hint) return;
  const visible = activityMode === 'received';
  hint.classList.toggle('hidden', !visible);
  if (!visible) return;
  hint.textContent = iosClient
    ? 'Sur iPhone, appuie sur « Tout enregistrer » ou sur le bouton d’un fichier pour le sauvegarder.'
    : 'Les nouveaux fichiers sont téléchargés automatiquement sur cet appareil.';
}

function triggerFileDownload(file) {
  const link = document.createElement('a');
  link.href = fileDownloadUrl(file);
  link.download = file.name;
  link.rel = 'noopener';
  document.body.append(link);
  link.click();
  link.remove();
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

async function fetchShareFile(file) {
  const stored = await getStoredBlob(file.id);
  const blob = stored || (await (async () => {
    const response = await fetch(fileDownloadUrl(file), { headers: authHeaders() });
    if (!response.ok) throw new Error(`Téléchargement impossible (${response.status})`);
    return response.blob();
  })());
  const type =
    blob.type && blob.type !== 'application/octet-stream' ? blob.type : fileMimeType(file.name);
  return new File([blob], file.name, { type });
}

async function persistReceivedFiles() {
  if (iosClient || savingFiles) return;

  const pending = files.filter(
    (file) => !savedIds.has(file.id) && !liveDownloadIds.has(file.id),
  );
  if (!pending.length) return;

  savingFiles = true;
  let downloaded = 0;
  try {
    for (const file of pending) {
      await downloadFile(file);
      savedIds.add(file.id);
      rememberSavedIds();
      downloaded += 1;
      if (pending.length > 1) {
        await new Promise((resolve) => setTimeout(resolve, 150));
      }
    }
    renderActivity();
    if (downloaded) {
      showToast(`${downloaded} fichier(s) téléchargé(s) dans Téléchargements.`);
    }
  } catch (error) {
    console.error(error);
    showToast('Le téléchargement automatique a échoué. Réessaie dans un instant.', 'bad');
  } finally {
    savingFiles = false;
  }
}

function queuePersistReceived() {
  persistChain = persistChain
    .then(() => persistReceivedFiles())
    .catch((error) => console.error(error));
}

function setStatus(state, text) {
  const dot = $('#statusDot');
  const label = $('#statusText');
  if (dot) dot.dataset.state = state;
  if (label) label.textContent = text;
}

function setAddDeviceMenu(open) {
  const menu = $('#addDeviceMenu');
  const button = $('#addDeviceBtn');
  if (!menu || !button) return;
  menu.classList.toggle('hidden', !open);
  button.setAttribute('aria-expanded', String(open));
}

function setAccountMenu(open) {
  const menu = $('#accountMenu');
  const button = $('#accountBtn');
  if (!menu || !button) return;
  menu.classList.toggle('hidden', !open);
  button.setAttribute('aria-expanded', String(open));
}

function showToast(message, kind = 'good') {
  const toast = $('#toast');
  toast.textContent = message;
  toast.dataset.kind = kind;
  toast.classList.remove('hidden');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => toast.classList.add('hidden'), 3200);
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

function setPairError(message = '') {
  const error = $('#pairError');
  if (!error) return;
  error.textContent = message;
  error.classList.toggle('is-visible', Boolean(message));
}

function showPairView(message = '') {
  document.body.classList.add('pairing-page');
  document.body.classList.remove('app-page');
  $('#appView').classList.add('hidden');
  $('#pairView').classList.remove('hidden');
  $('#addDeviceBtn')?.classList.add('hidden');
  $('#forgetBtn').classList.add('hidden');
  setAddDeviceMenu(false);
  setAccountMenu(false);
  $('#pairBackBtn').classList.toggle('hidden', !pairingManual);
  $('#createSpaceBtn').classList.toggle('hidden', Boolean(me && invite));
  renderInvite();
  setPairError(message);
}

function showAppView() {
  document.body.classList.remove('pairing-page');
  document.body.classList.add('app-page');
  $('#pairView').classList.add('hidden');
  $('#appView').classList.remove('hidden');
  $('#addDeviceBtn')?.classList.remove('hidden');
  $('#forgetBtn').classList.remove('hidden');
}

function applyView() {
  if (!me) {
    showPairView();
    return;
  }
  if (!pairingManual && devices.length > 1) viewMode = 'app';
  if (viewMode === 'app') showAppView();
  else showPairView();
}

async function enterApp() {
  setStatus('online', 'Connecté');
  await loadData();
  connectEvents();
  applyView();
}

async function startNewSpace(notice = '') {
  const data = await api('/api/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ name: detectModel(), model: detectModel() }),
  });
  token = data.token;
  me = data.device;
  localStorage.setItem(TOKEN_KEY, token);
  files = [];
  sentHistory = [];
  devices = [];
  lastOtherCount = null;
  invite = null;
  filesInitialized = false;
  announcedFileIds.clear();
  liveDownloadIds.clear();
  viewMode = 'pairing';
  pairingManual = false;
  await enterApp();
  if (notice) showToast(notice, 'bad');
}

async function pairDevice({ code, token: inviteToken, beforeEnter } = {}) {
  const previousToken = token;
  const hadPreviousSession = Boolean(previousToken && me);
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
  if (hadPreviousSession) {
    switchingSession = true;
    if (events) {
      events.close();
      events = null;
    }
    closePeerConnections();
    try {
      await api('/api/session', { method: 'DELETE' });
    } catch {
      // The old space can stay untouched if the network drops here.
    }
  }
  token = data.token;
  me = data.device;
  localStorage.setItem(TOKEN_KEY, token);
  files = [];
  sentHistory = [];
  devices = [];
  lastOtherCount = null;
  invite = null;
  filesInitialized = false;
  announcedFileIds.clear();
  liveDownloadIds.clear();
  viewMode = 'pairing';
  pairingManual = false;
  setStatus('online', 'Connecté');
  try {
    if (beforeEnter) await beforeEnter(data);
    await enterApp();
    showToast('Appareil connecté à l’espace.');
  } finally {
    switchingSession = false;
  }
}

async function pairWithLink(inviteToken) {
  try {
    await pairDevice({ token: inviteToken });
  } catch (error) {
    setStatus('online', 'Serveur accessible');
    showPairView(error.message);
  }
}

function parsePairValue(rawValue) {
  const value = String(rawValue || '').trim();
  if (!value) return null;
  if (/^\d{6}$/.test(value)) return { code: value };
  try {
    const url = new URL(value, location.href);
    const pair = url.searchParams.get('pair');
    if (pair) return { token: pair };
  } catch {
    return null;
  }
  return null;
}

function setScanMessage(message = '', isError = false) {
  const node = $('#scanMessage');
  if (!node) return;
  node.textContent = message;
  node.classList.toggle('is-error', Boolean(message) && isError);
  node.classList.toggle('hidden', !message);
}

function stopScanStream() {
  scanActive = false;
  scanCandidate = '';
  scanCandidateSeenAt = 0;
  if (scanTimer) clearTimeout(scanTimer);
  scanTimer = null;
  if (scanStream) {
    for (const track of scanStream.getTracks()) track.stop();
    scanStream = null;
  }
  const video = $('#scanVideo');
  if (video) {
    video.pause();
    video.srcObject = null;
  }
}

function resetScanValidation() {
  $('#scanView')?.classList.remove('is-validated');
  $('#scanSuccess')?.classList.add('hidden');
}

async function playScanValidation() {
  const modal = $('#scanModal');
  const view = $('#scanView');
  const success = $('#scanSuccess');
  if (!modal || modal.classList.contains('hidden') || !view || !success) return;
  $('#scanInsecure')?.classList.add('hidden');
  view.classList.remove('hidden');
  setScanMessage('');
  view.classList.add('is-validated');
  success.classList.remove('hidden');
  await new Promise((resolve) => setTimeout(resolve, 1100));
}

function closeQrScanner() {
  stopScanStream();
  resetScanValidation();
  $('#scanModal')?.classList.add('hidden');
  document.body.classList.remove('scan-open');
  setScanMessage('');
}

async function detectQr(source) {
  if (!('BarcodeDetector' in window)) return null;
  try {
    const detector = new window.BarcodeDetector({ formats: ['qr_code'] });
    const codes = await detector.detect(source);
    return codes?.[0]?.rawValue || null;
  } catch {
    return null;
  }
}

function decodeCanvasQr(canvas) {
  if (!window.jsQR) return null;
  const context = canvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  const image = context.getImageData(0, 0, canvas.width, canvas.height);
  return window.jsQR(image.data, image.width, image.height)?.data || null;
}

function captureVideoFrame(video, maxSide = 720) {
  if (!video.videoWidth || !video.videoHeight) return null;
  if (!scanCanvas) scanCanvas = document.createElement('canvas');
  const scale = Math.min(1, maxSide / Math.max(video.videoWidth, video.videoHeight));
  scanCanvas.width = Math.max(1, Math.round(video.videoWidth * scale));
  scanCanvas.height = Math.max(1, Math.round(video.videoHeight * scale));
  const context = scanCanvas.getContext('2d', { willReadFrequently: true });
  if (!context) return null;
  context.drawImage(video, 0, 0, scanCanvas.width, scanCanvas.height);
  return scanCanvas;
}

async function scanTick() {
  if (!scanActive) return;
  const video = $('#scanVideo');
  if (!video) {
    stopScanStream();
    return;
  }
  let value = null;
  if (video.readyState >= 2 && video.videoWidth) {
    value = await detectQr(video);
    if (!value && window.jsQR) {
      const canvas = captureVideoFrame(video);
      if (canvas) value = decodeCanvasQr(canvas);
    }
  }
  if (!scanActive) return;
  if (value) {
    const parsed = parsePairValue(value);
    if (parsed) {
      const key = parsed.token || parsed.code;
      const now = Date.now();
      if (scanCandidate === key && now - scanCandidateSeenAt >= 120) {
        stopScanStream();
        await handleScanResult(value);
        return;
      }
      scanCandidate = key;
      scanCandidateSeenAt = now;
      setScanMessage('QR code détecté. Vérification…');
    } else {
      scanCandidate = '';
      setScanMessage('QR code non reconnu. Visez le QR code Senderz.', true);
    }
  } else {
    scanCandidate = '';
  }
  scanTimer = setTimeout(() => {
    scanTick().catch(() => {});
  }, 140);
}

async function refreshScanLinks() {
  const httpsLink = $('#scanHttpsLink');
  if (!httpsLink) return;
  const applyHttpsLink = () => {
    const port = scanHttpsPort || 4791;
    const host = location.hostname || 'localhost';
    const suffix = port === 443 ? '' : `:${port}`;
    httpsLink.href = `https://${host}${suffix}${location.pathname}${location.search}`;
  };
  applyHttpsLink();
  if (scanHttpsPort) return;
  try {
    const response = await fetch('/api/health');
    if (!response.ok) return;
    const info = await response.json();
    if (Number.isInteger(info.httpsPort) && info.httpsPort > 0) {
      scanHttpsPort = info.httpsPort;
      applyHttpsLink();
    }
  } catch {
    /* ignore */
  }
}

async function startQrScanner() {
  const modal = $('#scanModal');
  if (!modal) return;
  modal.classList.remove('hidden');
  document.body.classList.add('scan-open');
  resetScanValidation();
  setScanMessage('');
  const view = $('#scanView');
  const insecure = $('#scanInsecure');
  if (!window.isSecureContext) {
    view?.classList.add('hidden');
    insecure?.classList.remove('hidden');
    refreshScanLinks().catch(() => {});
    return;
  }
  view?.classList.remove('hidden');
  insecure?.classList.add('hidden');
  if (!navigator.mediaDevices?.getUserMedia) {
    setScanMessage('Caméra en direct indisponible ici. Prends une photo du QR code.', true);
    return;
  }
  if (!('BarcodeDetector' in window) && !window.jsQR) {
    setScanMessage('Lecture du QR code indisponible ici. Prends une photo.', true);
    return;
  }
  setScanMessage('Autorisation de la caméra…');
  try {
    stopScanStream();
    scanStream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: { facingMode: { ideal: 'environment' }, width: { ideal: 1280 }, height: { ideal: 720 } },
    });
    if (modal.classList.contains('hidden')) {
      stopScanStream();
      return;
    }
    const video = $('#scanVideo');
    video.srcObject = scanStream;
    video.setAttribute('playsinline', '');
    await video.play();
    setScanMessage('');
    scanActive = true;
    scanTick().catch(() => {});
  } catch {
    stopScanStream();
    setScanMessage(
      window.isSecureContext
        ? 'Accès à la caméra impossible. Prends une photo du QR code.'
        : 'La caméra nécessite HTTPS. Prends une photo du QR code.',
      true,
    );
  }
}

function loadPhotoImage(file) {
  const url = URL.createObjectURL(file);
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => resolve({ image, url });
    image.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Image illisible'));
    };
    image.src = url;
  });
}

async function decodeQrImage(image) {
  const width = image.naturalWidth || image.width;
  const height = image.naturalHeight || image.height;
  if (!width || !height) return null;
  const longest = Math.max(width, height);
  let previous = 0;
  for (const limit of [1600, 0]) {
    const target = limit ? Math.min(limit, longest) : longest;
    if (target === previous) continue;
    previous = target;
    const scale = target / longest;
    if (!scanCanvas) scanCanvas = document.createElement('canvas');
    scanCanvas.width = Math.max(1, Math.round(width * scale));
    scanCanvas.height = Math.max(1, Math.round(height * scale));
    const context = scanCanvas.getContext('2d', { willReadFrequently: true });
    if (!context) return null;
    context.drawImage(image, 0, 0, scanCanvas.width, scanCanvas.height);
    let value = await detectQr(scanCanvas);
    if (!value) value = decodeCanvasQr(scanCanvas);
    if (value) return value;
    if (target === longest) break;
  }
  return null;
}

async function decodeQrFromFile(file) {
  if (!file) return;
  stopScanStream();
  setScanMessage('Analyse de la photo…');
  let loaded = null;
  try {
    loaded = await loadPhotoImage(file);
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const value = await decodeQrImage(loaded.image);
    if (!value) {
      setScanMessage('QR code illisible. Rapproche-toi, évite les reflets et réessaie.', true);
      return;
    }
    if (!parsePairValue(value)) {
      setScanMessage('QR code non reconnu. Réessaie.', true);
      return;
    }
    await handleScanResult(value);
  } catch {
    setScanMessage('Impossible de lire cette image.', true);
  } finally {
    if (loaded) URL.revokeObjectURL(loaded.url);
  }
}

async function handleScanResult(rawValue) {
  const parsed = parsePairValue(rawValue);
  if (!parsed) return false;
  if (scanBusy) return true;
  scanBusy = true;
  stopScanStream();
  if (me && invite && !parsed.token && parsed.code === invite.code) {
    closeQrScanner();
    showPairView('Ce code est déjà le tien.');
    showToast('Ce code est déjà le tien.', 'bad');
    scanBusy = false;
    return true;
  }
  setScanMessage('QR code lu. Vérification auprès du serveur…');
  const validateThenClose = async () => {
    await playScanValidation();
    closeQrScanner();
  };
  try {
    if (parsed.token) {
      await pairDevice({ token: parsed.token, beforeEnter: validateThenClose });
    } else {
      await pairDevice({ code: parsed.code, beforeEnter: validateThenClose });
    }
    stripUrlParams(['pair']);
  } catch (error) {
    closeQrScanner();
    const message = error.message || 'Appairage impossible.';
    showPairView(message);
    showToast(message, 'bad');
  } finally {
    scanBusy = false;
  }
  return true;
}

async function leaveSpace() {
  if (leaving) return;
  leaving = true;
  try {
    if (token) await api('/api/session', { method: 'DELETE' });
  } catch {
    // Leaving locally must still work if the server is unreachable.
  }
  if (events) {
    events.close();
    events = null;
  }
  closePeerConnections();
  token = '';
  me = null;
  files = [];
  sentHistory = [];
  devices = [];
  invite = null;
  filesInitialized = false;
  announcedFileIds.clear();
  liveDownloadIds.clear();
  localStorage.removeItem(TOKEN_KEY);
  leaving = false;
  viewMode = 'pairing';
  pairingManual = false;
  setStatus('loading', 'Prêt à connecter');
  try {
    await startNewSpace();
    showToast('Tu as quitté l’espace.');
  } catch (error) {
    setStatus('offline', 'Serveur indisponible');
    showPairView(error.message || 'Impossible de créer un nouvel espace.');
  }
}

async function resetSession(message = '') {
  if (events) {
    events.close();
    events = null;
  }
  closePeerConnections();
  token = '';
  me = null;
  files = [];
  sentHistory = [];
  devices = [];
  invite = null;
  filesInitialized = false;
  announcedFileIds.clear();
  liveDownloadIds.clear();
  localStorage.removeItem(TOKEN_KEY);
  viewMode = 'pairing';
  pairingManual = false;
  setStatus('loading', 'Prêt à connecter');
  try {
    await startNewSpace();
    if (message) showToast(message, 'bad');
  } catch (error) {
    setStatus('offline', 'Serveur indisponible');
    showPairView(message || error.message || 'Impossible de créer un nouvel espace.');
  }
}

async function createNewSpace(button) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Création…';
  try {
    await startNewSpace();
  } catch (error) {
    setStatus('offline', 'Serveur indisponible');
    showPairView(error.message || 'Impossible de créer un nouvel espace.');
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

async function init() {
  setStatus('loading', 'Connexion…');
  if (pendingPair) {
    await pairWithLink(pendingPair);
    return;
  }
  if (!token) {
    try {
      await startNewSpace();
      if (bootNotice) showToast(bootNotice, 'bad');
    } catch (error) {
      setStatus('offline', 'Serveur indisponible');
      showPairView(error.message || 'Impossible de joindre le serveur Senderz.');
    }
    return;
  }
  try {
    const session = await api('/api/session');
    me = session.device;
    viewMode = 'pairing';
    pairingManual = false;
    await enterApp();
    if (bootNotice) showToast(bootNotice, 'bad');
  } catch (error) {
    if (error.status === 401) {
      await resetSession('Ta session a expiré. Un nouvel espace a été créé.');
      return;
    }
    setStatus('offline', 'Serveur indisponible');
    showPairView(error.message || 'Impossible de joindre le serveur Senderz.');
  }
}

async function loadData() {
  const [inviteData, devicesData, filesData] = await Promise.all([
    api('/api/invite', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}',
    }),
    api('/api/devices'),
    api('/api/files'),
  ]);
  invite = inviteData;
  devices = devicesData.devices;
  files = filesData.files;
  sentHistory = filesData.history || [];
  announceNewReceivedFiles(files);
  renderAll();
  queuePersistReceived();
}

async function refreshData() {
  if (!me || leaving || switchingSession) return;
  const [devicesData, filesData] = await Promise.all([api('/api/devices'), api('/api/files')]);
  devices = devicesData.devices;
  files = filesData.files;
  sentHistory = filesData.history || [];
  announceNewReceivedFiles(files);
  renderAll();
  queuePersistReceived();
  applyView();
}

async function refreshRealtime() {
  if (!me || leaving || switchingSession) return;
  try {
    await refreshData();
  } catch (error) {
    if (switchingSession) return;
    if (error.status === 401) {
      resetSession('Ta session a expiré. Rejoins un espace ou crées-en un nouveau.');
      return;
    }
    setStatus('offline', 'Reconnexion…');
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
  if (!invite) {
    for (const code of [$('#pairCode'), $('#landingCode'), $('#navPairCode')]) {
      if (code) code.textContent = '------';
    }
    for (const input of [$('#joinUrl'), $('#landingJoinUrl'), $('#navJoinUrl')]) {
      if (input) input.value = '';
    }
    for (const qr of [$('#inviteQr'), $('#landingQr'), $('#navInviteQr')]) {
      if (qr) qr.removeAttribute('src');
    }
    $('#landingQrWrap')?.classList.add('hidden');
    $('#navQrWrap')?.classList.add('hidden');
    $('#inviteQr')?.parentElement.classList.add('hidden');
    return;
  }
  for (const code of [$('#pairCode'), $('#landingCode'), $('#navPairCode')]) {
    if (code) code.textContent = invite.code;
  }
  for (const input of [$('#joinUrl'), $('#landingJoinUrl'), $('#navJoinUrl')]) {
    if (input) input.value = invite.joinUrl;
  }
  const qr = $('#inviteQr');
  if (qr) {
    if (invite.qr) {
      qr.src = invite.qr;
      qr.parentElement.classList.remove('hidden');
    } else {
      qr.removeAttribute('src');
      qr.parentElement.classList.add('hidden');
    }
  }
  const navQr = $('#navInviteQr');
  if (navQr) {
    if (invite.qr) {
      navQr.src = invite.qr;
      $('#navQrWrap').classList.remove('hidden');
    } else {
      navQr.removeAttribute('src');
      $('#navQrWrap').classList.add('hidden');
    }
  }
  const landingQr = $('#landingQr');
  if (landingQr) {
    if (invite.qr) {
      landingQr.src = invite.qr;
      $('#landingQrWrap').classList.remove('hidden');
    } else {
      landingQr.removeAttribute('src');
      $('#landingQrWrap').classList.add('hidden');
    }
  }
  const baseInput = $('#publicBase');
  if (baseInput && !baseInput.matches(':focus')) baseInput.value = invite.base || '';
}

function otherDevices() {
  return devices.filter((device) => device.id !== (me && me.id));
}

function updateSendAvailability() {
  const hasDevices = otherDevices().length > 0;
  const select = $('#targetSelect');
  const input = $('#sendFileInput');
  const zone = $('#sendDrop');
  const warning = $('#sendWarning');
  const fileBtn = $('#sendFileBtn');
  if (!select || !input || !zone || !warning) return;
  select.disabled = !hasDevices;
  input.disabled = !hasDevices;
  zone.classList.toggle('is-disabled', !hasDevices);
  zone.setAttribute('aria-disabled', String(!hasDevices));
  fileBtn?.classList.toggle('is-disabled', !hasDevices);
  warning.classList.toggle('hidden', hasDevices);
}

function renderTargets() {
  const select = $('#targetSelect');
  if (!select) return;
  const others = otherDevices();
  const current = select.value || '';
  const previousCount = lastOtherCount;
  lastOtherCount = others.length;

  select.innerHTML = '';
  if (others.length !== 1) {
    const all = document.createElement('option');
    all.value = 'all';
    all.textContent = 'Tous les appareils';
    select.append(all);
  }
  for (const device of others) {
    const option = document.createElement('option');
    option.value = device.id;
    option.textContent = device.name;
    select.append(option);
  }

  const values = new Set([...select.options].map((option) => option.value));
  let next = current && values.has(current) ? current : 'all';
  if (!values.has('all')) {
    next = others[0].id;
  }
  if (others.length > 1 && previousCount !== null && previousCount !== others.length) {
    next = 'all';
  }
  select.value = next;
  select.closest('.send-target')?.classList.toggle('hidden', others.length === 1);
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
  const path = `/api/files/${encodeURIComponent(file.id)}/download`;
  return token ? `${path}?token=${encodeURIComponent(token)}` : path;
}

function updateSaveAllButton() {
  const button = $('#receivedSaveAll');
  if (!button) return;
  const pending = activityMode === 'received' && files.some((file) => !savedIds.has(file.id));
  button.classList.toggle('hidden', !iosClient || !pending);
}

function unsavedFiles() {
  return files.filter((file) => !savedIds.has(file.id));
}

async function saveAllFiles(button) {
  const pending = unsavedFiles();
  if (!pending.length) {
    showToast('Tous les fichiers sont déjà enregistrés.');
    return;
  }
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Préparation…';
  try {
    const shareFiles = await Promise.all(pending.map((file) => fetchShareFile(file)));
    if (!navigator.canShare || !navigator.canShare({ files: shareFiles })) {
      showToast('Le partage groupé n’est pas disponible. Utilise le bouton de chaque fichier.', 'bad');
      return;
    }
    await navigator.share({ files: shareFiles, title: 'Fichiers reçus' });
    for (const file of pending) savedIds.add(file.id);
    rememberSavedIds();
    renderActivity();
    showToast(`${pending.length} fichier(s) prêt(s) à enregistrer.`);
  } catch (error) {
    if (error.name !== 'AbortError') {
      showToast(error.message || 'Impossible de préparer les fichiers.', 'bad');
    }
  } finally {
    button.disabled = false;
    button.textContent = label;
    updateSaveAllButton();
  }
}

async function saveMediaToPhotos(file, button) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Préparation…';
  let shareFile = null;
  try {
    shareFile = await fetchShareFile(file);
    if (navigator.canShare && navigator.canShare({ files: [shareFile] })) {
      await navigator.share({ files: [shareFile], title: file.name });
      savedIds.add(file.id);
      rememberSavedIds();
      renderActivity();
      showToast('Choisis « Enregistrer dans Photos » dans le menu.');
    } else {
      triggerDownload(shareFile, file.name);
      showToast('Fichier téléchargé. Enregistre-le dans Photos depuis Fichiers.', 'bad');
    }
  } catch (error) {
    if (error.name !== 'AbortError') {
      if (shareFile) {
        triggerDownload(shareFile, file.name);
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

async function saveFileToDevice(file, button) {
  const label = button.textContent;
  button.disabled = true;
  button.textContent = 'Préparation…';
  let shareFile = null;
  try {
    shareFile = await fetchShareFile(file);
    if (navigator.canShare && navigator.canShare({ files: [shareFile] })) {
      await navigator.share({ files: [shareFile], title: file.name });
      savedIds.add(file.id);
      rememberSavedIds();
      renderActivity();
      showToast('Choisis « Enregistrer dans Fichiers » dans le menu.');
    } else {
      triggerDownload(shareFile, file.name);
      showToast('Fichier téléchargé.', 'bad');
    }
  } catch (error) {
    if (error.name !== 'AbortError') {
      if (shareFile) {
        triggerDownload(shareFile, file.name);
        showToast('Fichier téléchargé.', 'bad');
      } else {
        showToast(error.message || 'Impossible d’ouvrir ce fichier.', 'bad');
      }
    }
  } finally {
    button.disabled = false;
    button.textContent = label;
  }
}

const CODE_EXTENSIONS = new Set([
  'js', 'ts', 'jsx', 'tsx', 'json', 'html', 'css', 'scss', 'py', 'java', 'c', 'cpp', 'cs', 'php',
  'rb', 'go', 'rs', 'sh', 'sql', 'xml', 'yml', 'yaml',
]);
const ARCHIVE_EXTENSIONS = new Set(['zip', 'rar', '7z', 'tar', 'gz', 'bz2', 'xz']);
const DOC_EXTENSIONS = new Set(['doc', 'docx', 'txt', 'rtf', 'odt', 'xls', 'xlsx', 'ppt', 'pptx', 'csv']);

function fileVisualKind(file) {
  const ext = fileExtension(file.name);
  if (ext === 'pdf') return { kind: 'pdf', label: 'pdf' };
  if (CODE_EXTENSIONS.has(ext)) return { kind: 'code', label: ext };
  if (ARCHIVE_EXTENSIONS.has(ext)) return { kind: 'zip', label: ext };
  if (IMAGE_EXTENSIONS.has(ext)) return { kind: 'image', label: ext };
  if (VIDEO_EXTENSIONS.has(ext)) return { kind: 'video', label: ext };
  if (DOC_EXTENSIONS.has(ext)) return { kind: 'doc', label: ext };
  return { kind: 'doc', label: ext || 'file' };
}

function createFileItem(file, { action, meta }) {
  const item = document.createElement('li');
  item.className = 'file-item';

  const visual = fileVisualKind(file);
  const icon = document.createElement('div');
  icon.className = `file-icon file-icon--${visual.kind}`;
  icon.dataset.ext = visual.label.slice(0, 4);
  icon.innerHTML =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 2.5h7l5 5V21.5H6Z"/><path d="M13 2.5v5h5"/></svg>';

  const main = document.createElement('div');
  main.className = 'file-main';
  const name = document.createElement('div');
  name.className = 'file-name';
  name.textContent = file.name;
  const info = document.createElement('div');
  info.className = 'file-meta';
  info.textContent = meta;
  main.append(name, info);

  item.append(icon, main);
  if (action) item.append(action);
  return item;
}

function setActivityMode(mode) {
  activityMode = mode === 'sent' ? 'sent' : 'received';
  renderActivity();
}

function createReceivedAction(file) {
  if (iosClient && isMediaFile(file)) {
    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'download small';
    action.textContent = 'Dans Photos';
    action.addEventListener('click', () => saveMediaToPhotos(file, action));
    return action;
  }
  if (iosClient) {
    const action = document.createElement('button');
    action.type = 'button';
    action.className = 'download small';
    action.textContent = 'Dans Fichiers';
    action.addEventListener('click', () => saveFileToDevice(file, action));
    return action;
  }
  const action = document.createElement('button');
  action.type = 'button';
  action.className = 'download small';
  action.textContent = 'Télécharger';
  action.addEventListener('click', () => {
    downloadFile(file).catch(() => showToast('Téléchargement impossible.', 'bad'));
  });
  return action;
}

function renderActivity() {
  const list = $('#activityList');
  const empty = $('#activityEmpty');
  if (!list || !empty) return;

  const receiving = activityMode !== 'sent';
  const items = receiving ? files : sentHistory;

  document.querySelectorAll('.activity-tab').forEach((tab) => {
    const active = tab.dataset.activity === activityMode;
    tab.classList.toggle('is-active', active);
    tab.setAttribute('aria-selected', String(active));
  });

  const receivedCount = $('#receivedCount');
  const sentCount = $('#sentCount');
  if (receivedCount) receivedCount.textContent = String(files.length);
  if (sentCount) sentCount.textContent = String(sentHistory.length);

  empty.textContent = receiving
    ? 'Aucun fichier reçu pour le moment.'
    : 'Aucun fichier envoyé pour le moment.';

  list.innerHTML = '';
  const showIncoming = receiving && hasActiveIncomingTransfer();
  empty.classList.toggle('hidden', items.length > 0 || showIncoming);

  for (const file of items) {
    let meta;
    let action;
    if (receiving) {
      const status = savedIds.has(file.id) ? 'Enregistré' : 'Reçu';
      meta = `${formatSize(file.size)} · ${formatDate(file.createdAt)} · de ${file.ownerName} · ${status}`;
      action = createReceivedAction(file);
    } else {
      const target = file.targetDeviceId
        ? `vers ${devices.find((device) => device.id === file.targetDeviceId)?.name || 'un appareil'}`
        : 'vers tous les appareils';
      meta = `${formatSize(file.size)} · ${formatDate(file.createdAt)} · ${target}`;
      action = document.createElement('button');
      action.type = 'button';
      action.className = 'download small';
      action.textContent = 'Télécharger';
      action.addEventListener('click', () => {
        downloadFile(file).catch(() => showToast('Téléchargement impossible.', 'bad'));
      });
    }
    list.append(createFileItem(file, { action, meta }));
  }

  updateReceivedHint();
  updateSaveAllButton();
}

const DEVICE_ICONS = {
  phone:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="7" y="2.5" width="10" height="19" rx="2.5"/><path d="M10.5 18.5h3"/></svg>',
  tablet:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4.5" y="2.5" width="15" height="19" rx="2.5"/><path d="M10.5 18.5h3"/></svg>',
  laptop:
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="4" y="5" width="16" height="11" rx="2"/><path d="M2.5 19h19"/></svg>'
};

function deviceIconKind(device) {
  const label = `${device.name || ''} ${device.model || ''}`.toLowerCase();
  if (/ipad|tablet|tab/.test(label)) return 'tablet';
  if (/iphone|android|phone|pixel|galaxy|mobile|téléphone/.test(label)) return 'phone';
  return 'laptop';
}

async function revokeConnectedDevice(device, button) {
  if (!window.confirm(`Révoquer « ${device.name} » ? Cet appareil devra se reconnecter.`)) return;
  button.disabled = true;
  try {
    await api(`/api/devices/${encodeURIComponent(device.id)}`, { method: 'DELETE' });
    await refreshData();
    showToast('Appareil révoqué.');
  } catch (error) {
    button.disabled = false;
    showToast(error.message, 'bad');
  }
}

function renderDevices() {
  const list = $('#deviceList');
  const empty = $('#devicesEmpty');
  const count = $('#deviceCount');
  const addBtn = $('#devicesAddBtn');
  if (!list || !empty) return;
  const others = devices.filter((device) => !me || device.id !== me.id);
  if (count) count.textContent = `(${others.length})`;
  addBtn?.classList.toggle('hidden', others.length > 0);
  list.innerHTML = '';
  empty.classList.toggle('hidden', others.length > 0);
  for (const device of others) {
    const item = document.createElement('li');
    item.className = 'device-item';

    const icon = document.createElement('div');
    icon.className = 'device-icon';
    icon.innerHTML = DEVICE_ICONS[deviceIconKind(device)];

    const main = document.createElement('div');
    main.className = 'device-main';
    const title = document.createElement('div');
    title.className = 'device-title';
    title.textContent = device.name;
    const meta = document.createElement('div');
    meta.className = 'device-meta';
    const status = document.createElement('span');
    status.className = 'device-status';
    status.textContent = 'En ligne';
    meta.append(status, document.createTextNode(formatDate(device.lastSeenAt)));
    main.append(title, meta);

    const action = document.createElement('button');
    action.className = 'device-more';
    action.type = 'button';
    action.title = 'Révoquer cet appareil';
    action.setAttribute('aria-label', `Révoquer ${device.name}`);
    action.innerHTML =
      '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 6 6 6-6 6"/></svg>';
    action.addEventListener('click', () => revokeConnectedDevice(device, action));

    item.append(icon, main, action);
    list.append(item);
  }
}

function renderAll() {
  renderInvite();
  renderTargets();
  renderActivity();
  renderActivity();
  renderDevices();
  updateReceivedHint();
  updateSendAvailability();
}

function canReceiveTransfer(data) {
  if (!data || !data.id || !me) return false;
  if (data.fromDeviceId && data.fromDeviceId === me.id) return false;
  return !data.targetDeviceId || data.targetDeviceId === me.id;
}

function announceNewReceivedFiles(incoming) {
  if (!filesInitialized) {
    for (const file of incoming) announcedFileIds.add(file.id);
    filesInitialized = true;
    return;
  }
  for (const file of incoming) {
    if (announcedFileIds.has(file.id)) continue;
    announcedFileIds.add(file.id);
    renderIncomingTransfer({
      id: file.id,
      fileId: file.id,
      name: file.name,
      fromDeviceId: file.ownerDeviceId,
      targetDeviceId: file.targetDeviceId,
      status: 'done',
      percent: 100,
    });
  }
}

function hasActiveIncomingTransfer() {
  const box = $('#incomingTransfer');
  return Boolean(box && !box.classList.contains('hidden'));
}

function hideIncomingTransfer(delay = 0) {
  clearTimeout(incomingTransferTimer);
  incomingTransferTimer = setTimeout(() => {
    $('#incomingTransfer').classList.add('hidden');
    renderActivity();
  }, delay);
}

function showIncomingProgress({ name = 'fichier', percent = null, status = 'uploading' } = {}) {
  if (activityMode !== 'received') {
    activityMode = 'received';
    renderActivity();
  }
  const box = $('#incomingTransfer');
  if (!box) return;
  const label = $('#incomingTransferLabel');
  const value = $('#incomingTransferValue');
  const bar = $('#incomingTransferBar');
  const empty = $('#activityEmpty');

  box.dataset.state = status === 'error' ? 'error' : status === 'done' ? 'done' : 'active';
  box.classList.remove('hidden');
  if (empty) empty.classList.add('hidden');

  if (status === 'error') {
    label.textContent = `Réception interrompue · ${name}`;
    value.textContent = 'Échec';
  } else if (status === 'done') {
    label.textContent = `Réception terminée · ${name}`;
    value.textContent = '100 %';
  } else {
    label.textContent = `Réception · ${name}`;
    value.textContent = percent === null ? '…' : `${Math.round(percent)} %`;
  }

  if (percent === null) bar.removeAttribute('value');
  else bar.value = percent;

  if (status === 'done') hideIncomingTransfer(1400);
  if (status === 'error') hideIncomingTransfer(4000);
}

function renderIncomingTransfer(data) {
  if (!canReceiveTransfer(data)) return;
  if (data.fileId) announcedFileIds.add(data.fileId);
  const shouldStream =
    !iosClient &&
    data.status === 'uploading' &&
    data.id &&
    !liveDownloadIds.has(data.id);
  if (shouldStream) {
    liveDownloadIds.add(data.id);
    triggerFileDownload({ id: data.id, name: data.name });
  }
  if (data.status === 'done' && data.fileId && liveDownloadIds.has(data.fileId)) {
    savedIds.add(data.fileId);
    rememberSavedIds();
    liveDownloadIds.delete(data.fileId);
  }
  if (data.status === 'error' && data.id) liveDownloadIds.delete(data.id);
  clearTimeout(incomingTransferTimer);
  const percent = Number.isFinite(data.percent) ? Math.max(0, Math.min(100, data.percent)) : null;
  const status = data.status === 'error' ? 'error' : data.status === 'done' ? 'done' : 'uploading';
  showIncomingProgress({ name: data.name || 'fichier', percent, status });
}

function isOutgoingTransfer(data) {
  return Boolean(data && data.id && me && data.fromDeviceId === me.id);
}

function renderOutgoingTransfer(data) {
  if (!isOutgoingTransfer(data)) return;
  const name = data.name || 'fichier';
  if (data.status === 'uploading') {
    const percent = Number.isFinite(data.percent) ? Math.max(0, Math.min(100, data.percent)) : 0;
    showUploadProgress(`Envoi · ${name}`, percent);
  } else if (data.status === 'done') {
    showUploadProgress(`Envoi terminé · ${name}`, 100);
  }
}

function showUploadProgress(label, percent) {
  $('#sendProgress').classList.remove('hidden');
  $('#sendProgressLabel').textContent = label;
  $('#sendProgressValue').textContent = `${Math.round(percent)} %`;
  $('#sendProgressBar').value = percent;
}

function hideUploadProgress() {
  setTimeout(() => $('#sendProgress').classList.add('hidden'), 900);
}

function connectEvents() {
  if (events) events.close();
  const params = new URLSearchParams();
  if (token) params.set('token', token);
  const query = params.toString();
  events = new EventSource(`/api/events${query ? `?${query}` : ''}`);
  events.addEventListener('refresh', () => {
    refreshRealtime();
  });
  events.addEventListener('transfer', (event) => {
    try {
      const data = JSON.parse(event.data);
      renderIncomingTransfer(data);
      renderOutgoingTransfer(data);
    } catch {
      // ignore malformed transfer events
    }
  });
  events.addEventListener('peer-signal', (event) => {
    try {
      const data = JSON.parse(event.data);
      handlePeerSignal(data.fromDeviceId, data.signal).catch((error) => {
        console.warn('Signal direct ignoré', error);
      });
    } catch {
      // ignore malformed signal events
    }
  });
  events.onerror = () => setStatus('offline', 'Reconnexion…');
  events.onopen = () => {
    setStatus('online', 'Connecté');
    loadInvite().catch(() => {});
  };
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

const P2P_CHUNK_SIZE = 64 * 1024;
const P2P_MAX_FILE_SIZE = 512 * 1024 * 1024;
const P2P_OPEN_TIMEOUT_MS = 10000;
const P2P_ACK_TIMEOUT_MS = 60000;
const P2P_BUFFER_HIGH = 4 * 1024 * 1024;
const P2P_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun.cloudflare.com:3478' },
];
const peerEntries = new Map();
let rtcIceServers = P2P_ICE_SERVERS;
let rtcConfigPromise = null;

function loadRtcConfig() {
  if (!rtcConfigPromise) {
    rtcConfigPromise = api('/api/rtc-config')
      .then((data) => {
        if (Array.isArray(data?.iceServers) && data.iceServers.length) {
          rtcIceServers = data.iceServers;
        }
      })
      .catch(() => {});
  }
  return rtcConfigPromise;
}

function randomId() {
  if (globalThis.crypto?.randomUUID) return globalThis.crypto.randomUUID();
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

function p2pSupported() {
  return 'RTCPeerConnection' in window;
}

function closePeerConnections() {
  for (const entry of peerEntries.values()) {
    try {
      entry.pc.close();
    } catch {
      // ignore
    }
  }
  peerEntries.clear();
}

async function postPeerSignal(targetDeviceId, signal) {
  await api('/api/peer/signal', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ targetDeviceId, signal }),
  });
}

function attachDataChannel(entry, channel) {
  entry.channel = channel;
  channel.binaryType = 'arraybuffer';
  channel.onopen = () => entry.openResolve?.(entry);
  channel.onclose = () => entry.openReject?.(new Error('Lien direct fermé'));
  channel.onerror = () => entry.openReject?.(new Error('Lien direct en erreur'));
  channel.onmessage = (event) => {
    handlePeerMessage(entry, event.data).catch((error) => console.warn('P2P message', error));
  };
}

function createPeerEntry(deviceId, { initiator }) {
  const pc = new RTCPeerConnection({ iceServers: rtcIceServers });
  const entry = {
    deviceId,
    pc,
    channel: null,
    initiated: false,
    pendingCandidates: [],
    acks: new Map(),
    receiving: null,
  };
  entry.openPromise = new Promise((resolve, reject) => {
    entry.openResolve = resolve;
    entry.openReject = reject;
  });
  entry.openPromise.catch(() => {});

  pc.onicecandidate = (event) => {
    if (!event.candidate) return;
    postPeerSignal(deviceId, { type: 'ice', candidate: event.candidate }).catch(() => {});
  };
  pc.onconnectionstatechange = () => {
    if (pc.connectionState !== 'failed' && pc.connectionState !== 'closed') return;
    entry.openReject?.(new Error('Connexion directe interrompue'));
    peerEntries.delete(deviceId);
    try {
      pc.close();
    } catch {
      // ignore
    }
  };

  if (initiator) {
    attachDataChannel(entry, pc.createDataChannel('senderz-file', { ordered: true }));
  } else {
    pc.ondatachannel = (event) => attachDataChannel(entry, event.channel);
  }
  peerEntries.set(deviceId, entry);
  return entry;
}

async function flushPeerCandidates(entry) {
  if (!entry.pc.remoteDescription) return;
  const candidates = entry.pendingCandidates.splice(0);
  for (const candidate of candidates) {
    await entry.pc.addIceCandidate(candidate).catch(() => {});
  }
}

async function handlePeerSignal(fromDeviceId, signal) {
  if (!fromDeviceId || !signal || typeof signal !== 'object') return;
  await loadRtcConfig();
  let entry = peerEntries.get(fromDeviceId);

  if (signal.type === 'offer') {
    if (!entry) entry = createPeerEntry(fromDeviceId, { initiator: false });
    await entry.pc.setRemoteDescription(signal.sdp);
    await flushPeerCandidates(entry);
    const answer = await entry.pc.createAnswer();
    await entry.pc.setLocalDescription(answer);
    await postPeerSignal(fromDeviceId, { type: 'answer', sdp: entry.pc.localDescription });
    return;
  }

  if (!entry) entry = createPeerEntry(fromDeviceId, { initiator: false });

  if (signal.type === 'answer') {
    if (entry.pc.signalingState !== 'have-local-offer') return;
    await entry.pc.setRemoteDescription(signal.sdp);
    await flushPeerCandidates(entry);
  } else if (signal.type === 'ice') {
    if (entry.pc.remoteDescription) {
      await entry.pc.addIceCandidate(signal.candidate).catch(() => {});
    } else {
      entry.pendingCandidates.push(signal.candidate);
    }
  }
}

async function ensurePeerChannel(deviceId) {
  await loadRtcConfig();
  let entry = peerEntries.get(deviceId);
  if (!entry) entry = createPeerEntry(deviceId, { initiator: true });
  if (entry.channel && entry.channel.readyState === 'open') return entry;

  if (!entry.initiated) {
    entry.initiated = true;
    const offer = await entry.pc.createOffer();
    await entry.pc.setLocalDescription(offer);
    await postPeerSignal(deviceId, { type: 'offer', sdp: entry.pc.localDescription });
  }

  let timer = null;
  try {
    return await Promise.race([
      entry.openPromise,
      new Promise((_, reject) => {
        timer = setTimeout(() => {
          if (peerEntries.get(deviceId) === entry) peerEntries.delete(deviceId);
          try {
            entry.pc.close();
          } catch {
            // ignore
          }
          reject(new Error('Connexion directe indisponible'));
        }, P2P_OPEN_TIMEOUT_MS);
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

function waitForChannelBuffer(channel) {
  return new Promise((resolve) => {
    if (channel.readyState !== 'open' || channel.bufferedAmount < P2P_BUFFER_HIGH) {
      resolve();
      return;
    }
    let timer = null;
    const done = () => {
      channel.removeEventListener('bufferedamountlow', done);
      channel.removeEventListener('close', done);
      clearTimeout(timer);
      resolve();
    };
    channel.bufferedAmountLowThreshold = P2P_BUFFER_HIGH / 2;
    channel.addEventListener('bufferedamountlow', done);
    channel.addEventListener('close', done);
    timer = setTimeout(done, 8000);
  });
}

function waitForPeerAck(entry, id) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      entry.acks.delete(id);
      reject(new Error('Accusé de réception manquant'));
    }, P2P_ACK_TIMEOUT_MS);
    entry.acks.set(id, () => {
      clearTimeout(timer);
      entry.acks.delete(id);
      resolve();
    });
  });
}

async function handlePeerMessage(entry, data) {
  if (typeof data === 'string') {
    let message = null;
    try {
      message = JSON.parse(data);
    } catch {
      return;
    }
    if (!message || typeof message !== 'object') return;
    if (message.type === 'file-start') {
      entry.receiving = {
        id: String(message.id || ''),
        name: String(message.name || 'fichier'),
        size: Number(message.size) || 0,
        mime: String(message.mime || 'application/octet-stream'),
        chunks: [],
        received: 0,
      };
      showIncomingProgress({ name: entry.receiving.name, percent: 0 });
    } else if (message.type === 'file-end') {
      await finishIncomingPeerFile(entry);
    } else if (message.type === 'file-received') {
      entry.acks.get(message.id)?.();
    }
    return;
  }

  const incoming = entry.receiving;
  if (!incoming) return;
  const buffer = data instanceof ArrayBuffer ? data : await data.arrayBuffer();
  incoming.chunks.push(buffer);
  incoming.received += buffer.byteLength;
  if (incoming.size > 0) {
    showIncomingProgress({
      name: incoming.name,
      percent: Math.min(100, (incoming.received / incoming.size) * 100),
    });
  }
}

async function finishIncomingPeerFile(entry) {
  const incoming = entry.receiving;
  if (!incoming) return;
  entry.receiving = null;
  const blob = new Blob(incoming.chunks, { type: incoming.mime });
  incoming.chunks = [];
  await storeBlob(incoming.id, blob);
  try {
    entry.channel?.send(JSON.stringify({ type: 'file-received', id: incoming.id }));
  } catch {
    // ignore
  }
  showIncomingProgress({ name: incoming.name, percent: 100, status: 'done' });
  showToast(`Fichier reçu en direct · ${incoming.name}`);
  refreshRealtime().catch(() => {});
}

async function sendFileOverPeer(file, deviceId, onProgress) {
  const entry = await ensurePeerChannel(deviceId);
  const channel = entry.channel;
  if (!channel || channel.readyState !== 'open') throw new Error('Lien direct indisponible');

  const transferId = randomId();
  channel.send(
    JSON.stringify({
      type: 'file-start',
      id: transferId,
      name: file.name,
      size: file.size,
      mime: file.type || 'application/octet-stream',
    }),
  );

  let sent = 0;
  while (sent < file.size) {
    if (channel.readyState !== 'open') throw new Error('Lien direct interrompu');
    await waitForChannelBuffer(channel);
    const buffer = await file.slice(sent, sent + P2P_CHUNK_SIZE).arrayBuffer();
    channel.send(buffer);
    sent += buffer.byteLength;
    if (onProgress) onProgress(sent, file.size);
  }

  const ack = waitForPeerAck(entry, transferId);
  channel.send(JSON.stringify({ type: 'file-end', id: transferId }));
  await ack;
  await storeBlob(transferId, file);
  return transferId;
}

async function registerPeerTransfer({ id, name, size, targetDeviceId }) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await api('/api/peer/files', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id, name, size, targetDeviceId }),
      });
      return;
    } catch (error) {
      if (attempt === 2) throw error;
      await new Promise((resolve) => setTimeout(resolve, 400));
    }
  }
}

function uploadOne(file, target, onProgress) {
  return new Promise((resolve, reject) => {
    const params = new URLSearchParams({ name: file.name });
    if (target) params.set('target', target);
    const xhr = new XMLHttpRequest();
    xhr.open('POST', `/api/files?${params.toString()}`);
    if (token) xhr.setRequestHeader('Authorization', `Bearer ${token}`);
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    if (onProgress) {
      xhr.upload.onprogress = (event) => {
        if (event.lengthComputable) onProgress(event.loaded, event.total);
      };
    }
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
        resetSession('Ta session a expiré. Rejoins un espace ou crées-en un nouveau.');
        reject(new Error('Session expirée'));
      } else {
        reject(new Error(data.error || `Échec de l’envoi (${xhr.status})`));
      }
    };
    xhr.onerror = () => reject(new Error('Connexion interrompue pendant l’envoi.'));
    xhr.send(file);
  });
}

async function sendFiles(fileList, { target }) {
  if (uploading) return;
  const selected = [...fileList];
  if (!selected.length) return;
  if (!otherDevices().length) {
    showToast('Aucun autre appareil. Partage ton code pour en connecter un.', 'bad');
    return;
  }
  uploading = true;
  const totalBytes = selected.reduce((sum, file) => sum + (file.size || 0), 0);
  const directTarget = target && target !== 'all' && p2pSupported() ? target : '';
  let completedBytes = 0;
  try {
    for (let index = 0; index < selected.length; index += 1) {
      const file = selected[index];
      const label = `Envoi ${index + 1}/${selected.length} · ${file.name}`;
      showUploadProgress(label, totalBytes ? (completedBytes / totalBytes) * 100 : 0);
      const report = (loaded) => {
        const percent = totalBytes ? ((completedBytes + loaded) / totalBytes) * 100 : 0;
        showUploadProgress(label, percent);
      };
      let sentDirectly = false;
      if (directTarget && file.size <= P2P_MAX_FILE_SIZE) {
        try {
          showUploadProgress(`${label} · direct`, totalBytes ? (completedBytes / totalBytes) * 100 : 0);
          const transferId = await sendFileOverPeer(file, directTarget, report);
          sentDirectly = true;
          try {
            await registerPeerTransfer({
              id: transferId,
              name: file.name,
              size: file.size,
              targetDeviceId: directTarget,
            });
          } catch (error) {
            console.warn('Historique direct non synchronisé', error);
          }
        } catch (error) {
          console.warn('Envoi direct impossible, repli serveur', error);
          showUploadProgress(label, totalBytes ? (completedBytes / totalBytes) * 100 : 0);
        }
      }
      if (!sentDirectly) await uploadOne(file, target, report);
      completedBytes += file.size || 0;
    }
    showToast(`${selected.length} fichier(s) envoyé(s).`);
    await refreshData();
  } catch (error) {
    showToast(error.message, 'bad');
  } finally {
    uploading = false;
    hideUploadProgress();
  }
}

function bindDropzone(zoneId, inputId) {
  const zone = $(`#${zoneId}`);
  const input = $(`#${inputId}`);

  input.addEventListener('change', async () => {
    const selected = [...input.files];
    input.value = '';
    await sendFiles(selected, { target: $('#targetSelect').value });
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
    await sendFiles(event.dataTransfer.files, { target: $('#targetSelect').value });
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
    if (me && invite && code === invite.code) {
      showPairView('Ce code est déjà le tien.');
      return;
    }
    try {
      await pairDevice({ code });
      stripUrlParams(['pair']);
    } catch (error) {
      showPairView(error.message);
    }
  });

  $('#pairBackBtn').addEventListener('click', () => {
    pairingManual = false;
    viewMode = 'app';
    applyView();
  });

  $('#createSpaceBtn').addEventListener('click', (event) => {
    createNewSpace(event.currentTarget);
  });

  $('#forgetBtn').addEventListener('click', leaveSpace);

  $('#addDeviceBtn')?.addEventListener('click', (event) => {
    event.stopPropagation();
    setAccountMenu(false);
    const menu = $('#addDeviceMenu');
    setAddDeviceMenu(menu.classList.contains('hidden'));
  });

  $('#accountBtn')?.addEventListener('click', (event) => {
    event.stopPropagation();
    const menu = $('#accountMenu');
    const willOpen = menu.classList.contains('hidden');
    setAccountMenu(willOpen);
    if (willOpen) setAddDeviceMenu(false);
  });

  $('#createLinkBtn')?.addEventListener('click', (event) => {
    event.stopPropagation();
    setAccountMenu(false);
    setAddDeviceMenu(true);
  });

  $('#devicesAddBtn')?.addEventListener('click', (event) => {
    event.stopPropagation();
    setAccountMenu(false);
    setAddDeviceMenu(true);
  });

  $('#devicesViewAddBtn')?.addEventListener('click', (event) => {
    event.stopPropagation();
    setAccountMenu(false);
    setAddDeviceMenu(true);
  });

  document.addEventListener('click', (event) => {
    if (!event.target.closest('.account')) {
      setAddDeviceMenu(false);
      setAccountMenu(false);
    }
  });

  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') {
      setAddDeviceMenu(false);
      setAccountMenu(false);
      if (!$('#scanModal')?.classList.contains('hidden')) closeQrScanner();
    }
  });

  const setActiveTab = (name) => {
    document.querySelectorAll('.nav-tab').forEach((tab) => {
      tab.classList.toggle('is-active', tab.dataset.tab === name);
    });
    const dashboard = $('.dashboard');
    if (dashboard) dashboard.dataset.view = name;
  };

  document.querySelectorAll('.nav-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      setAddDeviceMenu(false);
      setAccountMenu(false);
      setActiveTab(tab.dataset.tab);
      window.scrollTo({ top: 0, behavior: 'smooth' });
    });
  });

  document.querySelectorAll('.activity-tab').forEach((tab) => {
    tab.addEventListener('click', () => setActivityMode(tab.dataset.activity));
  });

  $('#historyViewAll')?.addEventListener('click', () => {
    setActiveTab('history');
    window.scrollTo({ top: 0, behavior: 'smooth' });
  });

  $('#openPairBtn')?.addEventListener('click', () => {
    pairingManual = true;
    viewMode = 'pairing';
    showPairView();
  });

  $('#applyBase')?.addEventListener('click', async () => {
    try {
      await loadInvite({ base: $('#publicBase').value.trim() });
      showToast('Lien de connexion mis à jour.');
    } catch (error) {
      showToast(error.message, 'bad');
    }
  });

  const copyValue = async (value, label) => {
    const text = String(value || '').trim();
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const area = document.createElement('textarea');
      area.value = text;
      area.setAttribute('readonly', '');
      area.style.position = 'fixed';
      area.style.opacity = '0';
      document.body.append(area);
      area.select();
      document.execCommand('copy');
      area.remove();
    }
    showToast(`${label} copié.`);
  };

  const copyLink = (input) => copyValue(input.value, 'Lien');

  $('#copyJoinUrl')?.addEventListener('click', () => copyLink($('#joinUrl')));
  $('#navCopyJoinUrl')?.addEventListener('click', () => copyLink($('#navJoinUrl')));
  $('#navCopyCode')?.addEventListener('click', () => {
    const code = $('#navPairCode').textContent.trim();
    if (/^\d{6}$/.test(code)) copyValue(code, 'Code');
  });
  $('#landingCopyJoinUrl').addEventListener('click', () => copyLink($('#landingJoinUrl')));
  $('#landingCopyCode').addEventListener('click', () => {
    const code = $('#landingCode').textContent.trim();
    if (/^\d{6}$/.test(code)) copyValue(code, 'Code');
  });

  $('#receivedSaveAll').addEventListener('click', () => saveAllFiles($('#receivedSaveAll')));

  $('#scanQrBtn')?.addEventListener('click', () => {
    startQrScanner().catch(() => {});
  });
  $('#scanClose')?.addEventListener('click', closeQrScanner);
  $('#scanBackdrop')?.addEventListener('click', closeQrScanner);
  $('#scanPhotoBtn')?.addEventListener('click', () => $('#scanFileInput').click());
  $('#scanFileInput')?.addEventListener('change', (event) => {
    const input = event.currentTarget;
    const file = input.files?.[0];
    input.value = '';
    if (file) decodeQrFromFile(file).catch(() => {});
  });

  bindDropzone('sendDrop', 'sendFileInput');
}

applyLocalOnlyUi();
$('#codeInput').value = '';
bindUi();
refreshScanLinks().catch(() => {});
startRealtimeFallback();
init();
