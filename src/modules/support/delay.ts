import type { OrderRow } from '../../db/schema/index.js';
import type { DelayReason } from '../../shared/enums.js';
import { travelSeconds } from '../../shared/geo.js';
import { dropoffOf, pickupOf } from '../orders/points.js';

const STAGES = ['payment', 'prep', 'assignment', 'pickup', 'transit'] as const;
type Stage = (typeof STAGES)[number];

const HIGH_DEMAND_RATIO = 1.5;

export const REASON_TEXT: Record<DelayReason, string> = {
  ON_TIME: 'The order is on schedule.',
  PAYMENT_PENDING: 'Payment confirmation took longer than usual.',
  RESTAURANT_PREP_SLOW: 'The restaurant took longer than usual to prepare the order.',
  HIGH_DEMAND: 'Demand is very high right now and there are more orders than free riders.',
  RIDER_UNRESPONSIVE: 'A rider who was offered the order did not respond, so it had to be offered again.',
  NO_RIDER_AVAILABLE: 'No rider was available nearby when the order became ready.',
  RIDER_PICKUP_DELAY: 'The rider took longer than expected to reach the restaurant.',
  BATCHED_ROUTE: 'The rider is delivering another order on the same trip.',
  IN_TRANSIT_DELAY: 'The ride from the restaurant is taking longer than expected.',
  CANCELLED: 'The order was cancelled.',
  UNKNOWN: 'The order is late, but no single stage stands out as the cause.',
};

export interface DelayAnalysis {
  is_late: boolean;
  late_by_seconds: number;
  reason_code: DelayReason;
  reason_text: string;
  stages: { [S in Stage as `${S}_s`]: number | null };
  expired_offers: number;
  surge_ratio: number | null;
}

interface StageSpan {
  from: Date | null;
  to: Date | null;
  limitS: number;
}

function spans(order: OrderRow): Record<Stage, StageSpan> {
  return {
    payment: { from: order.createdAt, to: order.paidAt, limitS: 120 },
    prep: { from: order.acceptedAt, to: order.readyAt, limitS: 900 },
    assignment: { from: order.readyAt, to: order.assignedAt, limitS: 120 },
    pickup: { from: order.assignedAt, to: order.pickedUpAt, limitS: 600 },
    transit: {
      from: order.pickedUpAt,
      to: order.deliveredAt,
      limitS: 1.5 * travelSeconds(pickupOf(order), dropoffOf(order)) + 120,
    },
  };
}

function blame(stage: Stage, order: OrderRow, expiredOffers: number): DelayReason {
  switch (stage) {
    case 'payment':
      return 'PAYMENT_PENDING';
    case 'prep':
      return 'RESTAURANT_PREP_SLOW';
    case 'assignment':
      if ((order.surgeRatio ?? 0) >= HIGH_DEMAND_RATIO) return 'HIGH_DEMAND';
      return expiredOffers > 0 ? 'RIDER_UNRESPONSIVE' : 'NO_RIDER_AVAILABLE';
    case 'pickup':
      return 'RIDER_PICKUP_DELAY';
    case 'transit':
      return order.batchId === null ? 'IN_TRANSIT_DELAY' : 'BATCHED_ROUTE';
  }
}

// Deterministic: the same order row and clock always give the same answer, whatever the LLM says.
export function classifyDelay(order: OrderRow, expiredOffers: number, now: Date): DelayAnalysis {
  // a stage still open is measured up to now; once the order is finished nothing keeps running
  const end = order.deliveredAt ?? order.cancelledAt ?? now;
  const table = spans(order);
  const seconds = (stage: Stage): number | null => {
    const { from, to } = table[stage];
    return from === null ? null : Math.max(0, Math.round(((to ?? end).getTime() - from.getTime()) / 1000));
  };

  let worst: { stage: Stage; overrun: number } | undefined;
  for (const stage of STAGES) {
    const overrun = (seconds(stage) ?? 0) - table[stage].limitS;
    if (overrun > 0 && overrun > (worst?.overrun ?? 0)) worst = { stage, overrun };
  }

  const cancelled = order.status === 'CANCELLED';
  const lateBy = cancelled ? 0 : Math.max(0, Math.round((end.getTime() - order.promisedAt.getTime()) / 1000));
  const reason: DelayReason = cancelled
    ? 'CANCELLED'
    : worst
      ? blame(worst.stage, order, expiredOffers)
      : lateBy > 0
        ? 'UNKNOWN'
        : 'ON_TIME';

  return {
    is_late: lateBy > 0,
    late_by_seconds: lateBy,
    reason_code: reason,
    reason_text: REASON_TEXT[reason],
    stages: {
      payment_s: seconds('payment'),
      prep_s: seconds('prep'),
      assignment_s: seconds('assignment'),
      pickup_s: seconds('pickup'),
      transit_s: seconds('transit'),
    },
    expired_offers: expiredOffers,
    surge_ratio: order.surgeRatio,
  };
}
