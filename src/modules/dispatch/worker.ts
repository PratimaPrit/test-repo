import { Worker } from 'bullmq';
import type { Deps } from '../../container.js';
import { dispatchOrder, expireOffer } from './service.js';
import { startSweepers } from './sweeper.js';
import { JOB_ATTEMPTS, QUEUE_NAME, QUEUE_PREFIX, type DispatchJob, type JobName, type JobPayloads } from './queue.js';

export interface WorkerRole {
  stop(): Promise<void>;
}

// Every handler is idempotent: jobs are delivered at least once and may run after the state has moved on.
async function handle(deps: Deps, job: DispatchJob): Promise<void> {
  switch (job.name) {
    case 'dispatch':
      await dispatchOrder(deps, job.data.orderId);
      return;
    case 'offer-expire':
      await expireOffer(deps, { id: job.data.offerId, orderId: job.data.orderId });
      return;
  }
}

export function startWorkerRole(deps: Deps): WorkerRole {
  const worker = new Worker<JobPayloads[JobName], void, JobName>(
    QUEUE_NAME,
    (job) => handle(deps, { name: job.name, data: job.data } as DispatchJob),
    { connection: deps.queue.connection, prefix: QUEUE_PREFIX, concurrency: deps.config.DISPATCH_CONCURRENCY },
  );
  worker.on('failed', (job, err) => {
    if (job && job.attemptsMade >= JOB_ATTEMPTS) deps.log.error({ err, job: job.name, data: job.data }, 'dispatch_job_dead');
  });
  worker.on('error', (err) => deps.log.error({ err }, 'dispatch_worker_error'));

  deps.relay.start();
  const sweepers = startSweepers(deps);

  return {
    async stop() {
      sweepers.forEach((sweeper) => sweeper.stop());
      await deps.relay.stop();
      await worker.close();
    },
  };
}
