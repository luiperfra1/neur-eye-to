import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { loadEnvFile } from 'node:process';
import express from 'express';
import { Store } from './database';
import { createApp } from './app';
import { attachMediaGateway } from './conversation/media-gateway';
import { MqttTransport, readMqttConfig } from './protocol/mqtt';

const envFile = existsSync('.env') ? '.env' : resolve(import.meta.dirname, '../.env');
if (existsSync(envFile)) loadEnvFile(envFile);
const dev = process.argv.includes('--dev');
const mqttTransport = new MqttTransport(readMqttConfig());
const store = new Store(resolve(process.env.DATABASE_PATH ?? './data/neur-eye-to.sqlite'));
const { app, sessions, errors, auth, leases } = createApp(store, {
  dev,
  mqtt: mqttTransport,
  secure: process.env.COOKIE_SECURE === 'true',
  publicOrigin: process.env.PUBLIC_ORIGIN || undefined,
  basePath: process.env.PUBLIC_BASE_PATH || undefined,
});
if (dev) {
  const { createServer } = await import('vite');
  const vite = await createServer({ server: { middlewareMode: true }, appType: 'spa' });
  app.use(vite.middlewares);
} else {
  const dist = resolve(process.env.STATIC_DIR || 'dist');
  if (!existsSync(resolve(dist, 'index.html')))
    throw new Error('Ejecuta npm run build antes de npm start.');
  app.use(express.static(dist));
  app.get('/{*path}', (_req, res) => res.sendFile(resolve(dist, 'index.html')));
}
app.use(errors);
store.purge(true);
const retention = setInterval(() => store.purge(true), 3600000);
const server = app.listen(Number(process.env.PORT ?? 4310), '127.0.0.1', () =>
  console.log(
    `NEUR-EYE TOS · http://127.0.0.1:${process.env.PORT ?? 4310} · Prototipo de investigación / simulador`,
  ),
);
mqttTransport.start();
const gateway = attachMediaGateway(server, {
  sessions,
  auth,
  leases,
  publicOrigin: process.env.PUBLIC_ORIGIN || undefined,
  rejectUnknownPaths: !dev,
});
let closing = false;
async function shutdown() {
  if (closing) return;
  closing = true;
  clearInterval(retention);
  await sessions.shutdown();
  gateway.close();
  await mqttTransport.close();
  server.closeAllConnections();
  server.close(() => {
    store.close();
    process.exit(0);
  });
}
process.on('SIGINT', () => void shutdown());
process.on('SIGTERM', () => void shutdown());
