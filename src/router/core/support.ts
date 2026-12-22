import type { SupportAskResponse } from '../../api_models/support.js';
import type { SupportIntent } from '../../common_enums/enums.js';
import { ApiErrorResponse } from '../../domain_models/errors/api_error_response.js';
import type { Order } from '../../domain_models/order.js';
import { findOrder, findRecentOrdersOfCustomer } from '../../storage_impl/orders.js';
import type { AppState } from '../routes/app.js';
import { composeAnswer } from './support/rules.js';
import { makeTools, type SupportCaller, type SupportTools, type ToolName } from './support/tools.js';
import type { OrderId } from '../../common_utils/id_type.js';

type SupportDeps = Pick<AppState, 'store' | 'locations' | 'llm'>;

// The words a question about an order's whereabouts or lateness can be expected to use. A question with none of
// them is answered from the rules and never reaches the model, so it cannot be used to make the model do other work.
const ABOUT_THE_ORDER =
  /order|food|meal|deliver|rider|driver|courier|restaurant|kitchen|late|delay|slow|long|eta|arriv|status|track|where|when|far|coming|reach|wait|pick|ready|cancel|refund|yet/i;
const LATE_QUESTION = /late|delay|long|slow|why/i;

function intentOf(question: string): SupportIntent {
  return !ABOUT_THE_ORDER.test(question)
    ? 'out_of_scope'
    : LATE_QUESTION.test(question)
      ? 'why_late'
      : 'where_is_my_order';
}

async function resolveOrder(
  state: SupportDeps,
  caller: SupportCaller,
  orderId: OrderId | undefined,
): Promise<Order | undefined> {
  const { conn } = state.store;
  if (orderId !== undefined) {
    const order = await findOrder(conn, orderId);
    // same response for "does not exist" and "not yours": the endpoint must not confirm other customers' order ids
    if (!order || (caller.role !== 'admin' && order.customerId !== caller.id)) {
      throw new ApiErrorResponse('ORDER_NOT_FOUND', 'Order not found', []);
    }
    return order;
  } else {
    if (caller.role === 'admin') {
      throw new ApiErrorResponse('VALIDATION_ERROR', 'order_id is required for admin callers', [
        { path: 'body/order_id', message: 'is required' },
      ]);
    }
    return (await findRecentOrdersOfCustomer(conn, caller.id, 1)).at(0);
  }
}

const ran = (tools: SupportTools, name: ToolName, orderId: OrderId) =>
  tools.calls.some((call) => call.name === name && call.input.order_id === orderId);

export async function ask(
  state: SupportDeps,
  caller: SupportCaller,
  question: string,
  orderId?: OrderId,
): Promise<SupportAskResponse> {
  const intent = intentOf(question);
  const order = await resolveOrder(state, caller, orderId);
  return order
    ? answerAbout(state, caller, question, intent, order)
    : {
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

async function answerAbout(
  state: SupportDeps,
  caller: SupportCaller,
  question: string,
  intent: SupportIntent,
  order: Order,
): Promise<SupportAskResponse> {
  // The structured fields always come from these deterministic reads, never from model text.
  const facts = makeTools(state, caller);
  const [report, delay] = await Promise.all([facts.getOrderStatus(order.id), facts.getDelayAnalysis(order.id)]);
  if ('error' in report || 'error' in delay) throw new ApiErrorResponse('ORDER_NOT_FOUND', 'Order not found', []);

  // The model's part is to choose the lookups. Its own words are never used: the answer is composed below from the
  // same facts as the structured fields, whichever path decided what to include.
  const tools = makeTools(state, caller);
  const consulted = intent !== 'out_of_scope' && (await state.llm.consult({ question, orderId: order.id, tools }));
  const explained = ran(tools, 'get_delay_analysis', order.id);
  // a lateness question is only answered through the delay lookup, never from a status alone
  const routed = consulted && ran(tools, 'get_order_status', order.id) && (explained || intent !== 'why_late');
  const asked: SupportIntent = !routed ? intent : explained ? 'why_late' : 'where_is_my_order';
  return {
    order_id: order.id,
    status: report.status,
    eta_seconds: report.eta_seconds,
    intent: asked,
    delay,
    answer: composeAnswer(report, delay, asked),
    source: routed ? 'llm' : 'rules',
    tool_calls: [...(routed ? tools : facts).calls],
  };
}
