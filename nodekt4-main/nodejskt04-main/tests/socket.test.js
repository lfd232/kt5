'use strict';

const http = require('http');
const { io: connect } = require('socket.io-client');

const { app, prisma, resetDatabase, createUserWithRole } = require('./helpers');
const { attachSocket } = require('../src/socket');

let httpServer;
let io;
let url;
let a;
let b;
let c;
const clients = [];

function open(token) {
  const socket = connect(url, {
    auth: token ? { token } : {},
    transports: ['websocket'],
    reconnection: false,
    forceNew: true,
  });
  clients.push(socket);
  return socket;
}

/** Подключается и сразу собирает user:list, чтобы не пропустить событие. */
function openReady(token) {
  const socket = open(token);
  return new Promise((resolve, reject) => {
    socket.once('user:list', (list) => resolve({ socket, list }));
    socket.once('connect_error', reject);
  });
}

function once(socket, event, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Не дождались события ${event}`)), timeout);
    socket.once(event, (payload) => {
      clearTimeout(timer);
      resolve(payload);
    });
  });
}

function emitAck(socket, event, payload) {
  return new Promise((resolve) => socket.emit(event, payload, resolve));
}

beforeAll(async () => {
  await resetDatabase();
  a = await createUserWithRole('USER');
  b = await createUserWithRole('USER');
  c = await createUserWithRole('USER');
  httpServer = http.createServer(app);
  io = attachSocket(httpServer, { prisma });
  await new Promise((resolve) => httpServer.listen(0, resolve));
  url = `http://localhost:${httpServer.address().port}`;
});

afterEach(async () => {
  while (clients.length) {
    clients.pop().close();
  }
  // даём серверу обработать disconnect, чтобы список онлайн не «залипал» между тестами
  await new Promise((resolve) => setTimeout(resolve, 50));
});

afterAll(async () => {
  await new Promise((resolve) => io.close(resolve));
  await prisma.$disconnect();
});

describe('Socket.io: аутентификация', () => {
  test('соединение без токена отклоняется', async () => {
    const socket = open(null);
    const err = await once(socket, 'connect_error');
    expect(err.message).toMatch(/аутентификация/i);
  });

  test('соединение с неверным токеном отклоняется', async () => {
    const socket = open('not.a.jwt');
    const err = await once(socket, 'connect_error');
    expect(err.message).toMatch(/токен/i);
  });

  test('соединение с валидным токеном принимается', async () => {
    const { socket } = await openReady(a.token);
    expect(socket.connected).toBe(true);
  });
});

describe('Socket.io: присутствие', () => {
  test('новый пользователь получает список онлайн, остальные — user:online / user:offline', async () => {

    const first = await openReady(a.token);
    expect(first.list.map((u) => u.id)).toContain(a.user.id);

    const online = once(first.socket, 'user:online');
    const second = await openReady(b.token);

    expect(second.list.map((u) => u.id).sort()).toEqual([a.user.id, b.user.id].sort());
    expect((await online).id).toBe(b.user.id);

    const offline = once(first.socket, 'user:offline');
    second.socket.close();
    expect((await offline).id).toBe(b.user.id);
  });

  test('публичный профиль не содержит email', async () => {
    const { list } = await openReady(a.token);
    list.forEach((u) => expect(u.email).toBeUndefined());
  });
});

describe('Socket.io: сообщения', () => {
  test('message:send доставляется всем как message:new', async () => {
    const { socket: sa } = await openReady(a.token);
    const { socket: sb } = await openReady(b.token);

    const received = once(sb, 'message:new');
    const ack = await emitAck(sa, 'message:send', { text: 'привет' });

    expect(ack.ok).toBe(true);
    const msg = await received;
    expect(msg.text).toBe('привет');
    expect(msg.from.id).toBe(a.user.id);
  });

  test('пустое сообщение отклоняется валидацией', async () => {
    const { socket } = await openReady(a.token);
    const ack = await emitAck(socket, 'message:send', { text: '   ' });
    expect(ack.ok).toBe(false);
  });
});

describe('Socket.io: комнаты', () => {
  test('room:join, room:message и room:leave', async () => {
    const { socket: sa } = await openReady(a.token);
    const { socket: sb } = await openReady(b.token);
    const { socket: sc } = await openReady(c.token);

    expect((await emitAck(sa, 'room:join', { room: 'dev' })).ok).toBe(true);

    const joined = once(sa, 'room:user_joined');
    const ackB = await emitAck(sb, 'room:join', { room: 'dev' });
    expect(ackB.members.map((m) => m.id).sort()).toEqual([a.user.id, b.user.id].sort());
    expect((await joined).user.id).toBe(b.user.id);

    // сообщение комнаты получают только её участники
    let leaked = false;
    sc.on('room:message', () => { leaked = true; });

    const inRoom = once(sb, 'room:message');
    expect((await emitAck(sa, 'room:message', { room: 'dev', text: 'в комнате' })).ok).toBe(true);
    expect((await inRoom).text).toBe('в комнате');

    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(leaked).toBe(false);

    const left = once(sa, 'room:user_left');
    expect((await emitAck(sb, 'room:leave', { room: 'dev' })).ok).toBe(true);
    expect((await left).user.id).toBe(b.user.id);

    // после выхода отправлять в комнату нельзя
    expect((await emitAck(sb, 'room:message', { room: 'dev', text: 'ещё раз' })).ok).toBe(false);
  });

  test('нельзя писать в комнату, в которую не входил', async () => {
    const { socket } = await openReady(a.token);
    const ack = await emitAck(socket, 'room:message', { room: 'secret', text: 'hi' });
    expect(ack.ok).toBe(false);
  });
});
