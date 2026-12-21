import { loadSettings } from './router/configs/settings.js';
import { ensureAdmin } from './router/core/user.js';
import { mkApp } from './router/lib.js';
import { buildAppState } from './router/routes/app.js';
import { startWorkerRole } from './router/workflows.js';
import { migrate } from './storage_impl/database/store.js';

const SHUTDOWN_GRACE_MS = 10_000;

const conf = loadSettings();
await migrate(conf);
const state = await buildAppState(conf);
const { log } = state;

// a key or model the provider refuses would otherwise show up only as every support answer quietly using the rules
try {
  await state.llm.verify();
} catch (err) {
  await state.close();
  throw err;
}

if (conf.ADMIN_EMAIL !== undefined && conf.ADMIN_PASSWORD !== undefined) {
  await ensureAdmin(state, conf.ADMIN_EMAIL, conf.ADMIN_PASSWORD);
}

const app = conf.ROLE === 'worker' ? null : await mkApp(state);
if (app) {
  await state.hub.start();
  await app.listen({ port: conf.PORT, host: conf.HOST });
}
const worker = conf.ROLE === 'api' ? null : startWorkerRole(state);
log.info({ role: conf.ROLE }, 'tomato_live_started');

let stopping = false;
async function shutdown(signal: NodeJS.Signals) {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, 'shutting_down');
  setTimeout(() => process.exit(1), SHUTDOWN_GRACE_MS).unref();
  await worker?.stop();
  await app?.close();
  if (app) await state.hub.stop();
  await state.close();
  process.exit(0);
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
