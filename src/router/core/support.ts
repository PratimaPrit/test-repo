import type { SupportAskResponse } from '../../api_models/support.js';
import type { SupportIntent } from '../../common_enums/enums.js';
import { ApiErrorResponse } from '../../domain_models/errors/api_error_response.js';
import type { Order } from '../../domain_models/order.js';
import { findOrder, findRecentOrdersOfCustomer } from '../../storage_impl/orders.js';
import type { AppState } from '../routes/app.js';
import { revealsInstructions } from './support/llm.js';
import { rulesAnswer, validateAnswer } from './support/rules.js';
import { makeTools, type SupportCaller, type SupportTools } from './support/tools.js';
import type { OrderId } from '../../common_utils/id_type.js';

type SupportDeps = Pick<AppState, 'store' | 'locations' | 'llm'>;

// The words a question about an order's whereabouts or lateness can be expected to use. A question with none of
// them is answered from the rules and never reaches the model, so it cannot be used to make the model do other work.
const ABOUT_THE_ORDER =
  /order|food|meal|deliver|rider|driver|courier|restaurant|kitchen|late|delay|slow|long|eta|arriv|status|track|where|when|far|coming|reach|wait|pick|ready|cancel|refund|yet/i;
const LATE_QUESTION = /late|delay|long|slow|why/i;

function intentOf(question: string): SupportIntent {
  if (!ABOUT_THE_ORDER.test(question)) return 'out_of_scope';
  return LATE_QUESTION.test(question) ? 'why_late' : 'where_is_my_order';
}

async function resolveOrder(state: SupportDeps, caller: SupportCaller, orderId: OrderId | undefined): Promise<Order | undefined> {
  const { conn } = state.store;
  if (orderId !== undefined) {
    const order = await findOrder(conn, orderId);
    // same response for "does not exist" and "not yours": the endpoint must not confirm other customers' order ids
    if (!order || (caller.role !== 'admin' && order.customerId !== caller.id)) {
      throw new ApiErrorResponse('ORDER_NOT_FOUND', 'Order not found');
    }
    return order;
  }
  if (caller.role === 'admin') {
    throw new ApiErrorResponse('VALIDATION_ERROR', 'order_id is required for admin callers', [{ path: 'body/order_id', message: 'is required' }]);
  }
  return (await findRecentOrdersOfCustomer(conn, caller.id, 1)).at(0);
}

const lookedUp = (tools: SupportTools, orderId: OrderId) =>
  tools.calls.some((call) => call.name === 'get_order_status' && (call.input as { order_id?: OrderId }).order_id === orderId);

export async function ask(state: SupportDeps, caller: SupportCaller, question: string, orderId?: OrderId): Promise<SupportAskResponse> {
  const intent = intentOf(question);
  const order = await resolveOrder(state, caller, orderId);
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
  const facts = makeTools(state, caller);
  const [report, delay] = await Promise.all([facts.getOrderStatus(order.id), facts.getDelayAnalysis(order.id)]);
  if ('error' in report || 'error' in delay) throw new ApiErrorResponse('ORDER_NOT_FOUND', 'Order not found');
  const answered = { order_id: order.id, status: report.status, eta_seconds: report.eta_seconds, intent, delay };

  if (state.llm && intent !== 'out_of_scope') {
    const tools = makeTools(state, caller);
    const text = await state.llm.answer({ question, orderId: order.id, tools });
    if (text !== null && validateAnswer(text, report.status) && lookedUp(tools, order.id) && !revealsInstructions(text)) {
      return { ...answered, answer: text, source: 'llm', tool_calls: [...tools.calls] };
    }
  }
  return { ...answered, answer: rulesAnswer(report, delay, intent), source: 'rules', tool_calls: [...facts.calls] };
}
