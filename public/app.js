const TOKEN_KEY = 'senderz.deviceToken';
const HOST_KEY = 'senderz.hostToken';

const $ = (selector) => document.querySelector(selector);

let token = localStorage.getItem(TOKEN_KEY) || '';
let hostToken = localStorage.getItem(HOST_KEY) || '';
let role = null;
let me = null;
let files = [];
let devices = [];
let invite = null;
let events = null;
let toastTimer = null;
let uploading = false;

const initialUrl = new URL(location.href);
const pendingPair = initialUrl.searchParams.get('pair') || '';
const pendingHost = initialUrl.searchParams.get('host') || '';

if (pendingHost) {
  hostToken = pendingHost;
  localStorage.setItem(HOST_KEY, hostToken);
}
stripUrlParams(['host', 'pair']);

function stripUrlParams(names) {
  const url = new URL(location.href);
  for (const name of names) url.searchParams.delete(name);
  history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`);
}

function authHeaders(headers = {}) {
  const result = { ...headers };
  if (token) result.Authorization = `Bearer ${token}`;
  if (hostToken) result['X-Host-Token'] = hostToken;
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
}

function showHostView() {
  $('#pairView').classList.add('hidden');
  $('#appView').classList.remove('hidden');
  $('#hostView').classList.remove('hidden');
  $('#deviceView').classList.add('hidden');
  $('#roleBadge').textContent = 'Hôte';
  $('#roleBadge').classList.remove('hidden');
  $('#deviceName').classList.add('hidden');
  $('#forgetBtn').classList.add('hidden');
}

function showDeviceView() {
  $('#pairView').classList.add('hidden');
  $('#appView').classList.remove('hidden');
  $('#hostView').classList.add('hidden');
  $('#deviceView').classList.remove('hidden');
  $('#roleBadge').textContent = 'Téléphone';
  $('#roleBadge').classList.remove('hidden');
  $('#deviceName').textContent = me ? `${me.name} · ${me.model}` : '';
  $('#deviceName').classList.remove('hidden');
  $('#forgetBtn').classList.remove('hidden');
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
    showPairView(error.message);
  }
}

async function init() {
  setStatus('loading', 'Connexion…');
  try {
    const session = await api('/api/session');
    role = session.role;
    if (role === 'host') {
      showHostView();
      setStatus('online', 'Serveur connecté');
      await loadHost();
      connectEvents();
      return;
    }
    if (role === 'device') {
      me = session.device;
      showDeviceView();
      setStatus('online', 'Connecté');
      await refreshData();
      connectEvents();
      return;
    }
    if (pendingPair) {
      await pairWithLink(pendingPair);
      return;
    }
    showPairView(pendingHost ? 'Lien hôte invalide ou expiré.' : '');
    setStatus('online', 'Serveur accessible');
  } catch (error) {
    if (error.status === 401) {
      token = '';
      hostToken = '';
      localStorage.removeItem(TOKEN_KEY);
      localStorage.removeItem(HOST_KEY);
      role = null;
      showPairView(pendingHost ? 'Lien hôte invalide ou expiré.' : '');
      setStatus('online', 'Serveur accessible');
      return;
    }
    setStatus('offline', 'Serveur indisponible');
    showPairView('Impossible de joindre le serveur Senderz.');
  }
}

async function loadHost() {
  const [info, devicesData, filesData] = await Promise.all([
    api('/api/info'),
    api('/api/devices'),
    api('/api/files'),
  ]);
  $('#inboxPath').textContent = info.inboxDir;
  devices = devicesData.devices;
  files = filesData.files;
  renderTargets();
  renderReceived();
  renderDevices();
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
    return;
  }
  if (role === 'device') {
    const data = await api('/api/files');
    files = data.files;
    renderRemoteFiles();
  }
}

async function loadInvite({ refresh = false, base = '' } = {}) {
  const body = {};
  if (refresh) body.refresh = true;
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
  $('#inviteExpiry').textContent = `Valable jusqu’à ${formatDate(invite.expiresAt)}.`;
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
    badge.textContent = 'Enregistré';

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
}

function connectEvents() {
  if (events) events.close();
  const params = new URLSearchParams();
  if (token) params.set('token', token);
  if (hostToken) params.set('host', hostToken);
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
    if (hostToken) xhr.setRequestHeader('X-Host-Token', hostToken);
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

  $('#forgetBtn').addEventListener('click', () => {
    localStorage.removeItem(TOKEN_KEY);
    location.reload();
  });

  $('#refreshInvite').addEventListener('click', async () => {
    try {
      await loadInvite({ refresh: true, base: $('#publicBase').value.trim() });
      showToast('Nouveau code généré.');
    } catch (error) {
      showToast(error.message, 'bad');
    }
  });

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
