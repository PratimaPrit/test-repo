import type { DispatchJob } from '../../scheduler/queue.js';
import { dispatchOrder, expireOffer } from '../core/dispatch.js';
import type { AppState } from '../routes/app.js';

// One workflow per job name; the switch is exhaustive over the job union.
export async function runWorkflow(state: AppState, job: DispatchJob): Promise<void> {
  switch (job.name) {
    case 'dispatch':
      await dispatchOrder(state, job.data.orderId);
      return;
    case 'offer-expire':
      await expireOffer(state, { id: job.data.offerId, orderId: job.data.orderId });
      return;
  }
}
