'use strict';

const http = require('http');

const app = require('./app');
const config = require('./config');
const { attachSocket } = require('./socket');

const prisma = app.locals.prisma;

// Socket.io работает на том же HTTP-сервере, что и Express.
const server = http.createServer(app);
const io = attachSocket(server, { prisma });
app.locals.io = io;

server.listen(config.port, () => {
  console.log(`[kt04] API запущен: http://localhost:${config.port} (${config.env})`);
  console.log(`[kt04] Realtime-чат (Socket.io): http://localhost:${config.port}/chat`);
});

async function shutdown(signal) {
  console.log(`[kt04] Получен ${signal}, останавливаем сервер...`);

  // io.close() закрывает и сами сокеты, и нижележащий HTTP-сервер.
  await new Promise((resolve) => io.close(resolve));
  await prisma.$disconnect();
  process.exit(0);
}

process.on('SIGINT', () => {
  shutdown('SIGINT');
});

process.on('SIGTERM', () => {
  shutdown('SIGTERM');
});

module.exports = server;
