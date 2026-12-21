import { Queue } from 'bullmq';
import type { RedisClient } from '../redis_interface/index.js';

export const QUEUE_NAME = 'dispatch';
export const QUEUE_PREFIX = 'tomato';
export const JOB_ATTEMPTS = 3;

export interface JobPayloads {
  dispatch: { orderId: string };
  'offer-expire': { offerId: string; orderId: string };
}
export type JobName = keyof JobPayloads;
export type DispatchJob = { [N in JobName]: { name: N; data: JobPayloads[N] } }[JobName];

export interface QueueCounts {
  waiting: number;
  active: number;
  delayed: number;
}

// The producer side: what the rest of the application may ask the scheduler to do.
export interface DispatchQueue {
  readonly connection: RedisClient;
  requestDispatch(orderId: string): Promise<void>;
  scheduleExpiry(offerId: string, orderId: string, delayMs: number): Promise<void>;
  counts(): Promise<QueueCounts>;
  close(): Promise<void>;
}

export function makeQueue(connection: RedisClient): DispatchQueue {
  const queue = new Queue<JobPayloads[JobName], void, JobName>(QUEUE_NAME, {
    connection,
    prefix: QUEUE_PREFIX,
    defaultJobOptions: {
      attempts: JOB_ATTEMPTS,
      backoff: { type: 'exponential', delay: 500 },
      removeOnComplete: true,
      removeOnFail: true,
    },
  });

  return {
    connection,
    // Adding an id that is still queued is a no-op: that is the per-order dedupe. Ids must not contain ':'.
    async requestDispatch(orderId) {
      await queue.add('dispatch', { orderId }, { jobId: `dispatch-${orderId}` });
    },
    async scheduleExpiry(offerId, orderId, delayMs) {
      await queue.add('offer-expire', { offerId, orderId }, { jobId: `expire-${offerId}`, delay: delayMs });
    },
    async counts() {
      const { waiting = 0, active = 0, delayed = 0 } = await queue.getJobCounts('waiting', 'active', 'delayed');
      return { waiting, active, delayed };
    },
    close: () => queue.close(),
  };
}
