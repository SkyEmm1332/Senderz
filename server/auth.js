import { verifyDeviceToken } from './devices.js';
import { ensureRoom, roomIdFromRequest } from './rooms.js';

const PROXY_HEADERS = ['x-forwarded-for', 'x-real-ip', 'forwarded', 'x-forwarded-proto', 'x-forwarded-host'];

function isProxied(req) {
  return PROXY_HEADERS.some((name) => Boolean(req.headers[name]));
}

export function isLoopback(req) {
  if (isProxied(req)) return false;
  const ip = req.socket.remoteAddress || '';
  return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
}

export function deviceTokenFromRequest(req) {
  const authorization = req.get('authorization') || '';
  if (authorization.toLowerCase().startsWith('bearer ')) {
    return authorization.slice(7).trim();
  }
  const header = req.get('x-device-token');
  if (header) return header;
  return typeof req.query.token === 'string' ? req.query.token : '';
}

export function resolveActor(req) {
  const suppliedToken = deviceTokenFromRequest(req);
  if (suppliedToken) {
    const device = verifyDeviceToken(suppliedToken);
    if (!device) return null;
    return { role: 'device', device, roomId: device.roomId };
  }
  const room = ensureRoom(roomIdFromRequest(req));
  return { role: 'host', roomId: room.id, roomCode: room.code };
}

export function requireActor(req, res, next) {
  const actor = resolveActor(req);
  if (!actor) return res.status(401).json({ error: 'Connexion requise' });
  req.actor = actor;
  return next();
}

export function requireHost(req, res, next) {
  const actor = resolveActor(req);
  if (!actor || actor.role !== 'host') {
    return res.status(403).json({ error: 'Réservé à l’ordinateur hôte' });
  }
  req.actor = actor;
  return next();
}

export function clientIp(req) {
  const forwarded = req.get('x-forwarded-for');
  if (forwarded) return forwarded.split(',')[0].trim();
  return req.socket.remoteAddress || '';
}
