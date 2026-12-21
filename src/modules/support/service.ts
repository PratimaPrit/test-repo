import type { Deps } from '../../container.js';
import { findOrder, findRecentOrdersOfCustomer } from '../../db/query/orders.js';
import type { OrderRow } from '../../db/schema/index.js';
import type { UserActor } from '../../shared/actor.js';
import type { SupportIntent } from '../../shared/enums.js';
import { AppError } from '../../shared/errors.js';
import { rulesAnswer, validateAnswer } from './rules.js';
import type { AskResponse } from './schemas.js';
import { makeTools, type SupportTools } from './tools.js';

type SupportDeps = Pick<Deps, 'db' | 'locations' | 'llm'>;

const LATE_QUESTION = /late|delay|long|slow|why/i;
const intentOf = (question: string): SupportIntent => (LATE_QUESTION.test(question) ? 'why_late' : 'where_is_my_order');

async function resolveOrder(deps: SupportDeps, caller: UserActor, orderId: string | undefined): Promise<OrderRow | undefined> {
  const { orm } = deps.db;
  if (orderId !== undefined) {
    const order = await findOrder(orm, orderId);
    // same response for "does not exist" and "not yours": the endpoint must not confirm other customers' order ids
    if (!order || (caller.role !== 'admin' && order.customerId !== caller.id)) {
      throw new AppError('ORDER_NOT_FOUND', 'Order not found');
    }
    return order;
  }
  if (caller.role === 'admin') {
    throw new AppError('VALIDATION_ERROR', 'order_id is required for admin callers', [{ path: 'body/order_id', message: 'is required' }]);
  }
  return (await findRecentOrdersOfCustomer(orm, caller.id, 1)).at(0);
}

const lookedUp = (tools: SupportTools, orderId: string) =>
  tools.calls.some((call) => call.name === 'get_order_status' && (call.input as { order_id?: string }).order_id === orderId);

export async function ask(deps: SupportDeps, caller: UserActor, question: string, orderId?: string): Promise<AskResponse> {
  const intent = intentOf(question);
  const order = await resolveOrder(deps, caller, orderId);
  if (!order) {
    return {
      answer: "I couldn't find any orders on your account.",
      order_id: null,
      status: null,
      eta_seconds: null,
      intent,
      delay: null,
      source: 'rules',
      tool_calls: [],
    };
  }

  // The structured fields always come from these deterministic reads, never from model text.
  const facts = makeTools(deps, caller);
  const [report, delay] = await Promise.all([facts.getOrderStatus(order.id), facts.getDelayAnalysis(order.id)]);
  if ('error' in report || 'error' in delay) throw new AppError('ORDER_NOT_FOUND', 'Order not found');
  const answered = { order_id: order.id, status: report.status, eta_seconds: report.eta_seconds, intent, delay };

  if (deps.llm) {
    const tools = makeTools(deps, caller);
    const text = await deps.llm.answer({ question, orderId: order.id, tools });
    if (text !== null && validateAnswer(text, report.status) && lookedUp(tools, order.id)) {
      return { ...answered, answer: text, source: 'llm', tool_calls: [...tools.calls] };
    }
  }
  return { ...answered, answer: rulesAnswer(report, delay, intent), source: 'rules', tool_calls: [...facts.calls] };
}
