import type { DelayAnalysis } from '../../../api_models/support.js';
import type { OrderStatus, SupportIntent } from '../../../common_enums/enums.js';
import type { OrderStatusReport } from './tools.js';

const STATUS_PATTERN = /\b(PLACED|ACCEPTED|READY|PICKED_UP|DELIVERED|CANCELLED)\b/g;

const STATUS_SENTENCE: Record<OrderStatus, string> = {
  PLACED: 'We have your order and are waiting for the payment to be confirmed',
  ACCEPTED: 'The restaurant has your order and is preparing it',
  READY: 'Your food is prepared and waiting for a rider to collect it',
  PICKED_UP: 'A rider has collected your order and is on the way to you',
  DELIVERED: 'Your order has arrived',
  CANCELLED: 'This order was cancelled and will not arrive',
};

const minutes = (seconds: number) => Math.max(1, Math.round(seconds / 60));

// three short sentences fit well inside this; anything longer is the model doing something other than answering
const MAX_ANSWER_CHARS = 600;
const OUT_OF_SCOPE = 'I can only help with where your order is and why it is late';

// An answer is acceptable only if it is short and the one status it names is the real one.
export function validateAnswer(answer: string, status: OrderStatus): boolean {
  const named = new Set(answer.match(STATUS_PATTERN));
  return answer.length <= MAX_ANSWER_CHARS && named.size === 1 && named.has(status);
}

export function rulesAnswer(report: OrderStatusReport, delay: DelayAnalysis, intent: SupportIntent): string {
  const parts = [...(intent === 'out_of_scope' ? [OUT_OF_SCOPE] : []), `Status: ${report.status}`, STATUS_SENTENCE[report.status]];
  if (report.eta_seconds !== null && report.eta_seconds > 0) {
    parts.push(`Estimated arrival in about ${minutes(report.eta_seconds)} min`);
  }
  if (intent === 'why_late') {
    parts.push(
      delay.is_late
        ? `It is running about ${minutes(delay.late_by_seconds)} min late. Reason: ${delay.reason_text.replace(/\.$/, '')}`
        : delay.reason_code === 'ON_TIME' || delay.reason_code === 'CANCELLED'
          ? 'It is currently on time'
          : `It is still within the promised time, but note: ${delay.reason_text.replace(/\.$/, '')}`,
    );
  }
  return `${parts.join('. ')}.`;
}
