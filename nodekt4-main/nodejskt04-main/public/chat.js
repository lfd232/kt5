/* global io */
(function () {
  'use strict';

  const $ = (id) => document.getElementById(id);
  const state = { socket: null, me: null, online: new Map(), rooms: new Set(), current: { type: 'global' } };

  function setError(text) { $('err').textContent = text || ''; }

  async function api(path, body) {
    const res = await fetch(path, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(body),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error((data.error && data.error.message) || 'Ошибка запроса');
    return data;
  }

  function credentials() {
    return { email: $('email').value.trim(), password: $('password').value };
  }

  $('login').addEventListener('click', async () => {
    setError('');
    try {
      const { accessToken } = await api('/auth/login', credentials());
      start(accessToken);
    } catch (e) { setError(e.message); }
  });

  $('register').addEventListener('click', async () => {
    setError('');
    try {
      await api('/auth/register', { ...credentials(), name: $('name').value.trim() });
      const { accessToken } = await api('/auth/login', credentials());
      start(accessToken);
    } catch (e) { setError(e.message); }
  });

  // ── Рендер ────────────────────────────────────────────────────────────
  function addLine(text, meta, system) {
    const div = document.createElement('div');
    div.className = 'msg' + (system ? ' system' : '');
    if (meta) {
      const m = document.createElement('div');
      m.className = 'meta';
      m.textContent = meta;
      div.appendChild(m);
    }
    const t = document.createElement('div');
    t.textContent = text; // textContent — защита от XSS
    div.appendChild(t);
    $('log').appendChild(div);
    $('log').scrollTop = $('log').scrollHeight;
  }

  function renderUsers() {
    const ul = $('users');
    ul.replaceChildren();
    state.online.forEach((u) => {
      const li = document.createElement('li');
      const dot = document.createElement('span');
      dot.className = 'dot';
      li.append(dot, document.createTextNode(u.name + (u.id === state.me.id ? ' (вы)' : '')));
      if (u.id !== state.me.id) {
        li.title = 'Личное сообщение';
        li.addEventListener('click', () => select({ type: 'private', user: u }));
        if (state.current.type === 'private' && state.current.user.id === u.id) li.className = 'active';
      }
      ul.appendChild(li);
    });
  }

  function renderRooms() {
    const ul = $('rooms');
    ul.replaceChildren();
    const global = document.createElement('li');
    global.textContent = '# Общий чат';
    if (state.current.type === 'global') global.className = 'active';
    global.addEventListener('click', () => select({ type: 'global' }));
    ul.appendChild(global);
    state.rooms.forEach((room) => {
      const li = document.createElement('li');
      li.textContent = '# ' + room;
      if (state.current.type === 'room' && state.current.room === room) li.className = 'active';
      li.addEventListener('click', () => select({ type: 'room', room }));
      ul.appendChild(li);
    });
  }

  function select(target) {
    state.current = target;
    $('log').replaceChildren();
    $('leave').classList.toggle('hidden', target.type !== 'room');
    $('title').textContent =
      target.type === 'global' ? 'Общий чат' :
      target.type === 'room' ? 'Комната: ' + target.room :
      'Личные сообщения: ' + target.user.name;
    renderUsers();
    renderRooms();
  }

  // ── Socket.io ─────────────────────────────────────────────────────────
  function start(token) {
    const socket = io({ auth: { token } });
    state.socket = socket;

    socket.on('connect_error', (err) => {
      setError(err.message);
      $('app').classList.add('hidden');
      $('auth').classList.remove('hidden');
      socket.close();
    });

    socket.on('connect', () => {
      $('auth').classList.add('hidden');
      $('app').classList.remove('hidden');
      select({ type: 'global' });
    });

    // Первое событие после подключения: список тех, кто уже онлайн.
    socket.on('user:list', (users) => {
      state.online = new Map(users.map((u) => [u.id, u]));
      const mine = users.find((u) => u.name);
      // профиль текущего пользователя берём из JWT (поле sub)
      const sub = Number(JSON.parse(atob(token.split('.')[1].replace(/-/g, '+').replace(/_/g, '/'))).sub);
      state.me = state.online.get(sub) || mine;
      $('me').textContent = state.me.name;
      renderUsers();
    });

    socket.on('user:online', (u) => {
      state.online.set(u.id, u);
      renderUsers();
      addLine(u.name + ' в сети', null, true);
    });

    socket.on('user:offline', (u) => {
      state.online.delete(u.id);
      renderUsers();
      addLine(u.name + ' вышел из сети', null, true);
    });

    socket.on('message:new', (m) => {
      const mine = m.from.id === state.me.id;
      const peer = m.to === undefined ? null : (mine ? m.to : m.from.id);
      const visible = m.to === undefined
        ? state.current.type === 'global'
        : state.current.type === 'private' && state.current.user.id === peer;
      if (visible) addLine(m.text, m.from.name + ' · ' + new Date(m.createdAt).toLocaleTimeString());
    });

    socket.on('room:message', (m) => {
      if (state.current.type === 'room' && state.current.room === m.room) {
        addLine(m.text, m.from.name + ' · ' + new Date(m.createdAt).toLocaleTimeString());
      }
    });

    socket.on('room:user_joined', ({ room, user }) => {
      if (state.current.type === 'room' && state.current.room === room) addLine(user.name + ' вошёл в комнату', null, true);
    });

    socket.on('room:user_left', ({ room, user }) => {
      if (state.current.type === 'room' && state.current.room === room) addLine(user.name + ' покинул комнату', null, true);
    });
  }

  $('sendForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const text = $('text').value.trim();
    if (!text || !state.socket) return;
    const cur = state.current;
    const done = (res) => { if (!res.ok) addLine(res.error, null, true); };
    if (cur.type === 'global') state.socket.emit('message:send', { text }, done);
    else if (cur.type === 'private') state.socket.emit('message:send', { text, to: cur.user.id }, done);
    else state.socket.emit('room:message', { room: cur.room, text }, done);
    $('text').value = '';
  });

  $('joinForm').addEventListener('submit', (e) => {
    e.preventDefault();
    const room = $('roomName').value.trim();
    if (!room) return;
    state.socket.emit('room:join', { room }, (res) => {
      if (!res.ok) return addLine(res.error, null, true);
      state.rooms.add(room);
      $('roomName').value = '';
      select({ type: 'room', room });
      addLine('В комнате: ' + res.members.map((m) => m.name).join(', '), null, true);
    });
  });

  $('leave').addEventListener('click', () => {
    const room = state.current.room;
    state.socket.emit('room:leave', { room }, (res) => {
      if (!res.ok) return addLine(res.error, null, true);
      state.rooms.delete(room);
      select({ type: 'global' });
    });
  });
})();
