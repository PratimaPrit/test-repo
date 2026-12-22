import { startConsumer } from '../scheduler/consumer.js';
import type { AppState } from './routes/app.js';
import { runWorkflow } from './workflows/dispatch.js';
import { startSweepers } from './workflows/sweeper.js';

export interface WorkerRole {
  stop(): Promise<void>;
}

// Everything the worker role runs: the queue consumer, the outbox drainer and the reconciliation loops.
export function startWorkerRole(state: AppState): WorkerRole {
  const consumer = startConsumer(state.queue, state.conf.DISPATCH_CONCURRENCY, state.log, (job) =>
    runWorkflow(state, job),
  );
  state.relay.start();
  const sweepers = startSweepers(state);

  return {
    async stop() {
      for (const sweeper of sweepers) sweeper.stop();
      await state.relay.stop();
      await consumer.close();
    },
  };
}
