import { Worker } from 'bullmq';
import type { FastifyBaseLogger } from 'fastify';
import {
  JOB_ATTEMPTS,
  QUEUE_NAME,
  QUEUE_PREFIX,
  type DispatchJob,
  type DispatchQueue,
  type JobName,
  type JobPayloads,
} from './queue.js';

export interface Consumer {
  close(): Promise<void>;
}

// The consumer side: pulls jobs and hands each to `run`. Jobs are delivered at least once, so `run` must be idempotent.
export function startConsumer(
  queue: DispatchQueue,
  concurrency: number,
  log: FastifyBaseLogger,
  run: (job: DispatchJob) => Promise<void>,
): Consumer {
  const worker = new Worker<JobPayloads[JobName], void, JobName>(
    QUEUE_NAME,
    // BullMQ types name and data independently; the producer in queue.ts only ever pairs them correctly
    (job) => run({ name: job.name, data: job.data } as DispatchJob),
    { connection: queue.connection, prefix: QUEUE_PREFIX, concurrency },
  );
  worker.on('failed', (job, err) => {
    if (job && job.attemptsMade >= JOB_ATTEMPTS) log.error({ err, job: job.name, data: job.data }, 'dispatch_job_dead');
  });
  worker.on('error', (err) => log.error({ err }, 'dispatch_worker_error'));
  return { close: () => worker.close() };
}
