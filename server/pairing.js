import { ensureRoom, getRoomByCode, getRoomByToken } from './rooms.js';

function inviteFor(room) {
  return {
    code: room.code,
    token: room.id,
    roomId: room.id,
    createdAt: room.createdAt,
  };
}

export function getInvite(roomId) {
  return inviteFor(ensureRoom(roomId));
}

export function findInvite({ code, token } = {}) {
  let room = null;
  if (token) room = getRoomByToken(token);
  if (!room && code) room = getRoomByCode(code);
  return room ? inviteFor(room) : null;
}
