import type { DelayAnalysis } from '../../../api_models/support.js';
import type { OrderStatus, SupportIntent } from '../../../common_enums/enums.js';
import type { OrderStatusReport } from './tools.js';

const STATUS_SENTENCE: Record<OrderStatus, string> = {
  PLACED: 'We have your order and are waiting for the payment to be confirmed',
  ACCEPTED: 'The restaurant has your order and is preparing it',
  READY: 'Your food is prepared and waiting for a rider to collect it',
  PICKED_UP: 'A rider has collected your order and is on the way to you',
  DELIVERED: 'Your order has arrived',
  CANCELLED: 'This order was cancelled and will not arrive',
};

const minutes = (seconds: number) => Math.max(1, Math.round(seconds / 60));

const OUT_OF_SCOPE = 'I can only help with where your order is and why it is late';

// What can be said about lateness depends on where the order is: one that is still coming is running late or on time,
// one that arrived was late or on time, and one that was cancelled is neither.
function latenessSentence(status: OrderStatus, delay: DelayAnalysis): string | null {
  const reason = delay.reason_text.replace(/\.$/, '');
  switch (status) {
    case 'CANCELLED':
      return null;
    case 'DELIVERED':
      return delay.is_late
        ? `It arrived about ${minutes(delay.late_by_seconds)} min late. Reason: ${reason}`
        : 'It arrived on time';
    case 'PLACED':
    case 'ACCEPTED':
    case 'READY':
    case 'PICKED_UP':
      return delay.is_late
        ? `It is running about ${minutes(delay.late_by_seconds)} min late. Reason: ${reason}`
        : delay.reason_code === 'ON_TIME'
          ? 'It is currently on time'
          : `It is still within the promised time, but note: ${reason}`;
  }
}

// The only place the sentences of a support answer are written. Every one is built from the lookup results, so an
// answer cannot state a status, a time or a reason the database does not hold.
export function composeAnswer(report: OrderStatusReport, delay: DelayAnalysis, intent: SupportIntent): string {
  const parts = [
    intent === 'out_of_scope' ? OUT_OF_SCOPE : null,
    `Status: ${report.status}`,
    STATUS_SENTENCE[report.status],
    report.eta_seconds !== null && report.eta_seconds > 0
      ? `Estimated arrival in about ${minutes(report.eta_seconds)} min`
      : null,
    intent === 'why_late' ? latenessSentence(report.status, delay) : null,
  ];
  return `${parts.filter((part) => part !== null).join('. ')}.`;
}
