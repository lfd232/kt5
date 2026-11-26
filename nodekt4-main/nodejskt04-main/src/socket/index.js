'use strict';

const crypto = require('crypto');
const { Server } = require('socket.io');
const Joi = require('joi');

const { verifyAccessToken } = require('../utils/jwt');
const { publicUserSelect } = require('../middleware/auth');
const Presence = require('./presence');

const ROOM_PREFIX = 'room:';
const USER_PREFIX = 'user:';

const roomNameSchema = Joi.string()
  .trim()
  .pattern(/^[\p{L}\p{N}_\-. ]+$/u)
  .min(1)
  .max(64)
  .required();

const textSchema = Joi.string().trim().min(1).max(2000).required();

const schemas = {
  messageSend: Joi.object({
    text: textSchema,
    to: Joi.number().integer().positive(),
  }),
  roomJoin: Joi.object({ room: roomNameSchema }),
  roomLeave: Joi.object({ room: roomNameSchema }),
  roomMessage: Joi.object({ room: roomNameSchema, text: textSchema }),
};

const RATE_LIMIT = { max: 20, windowMs: 10 * 1000 };

function authError(message) {
  const error = new Error(message);
  error.data = { status: 401 };
  return error;
}

function extractToken(socket) {
  const fromAuth = socket.handshake.auth && socket.handshake.auth.token;

  if (typeof fromAuth === 'string' && fromAuth) {
    return fromAuth.replace(/^Bearer\s+/i, '');
  }

  const header = socket.handshake.headers.authorization || '';
  const [scheme, token] = header.split(' ');

  return scheme === 'Bearer' && token ? token : null;
}

/** В события уходит только публичная часть профиля (без email и пароля). */
function toPublic(user) {
  return { id: user.id, name: user.name, role: user.role };
}

function roomKey(name) {
  return `${ROOM_PREFIX}${name}`;
}

function createRateLimiter() {
  let windowStart = Date.now();
  let count = 0;

  return function allow() {
    const now = Date.now();

    if (now - windowStart > RATE_LIMIT.windowMs) {
      windowStart = now;
      count = 0;
    }

    count += 1;
    return count <= RATE_LIMIT.max;
  };
}

/**
 * Подключает Socket.io к существующему HTTP-серверу (на котором работает Express).
 *
 * @param {import('http').Server} httpServer
 * @param {{ prisma: import('@prisma/client').PrismaClient }} deps
 */
function attachSocket(httpServer, { prisma }) {
  const io = new Server(httpServer, {
    cors: { origin: true, credentials: true },
    maxHttpBufferSize: 1e5,
  });

  const presence = new Presence();

  // ── Аутентификация: JWT проверяется до установления соединения ──────────
  io.use(async (socket, next) => {
    try {
      const token = extractToken(socket);

      if (!token) {
        return next(authError('Требуется аутентификация'));
      }

      let payload;

      try {
        payload = verifyAccessToken(token);
      } catch (error) {
        return next(authError('Недействительный или истёкший токен'));
      }

      const user = await prisma.user.findUnique({
        where: { id: Number(payload.sub) },
        select: publicUserSelect,
      });

      if (!user) {
        return next(authError('Пользователь не найден'));
      }

      socket.data.user = user;
      return next();
    } catch (error) {
      return next(authError('Ошибка аутентификации'));
    }
  });

  io.on('connection', (socket) => {
    const user = socket.data.user;
    const publicUser = toPublic(user);
    const allow = createRateLimiter();

    socket.join(`${USER_PREFIX}${user.id}`);

    const isFirstConnection = presence.add(publicUser, socket.id);

    // Новый пользователь получает список всех, кто сейчас онлайн (включая себя).
    socket.emit('user:list', presence.list());

    // Остальные узнают, что пользователь появился в сети.
    if (isFirstConnection) {
      socket.broadcast.emit('user:online', publicUser);
    }

    /**
     * Обёртка для обработчиков: проверка лимита, валидация Joi, ack-ответ.
     * Клиент может передать callback последним аргументом и получить { ok, ... }.
     */
    function handle(event, schema, fn) {
      socket.on(event, async (payload, ack) => {
        const reply = typeof ack === 'function' ? ack : () => {};

        try {
          if (!allow()) {
            return reply({ ok: false, error: 'Слишком много сообщений. Подождите немного.' });
          }

          const { error, value } = schema.validate(payload, {
            abortEarly: true,
            stripUnknown: true,
          });

          if (error) {
            return reply({ ok: false, error: error.details[0].message });
          }

          const result = await fn(value);
          return reply({ ok: true, ...result });
        } catch (err) {
          return reply({ ok: false, error: 'Внутренняя ошибка сервера' });
        }
      });
    }

    // ── message:send → message:new ────────────────────────────────────────
    // Без `to` — сообщение всем подключённым, с `to` — личное сообщение.
    handle('message:send', schemas.messageSend, async ({ text, to }) => {
      const message = {
        id: crypto.randomUUID(),
        text,
        from: publicUser,
        createdAt: new Date().toISOString(),
      };

      if (to === undefined) {
        io.emit('message:new', message);
        return { message };
      }

      if (!presence.isOnline(to)) {
        return { ok: false, error: 'Пользователь не в сети' };
      }

      const privateMessage = { ...message, to };
      io.to(`${USER_PREFIX}${to}`).to(`${USER_PREFIX}${user.id}`).emit('message:new', privateMessage);
      return { message: privateMessage };
    });

    // ── room:join ─────────────────────────────────────────────────────────
    handle('room:join', schemas.roomJoin, async ({ room }) => {
      const key = roomKey(room);
      const alreadyIn = socket.rooms.has(key);

      await socket.join(key);

      if (!alreadyIn) {
        socket.to(key).emit('room:user_joined', { room, user: publicUser });
      }

      const sockets = await io.in(key).fetchSockets();
      const members = new Map();
      sockets.forEach((s) => members.set(s.data.user.id, toPublic(s.data.user)));

      return { room, members: Array.from(members.values()) };
    });

    // ── room:leave ────────────────────────────────────────────────────────
    handle('room:leave', schemas.roomLeave, async ({ room }) => {
      const key = roomKey(room);

      if (!socket.rooms.has(key)) {
        return { ok: false, error: 'Вы не состоите в этой комнате' };
      }

      await socket.leave(key);
      io.to(key).emit('room:user_left', { room, user: publicUser });

      return { room };
    });

    // ── room:message ──────────────────────────────────────────────────────
    handle('room:message', schemas.roomMessage, async ({ room, text }) => {
      const key = roomKey(room);

      if (!socket.rooms.has(key)) {
        return { ok: false, error: 'Сначала войдите в комнату (room:join)' };
      }

      const message = {
        id: crypto.randomUUID(),
        room,
        text,
        from: publicUser,
        createdAt: new Date().toISOString(),
      };

      io.to(key).emit('room:message', message);
      return { message };
    });

    // Перед отключением сокет ещё состоит в комнатах — сообщаем им об уходе.
    socket.on('disconnecting', () => {
      socket.rooms.forEach((key) => {
        if (key.startsWith(ROOM_PREFIX)) {
          socket.to(key).emit('room:user_left', {
            room: key.slice(ROOM_PREFIX.length),
            user: publicUser,
          });
        }
      });
    });

    // Остальные получают уведомление, когда пропало последнее соединение пользователя.
    socket.on('disconnect', () => {
      if (presence.remove(user.id, socket.id)) {
        socket.broadcast.emit('user:offline', publicUser);
      }
    });
  });

  io.presence = presence;
  return io;
}

module.exports = { attachSocket };
