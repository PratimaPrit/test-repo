import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { buildContainer } from './container.js';
import { migrate } from './db/client.js';
import { ensureAdmin } from './modules/auth/service.js';
import { startWorkerRole } from './modules/dispatch/worker.js';

const SHUTDOWN_GRACE_MS = 10_000;

const config = loadConfig();
await migrate(config);
const container = await buildContainer(config);
const { log } = container;

if (config.ADMIN_EMAIL !== undefined && config.ADMIN_PASSWORD !== undefined) {
  await ensureAdmin(container, config.ADMIN_EMAIL, config.ADMIN_PASSWORD);
}

const app = config.ROLE === 'worker' ? null : await buildApp(container);
if (app) {
  await container.hub.start();
  await app.listen({ port: config.PORT, host: config.HOST });
}
const worker = config.ROLE === 'api' ? null : startWorkerRole(container);
log.info({ role: config.ROLE }, 'tomato_live_started');

let stopping = false;
async function shutdown(signal: NodeJS.Signals) {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, 'shutting_down');
  setTimeout(() => process.exit(1), SHUTDOWN_GRACE_MS).unref();
  await worker?.stop();
  await app?.close();
  if (app) await container.hub.stop();
  await container.close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
