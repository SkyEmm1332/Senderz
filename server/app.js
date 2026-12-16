import crypto from 'node:crypto';
import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import QRCode from 'qrcode';
import { CA_CERT_FILE, HTTPS_PORT, MAX_FILE_SIZE, PORT, PUBLIC_DIR, ensureDirs } from './config.js';
import { createDevice, getDevice, listDevices, revokeDevice } from './devices.js';
import { clientIp, requireActor, resolveActor } from './auth.js';
import { addEventClient, broadcastRefresh, broadcastTransfer, sendToDevice } from './events.js';
import {
  canAccessFile,
  canAccessPending,
  createLiveReadStream,
  getFile,
  getPendingUpload,
  listFiles,
  listSentFiles,
  registerPeerFile,
  saveUpload,
} from './files.js';
import { findInvite, getInvite } from './pairing.js';
import { ensureRoom } from './rooms.js';
import { isLocalHostname, lanUrls, normalizeBase, requestOrigin } from './network.js';

const PAIR_LIMIT = 20;
const PAIR_WINDOW_MS = 10 * 60 * 1000;
const pairFailures = new Map();

function pairAllowed(ip) {
  const entry = pairFailures.get(ip);
  if (!entry) return true;
  if (entry.reset <= Date.now()) {
    pairFailures.delete(ip);
    return true;
  }
  return entry.count < PAIR_LIMIT;
}

function recordPairFailure(ip) {
  const now = Date.now();
  const entry = pairFailures.get(ip);
  if (!entry || entry.reset <= now) {
    pairFailures.set(ip, { count: 1, reset: now + PAIR_WINDOW_MS });
  } else {
    entry.count += 1;
  }
}

function chooseBase(req) {
  const requested = normalizeBase((req.body || {}).base);
  if (requested) return requested;
  const configured = normalizeBase(process.env.SENDERZ_PUBLIC_URL);
  if (configured) return configured;
  const origin = requestOrigin(req);
  if (origin) {
    const { hostname } = new URL(origin);
    if (!isLocalHostname(hostname)) return origin;
  }
  return lanUrls()[0] || origin || `http://localhost:${PORT}`;
}

export function createApp() {
  ensureDirs();
  const app = express();

  app.disable('x-powered-by');
  app.use((req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data: blob:; style-src 'self' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
    );
    if (req.path.startsWith('/api/')) res.setHeader('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '64kb' }));

  app.get('/api/health', (req, res) => {
    res.json({ ok: true, name: 'Senderz', version: '1.0.0', httpsPort: HTTPS_PORT });
  });

  app.get('/ca.crt', (req, res, next) => {
    if (!fs.existsSync(CA_CERT_FILE)) return res.status(404).end();
    res.setHeader('Content-Type', 'application/x-x509-ca-cert');
    res.setHeader('Content-Disposition', 'attachment; filename="senderz-ca.crt"');
    res.setHeader('Cache-Control', 'no-store');
    return res.sendFile(CA_CERT_FILE, (error) => {
      if (error) next(error);
    });
  });

  app.get('/api/rtc-config', requireActor, (req, res) => {
    const iceServers = [
      { urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] },
    ];
    const turnUrls = String(process.env.SENDERZ_TURN_URL || '')
      .split(',')
      .map((url) => url.trim())
      .filter(Boolean);
    if (turnUrls.length) {
      iceServers.push({
        urls: turnUrls,
        username: process.env.SENDERZ_TURN_USERNAME || '',
        credential: process.env.SENDERZ_TURN_CREDENTIAL || '',
      });
    }
    res.json({ iceServers });
  });

  app.post('/api/register', (req, res) => {
    const { name, model } = req.body || {};
    const roomId = crypto.randomBytes(16).toString('hex');
    const room = ensureRoom(roomId);
    const created = createDevice({ name, model, roomId: room.id });
    return res.status(201).json({
      device: created.device,
      token: created.token,
      room: { code: room.code },
    });
  });

  app.get('/api/session', requireActor, (req, res) => {
    res.json({ device: req.actor.device });
  });

  app.delete('/api/session', requireActor, (req, res) => {
    revokeDevice(req.actor.device.id, req.actor.roomId);
    broadcastRefresh('devices', req.actor.roomId);
    return res.status(204).end();
  });

  app.post('/api/invite', requireActor, async (req, res) => {
    const invite = getInvite(req.actor.roomId);
    const base = chooseBase(req);
    const joinUrl = `${base}/?pair=${invite.token}`;
    let qr = null;
    try {
      qr = await QRCode.toDataURL(joinUrl, { margin: 1, width: 320 });
    } catch {
      qr = null;
    }
    res.json({
      code: invite.code,
      joinUrl,
      qr,
      base,
    });
  });

  app.post('/api/pair', (req, res) => {
    const ip = clientIp(req);
    if (!pairAllowed(ip)) {
      return res.status(429).json({ error: 'Trop de tentatives. Réessaie dans quelques minutes.' });
    }
    const { code, token, name, model } = req.body || {};
    const invite = findInvite({ code, token });
    if (!invite) {
      recordPairFailure(ip);
      return res.status(401).json({ error: 'Code ou lien d’appairage invalide' });
    }
    const actor = resolveActor(req);
    if (actor && actor.roomId === invite.roomId) {
      return res.status(409).json({ error: 'Ce code est déjà le tien.' });
    }
    pairFailures.delete(ip);
    const created = createDevice({ name, model, roomId: invite.roomId });
    broadcastRefresh('devices', invite.roomId);
    return res.status(201).json({ device: created.device, token: created.token });
  });

  app.get('/api/devices', requireActor, (req, res) => {
    res.json({ devices: listDevices(req.actor.roomId) });
  });

  app.delete('/api/devices/:id', requireActor, (req, res) => {
    const removed = revokeDevice(req.params.id, req.actor.roomId);
    if (!removed) return res.status(404).json({ error: 'Appareil introuvable' });
    broadcastRefresh('devices', req.actor.roomId);
    return res.status(204).end();
  });

  app.get('/api/files', requireActor, (req, res) => {
    res.json({
      files: listFiles(req.actor),
      history: listSentFiles(req.actor),
    });
  });

  app.post('/api/files', requireActor, async (req, res, next) => {
    const name = String(req.query.name || req.get('x-file-name') || '').trim();
    if (!name) return res.status(400).json({ error: 'Nom de fichier manquant' });

    const contentLength = Number(req.get('content-length') || 0);
    if (contentLength > MAX_FILE_SIZE) {
      return res.status(413).json({ error: 'Fichier trop volumineux' });
    }

    const roomId = req.actor.roomId;
    const others = listDevices(roomId).filter((device) => device.id !== req.actor.device.id);
    if (!others.length) {
      return res.status(400).json({ error: 'Aucun autre appareil connecté' });
    }

    let targetDeviceId = null;
    const target = String(req.query.target || '').trim();
    if (target && target !== 'all') {
      if (!others.some((device) => device.id === target)) {
        return res.status(400).json({ error: 'Destinataire introuvable' });
      }
      targetDeviceId = target;
    }

    const owner = req.actor.device;
    const transfer = {
      id: crypto.randomUUID(),
      name,
      targetDeviceId,
      fromDeviceId: owner.id,
      fromName: owner.name,
      status: 'uploading',
      loaded: 0,
      size: contentLength || null,
      percent: contentLength ? 0 : null,
    };
    let lastProgressAt = 0;
    const sendProgress = (loaded, force = false) => {
      const now = Date.now();
      if (!force && now - lastProgressAt < 100) return;
      lastProgressAt = now;
      const percent = contentLength ? Math.min(100, Math.round((loaded / contentLength) * 1000) / 10) : null;
      broadcastTransfer(roomId, { ...transfer, loaded, percent });
    };

    try {
      const file = await saveUpload({
        id: transfer.id,
        stream: req,
        name,
        owner,
        targetDeviceId,
        roomId,
        expectedSize: contentLength,
        onProgress: sendProgress,
        onStart: (pending) => {
          transfer.fileId = pending.id;
          sendProgress(0, true);
        },
      });
      broadcastTransfer(roomId, {
        ...transfer,
        status: 'done',
        loaded: file.size,
        size: file.size,
        percent: 100,
        fileId: file.id,
      });
      broadcastRefresh('files', roomId);
      return res.status(201).json({ file });
    } catch (error) {
      broadcastTransfer(roomId, {
        ...transfer,
        status: 'error',
        message: error.message || 'Réception interrompue',
      });
      return next(error);
    }
  });

  app.post('/api/peer/files', requireActor, (req, res) => {
    const { id, name, size, targetDeviceId } = req.body || {};
    const fileSize = Number(size);
    if (!id || typeof id !== 'string' || id.length > 100) {
      return res.status(400).json({ error: 'Identifiant de fichier invalide' });
    }
    if (!name || typeof name !== 'string') {
      return res.status(400).json({ error: 'Nom de fichier manquant' });
    }
    if (!Number.isFinite(fileSize) || fileSize <= 0 || fileSize > MAX_FILE_SIZE) {
      return res.status(400).json({ error: 'Taille de fichier invalide' });
    }
    const target = String(targetDeviceId || '').trim();
    const other = listDevices(req.actor.roomId).find((device) => device.id === target);
    if (!other || other.id === req.actor.device.id) {
      return res.status(400).json({ error: 'Destinataire introuvable' });
    }
    const file = registerPeerFile({
      id,
      name,
      size: fileSize,
      owner: req.actor.device,
      targetDeviceId: other.id,
      roomId: req.actor.roomId,
    });
    broadcastRefresh('files', req.actor.roomId);
    return res.status(201).json({ file });
  });

  app.post('/api/peer/signal', requireActor, (req, res) => {
    const { targetDeviceId, signal } = req.body || {};
    const target = String(targetDeviceId || '').trim();
    if (!target || !signal || typeof signal !== 'object') {
      return res.status(400).json({ error: 'Signal invalide' });
    }
    if (target === req.actor.device.id) {
      return res.status(400).json({ error: 'Destinataire invalide' });
    }
    if (!getDevice(target, req.actor.roomId)) {
      return res.status(404).json({ error: 'Destinataire introuvable' });
    }
    const delivered = sendToDevice(req.actor.roomId, target, 'peer-signal', {
      fromDeviceId: req.actor.device.id,
      signal,
    });
    if (!delivered) return res.status(409).json({ error: 'Appareil hors ligne' });
    return res.status(202).json({ ok: true });
  });

  app.get('/api/files/:id/download', requireActor, (req, res, next) => {
    const pending = getPendingUpload(req.params.id);
    if (pending) {
      if (!canAccessPending(pending, req.actor)) {
        return res.status(404).json({ error: 'Fichier introuvable' });
      }
      res.attachment(pending.filename);
      if (pending.expectedSize) res.setHeader('Content-Length', String(pending.expectedSize));
      const stream = createLiveReadStream(pending);
      res.on('close', () => stream.destroy());
      stream.on('error', (error) => {
        if (!res.headersSent) next(error);
        else res.destroy(error);
      });
      return stream.pipe(res);
    }

    const file = getFile(req.params.id);
    if (!file || file.p2p || !canAccessFile(file, req.actor) || !fs.existsSync(file.storedPath)) {
      return res.status(404).json({ error: 'Fichier introuvable' });
    }
    return res.download(file.storedPath, file.name, (error) => {
      if (error && !res.headersSent) next(error);
    });
  });

  app.get('/api/events', (req, res) => {
    const actor = resolveActor(req);
    if (!actor) return res.status(401).end();
    return addEventClient(req, res, actor);
  });

  app.use(
    express.static(PUBLIC_DIR, {
      index: 'index.html',
      setHeaders: (res, filePath) => {
        if (/\.(?:html|js|css)$/i.test(filePath)) res.setHeader('Cache-Control', 'no-cache');
      },
    }),
  );

  app.use('/api', (req, res) => {
    res.status(404).json({ error: 'Endpoint introuvable' });
  });

  app.get('*', (req, res, next) => {
    res.setHeader('Cache-Control', 'no-cache');
    res.sendFile(path.join(PUBLIC_DIR, 'index.html'), (error) => {
      if (error) next(error);
    });
  });

  app.use((error, req, res, next) => {
    if (res.headersSent) return next(error);
    const status = error.status || 500;
    if (status >= 500) console.error(error);
    return res.status(status).json({ error: status === 500 ? 'Erreur interne' : error.message });
  });

  return app;
}
