'use strict';

/**
 * Учёт онлайн-пользователей. Один пользователь может держать несколько
 * соединений (вкладки), поэтому "онлайн" = есть хотя бы один сокет.
 */
class Presence {
  constructor() {
    this.users = new Map(); // userId -> { user, sockets: Set<socketId> }
  }

  /** @returns {boolean} true, если это первое соединение пользователя */
  add(user, socketId) {
    const entry = this.users.get(user.id);

    if (entry) {
      entry.sockets.add(socketId);
      return false;
    }

    this.users.set(user.id, { user, sockets: new Set([socketId]) });
    return true;
  }

  /** @returns {boolean} true, если это было последнее соединение пользователя */
  remove(userId, socketId) {
    const entry = this.users.get(userId);

    if (!entry) {
      return false;
    }

    entry.sockets.delete(socketId);

    if (entry.sockets.size === 0) {
      this.users.delete(userId);
      return true;
    }

    return false;
  }

  isOnline(userId) {
    return this.users.has(userId);
  }

  list() {
    return Array.from(this.users.values()).map(({ user }) => user);
  }
}

module.exports = Presence;
