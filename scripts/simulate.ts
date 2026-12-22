import { createHmac, randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';

interface Point {
  lat: number;
  lng: number;
}

interface ActorsResponse {
  riders: { id: string; token: string; capacity: number }[];
  restaurants: { id: string; token: string }[];
  customers: { id: string; token: string }[];
}

interface OrderBody {
  id: string;
  total: number;
  pickup: Point;
  dropoff: Point;
}

interface OfferBody {
  offer_id: string;
  order_id: string;
  pickup?: Point;
  dropoff?: Point;
}

interface AcceptBody {
  order_id: string;
  order?: Partial<OrderBody>;
}

interface Res {
  status: number;
  ok: boolean;
  body: unknown;
}

interface CallOpts {
  token?: string;
  body?: unknown;
  raw?: string;
  headers?: Record<string, string>;
  retry429?: boolean;
  tolerate?: readonly number[];
}

interface OrderRec {
  createdAt: number;
  paidAt?: number;
  readyAt?: number;
  assignedAt?: number;
  deliveredAt?: number;
}

interface Job {
  orderId: string;
  pickup: Point;
  dropoff: Point;
  pickedUp: boolean;
}

interface Rider {
  id: string;
  token: string;
  capacity: number;
  pos: Point;
  jobs: Map<string, Job>;
  decided: Set<string>;
  held: number;
}

const { values: argv } = parseArgs({
  options: {
    base: { type: 'string' },
    orders: { type: 'string' },
    riders: { type: 'string' },
    restaurants: { type: 'string' },
    customers: { type: 'string' },
    duration: { type: 'string' },
    secret: { type: 'string' },
    lat: { type: 'string' },
    lng: { type: 'string' },
    'accept-rate': { type: 'string' },
    'min-delivered': { type: 'string' },
  },
});

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

// Every flag is required: a run uses exactly what it was given.
function flag(name: keyof typeof argv): string {
  const value = argv[name];
  if (value === undefined) fail(`--${name} is required`);
  return value;
}

function num(name: keyof typeof argv, min: number, max: number, integer: boolean): number {
  const n = Number(flag(name));
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    fail(`--${name} must be ${integer ? 'an integer' : 'a number'} in ${min}..${max}, got "${argv[name]}"`);
  }
  return n;
}

const secret = flag('secret');
const base = flag('base').replace(/\/+$/, '');
const nOrders = num('orders', 1, 1_000_000, true);
const nRiders = num('riders', 0, 1000, true);
const nRestaurants = num('restaurants', 1, 1000, true);
const nCustomers = num('customers', 1, 1000, true);
const durationS = num('duration', 0, 86_400, false);
const near: Point = { lat: num('lat', -90, 90, false), lng: num('lng', -180, 180, false) };
const acceptRate = num('accept-rate', 0, 1, false);
const minDelivered = num('min-delivered', 0, 1, false);

const PING_EVERY_TICKS = 5;
const STEP_M = 400;
const ARRIVE_M = 100;
const REQUEST_TIMEOUT_MS = 10_000;
const MAX_429_RETRIES = 5;

const EARTH_M = 6_371_000;
const M_PER_DEG = 111_320;
const rad = (deg: number): number => (deg * Math.PI) / 180;

function haversine(a: Point, b: Point): number {
  const dLat = rad(b.lat - a.lat);
  const dLng = rad(b.lng - a.lng);
  const h = Math.sin(dLat / 2) ** 2 + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_M * Math.asin(Math.min(1, Math.sqrt(h)));
}

function moveToward(from: Point, to: Point, metres: number): Point {
  const f = Math.min(1, metres / haversine(from, to));
  return { lat: from.lat + (to.lat - from.lat) * f, lng: from.lng + (to.lng - from.lng) * f };
}

function randomPointNear(center: Point, maxM: number): Point {
  const r = maxM * Math.sqrt(Math.random());
  const theta = Math.random() * 2 * Math.PI;
  return {
    lat: center.lat + (r * Math.cos(theta)) / M_PER_DEG,
    lng: center.lng + (r * Math.sin(theta)) / (M_PER_DEG * Math.cos(rad(center.lat))),
  };
}

const randInt = (min: number, max: number): number => min + Math.floor(Math.random() * (max - min + 1));
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(Math.random() * xs.length)] as T;

let stopped = false;
const shutdown = new AbortController();
const sleepers = new Map<NodeJS.Timeout, () => void>();

function sleep(ms: number): Promise<void> {
  return stopped
    ? Promise.resolve()
    : new Promise((resolve) => {
        const timer = setTimeout(() => {
          sleepers.delete(timer);
          resolve();
        }, ms);
        sleepers.set(timer, resolve);
      });
}

const httpErrors = new Map<string, number>();
const countError = (key: string): void => void httpErrors.set(key, (httpErrors.get(key) ?? 0) + 1);

function parseJson(text: string): unknown {
  try {
    return text ? JSON.parse(text) : null;
  } catch {
    return null;
  }
}

async function attempt(
  init: RequestInit,
  path: string,
  tolerate: readonly number[] | undefined,
): Promise<Res & { retryAfterS: number }> {
  try {
    const res = await fetch(base + path, {
      ...init,
      signal: AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), shutdown.signal]),
    });
    const body = parseJson(await res.text());
    const after = Number(res.headers.get('retry-after'));
    if (!res.ok && !(tolerate !== undefined && tolerate.includes(res.status))) countError(String(res.status));
    return {
      status: res.status,
      ok: res.ok,
      body,
      retryAfterS: Number.isFinite(after) && after > 0 ? Math.min(after, 60) : 1,
    };
  } catch {
    if (!stopped) countError('network');
    return { status: 0, ok: false, body: null, retryAfterS: 0 };
  }
}

async function call(method: 'GET' | 'POST', path: string, opts: CallOpts): Promise<Res> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const body = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
  if (body !== undefined) headers['content-type'] = 'application/json';
  const init = { method, headers, body };
  const tolerate = opts.tolerate;

  let res = await attempt(init, path, tolerate);
  for (
    let retries = 0;
    res.status === 429 && opts.retry429 === true && retries < MAX_429_RETRIES && !stopped;
    retries++
  ) {
    await sleep(res.retryAfterS * 1000);
    if (!stopped) res = await attempt(init, path, tolerate);
  }
  return res;
}

const orders = new Map<string, OrderRec>();
const acceptedBy = new Map<string, Set<string>>();
const overCapacityRiders = new Set<string>();
let paid = 0;
let ready = 0;
let delivered = 0;
let creationDone = false;
let finish: () => void = () => {};
const finished = new Promise<void>((resolve) => {
  finish = resolve;
});

function checkDone(): void {
  if (creationDone && delivered >= orders.size) finish();
}

function signWebhook(rawBody: string): string {
  const t = Math.floor(Date.now() / 1000);
  return `t=${t},v1=${createHmac('sha256', secret as string)
    .update(`${t}.${rawBody}`)
    .digest('hex')}`;
}

async function orderFlow(actors: ActorsResponse): Promise<void> {
  const customer = pick(actors.customers);
  const restaurant = pick(actors.restaurants);
  const created = await call('POST', '/api/orders', {
    token: customer.token,
    headers: { 'idempotency-key': randomUUID() },
    body: { restaurant_id: restaurant.id, items: [{ name: 'Item', quantity: randInt(1, 3), price: randInt(50, 300) }] },
    retry429: true,
  });
  if (created.ok) await payAndPrepare(restaurant, created.body as OrderBody);
}

async function payAndPrepare(restaurant: ActorsResponse['restaurants'][number], order: OrderBody): Promise<void> {
  const rec: OrderRec = { createdAt: Date.now() };
  orders.set(order.id, rec);

  const raw = JSON.stringify({
    id: `evt_${randomUUID()}`,
    type: 'payment.succeeded',
    data: { order_id: order.id, amount: order.total },
  });
  // Signed per attempt would need a fresh timestamp; a 429 retry stays well inside the tolerance window.
  const payment = await call('POST', '/api/payments/webhook', {
    raw,
    headers: { 'x-signature': signWebhook(raw) },
    retry429: true,
  });
  if (payment.ok) {
    rec.paidAt = Date.now();
    paid++;
    await sleep(1000 + Math.random() * 4000);
    const res = stopped
      ? undefined
      : await call('POST', `/api/orders/${order.id}/status`, {
          token: restaurant.token,
          body: { status: 'READY' },
          retry429: true,
        });
    if (res?.ok) {
      rec.readyAt ??= Date.now();
      ready++;
    }
  }
}

async function ping(rider: Rider): Promise<void> {
  await call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: rider.pos });
}

async function pollOffers(rider: Rider): Promise<void> {
  const res = await call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
  const offers = res.ok ? ((res.body as { offers?: OfferBody[] } | null)?.offers ?? []) : [];
  for (const offer of offers) {
    if (!stopped && !rider.decided.has(offer.offer_id)) {
      rider.decided.add(offer.offer_id);
      if (Math.random() < acceptRate) await acceptOffer(rider, offer);
    }
  }
}

async function acceptOffer(rider: Rider, offer: OfferBody): Promise<void> {
  const accept = await call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
    token: rider.token,
    tolerate: [409],
  });
  if (accept.status === 200) {
    const now = Date.now();
    const body = accept.body as AcceptBody | null;
    const orderId = body?.order_id ?? offer.order_id;

    acceptedBy.set(orderId, (acceptedBy.get(orderId) ?? new Set()).add(rider.id));
    if (++rider.held > rider.capacity) overCapacityRiders.add(rider.id);

    const rec = orders.get(orderId);
    if (rec && rec.assignedAt === undefined) {
      rec.assignedAt = now;
      // The accept can land before the READY response is processed locally; fall back to now.
      rec.readyAt ??= now;
    }

    const pickup = offer.pickup ?? body?.order?.pickup;
    const dropoff = offer.dropoff ?? body?.order?.dropoff;
    if (pickup && dropoff) rider.jobs.set(orderId, { orderId, pickup, dropoff, pickedUp: false });
  }
}

function nearestStop(rider: Rider, pickedUp: boolean): Point | undefined {
  return [...rider.jobs.values()]
    .filter((job) => job.pickedUp === pickedUp)
    .map((job) => (pickedUp ? job.dropoff : job.pickup))
    .reduce<Point | undefined>(
      (best, stop) => (best === undefined || haversine(rider.pos, stop) < haversine(rider.pos, best) ? stop : best),
      undefined,
    );
}

async function postRiderStatus(rider: Rider, job: Job, status: 'PICKED_UP' | 'DELIVERED'): Promise<void> {
  const res = await call('POST', `/api/orders/${job.orderId}/status`, {
    token: rider.token,
    body: { status },
    retry429: true,
  });
  if (res.ok && status === 'PICKED_UP') {
    job.pickedUp = true;
  } else if (res.ok) {
    rider.jobs.delete(job.orderId);
    rider.held--;
    const rec = orders.get(job.orderId);
    if (rec && rec.deliveredAt === undefined) {
      rec.deliveredAt = Date.now();
      delivered++;
      checkDone();
    }
  } else if (res.status >= 400 && res.status < 500 && res.status !== 429) {
    // A 4xx other than 429 is final (order cancelled or reassigned); anything else is retried on the next ping.
    rider.jobs.delete(job.orderId);
    rider.held--;
  }
}

async function moveAndServe(rider: Rider): Promise<void> {
  const target = nearestStop(rider, false) ?? nearestStop(rider, true);
  rider.pos = target ? moveToward(rider.pos, target, STEP_M) : randomPointNear(rider.pos, STEP_M);
  await ping(rider);
  for (const job of [...rider.jobs.values()]) {
    if (!stopped && !job.pickedUp && haversine(rider.pos, job.pickup) <= ARRIVE_M)
      await postRiderStatus(rider, job, 'PICKED_UP');
  }
  for (const job of [...rider.jobs.values()]) {
    if (!stopped && job.pickedUp && haversine(rider.pos, job.dropoff) <= ARRIVE_M)
      await postRiderStatus(rider, job, 'DELIVERED');
  }
}

async function riderLoop(rider: Rider): Promise<void> {
  await sleep(Math.random() * 1000);
  if (!stopped) await ping(rider);
  const start = Date.now();
  const phase = randInt(0, PING_EVERY_TICKS - 1);
  for (let tick = 1; !stopped; tick++) {
    await sleep(Math.max(0, start + tick * 1000 - Date.now()));
    if (!stopped) await pollOffers(rider);
    if ((tick + phase) % PING_EVERY_TICKS === 0 && !stopped) await moveAndServe(rider);
  }
}

function percentile(sorted: readonly number[], p: number): number | null {
  return sorted.length === 0 ? null : (sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] as number);
}

async function main(): Promise<number> {
  const t0 = Date.now();
  const evalToken = process.env.EVAL_HOOK_TOKEN;
  const res = await call('POST', '/api/eval/actors', {
    body: { riders: nRiders, restaurants: nRestaurants, customers: nCustomers, near, rider_capacity: 2 },
    headers: evalToken ? { 'x-eval-token': evalToken } : {},
    retry429: true,
  });
  if (!res.ok) {
    const hint =
      res.status === 404
        ? ' (is EVAL_HOOKS_ENABLED=true on the server?)'
        : res.status === 0
          ? ' (server unreachable)'
          : '';
    fail(`POST ${base}/api/eval/actors failed with status ${res.status}${hint}`);
  }
  const actors = res.body as ActorsResponse;
  const riders: Rider[] = actors.riders.map((r) => ({
    id: r.id,
    token: r.token,
    capacity: r.capacity,
    pos: randomPointNear(near, 2000),
    jobs: new Map(),
    decided: new Set(),
    held: 0,
  }));
  console.log(
    `actors: ${riders.length} riders, ${actors.restaurants.length} restaurants, ${actors.customers.length} customers at ${base}`,
  );

  const started = Date.now();
  const assignedCount = (): number => {
    let n = 0;
    for (const rec of orders.values()) if (rec.assignedAt !== undefined) n++;
    return n;
  };
  const progress = setInterval(() => {
    const errors = [...httpErrors.values()].reduce((a, b) => a + b, 0);
    console.log(
      `[${Math.round((Date.now() - started) / 1000)}s] created=${orders.size} paid=${paid} ready=${ready} ` +
        `assigned=${assignedCount()} delivered=${delivered} http_errors=${errors}`,
    );
  }, 10_000);

  const riderLoops = riders.map((r) => riderLoop(r).catch((err: unknown) => console.error('rider loop failed', err)));

  const intervalMs = (durationS * 1000) / nOrders;
  const flows: Promise<void>[] = [];
  const creator = (async () => {
    for (let i = 0; i < nOrders && !stopped; i++) {
      await sleep(Math.max(0, started + i * intervalMs - Date.now()));
      if (!stopped) flows.push(orderFlow(actors).catch((err: unknown) => console.error('order flow failed', err)));
    }
    await Promise.all(flows);
    creationDone = true;
    checkDone();
  })();

  let timedOut = false;
  const deadline = setTimeout(
    () => {
      timedOut = true;
      finish();
    },
    (durationS + 90) * 1000,
  );
  await finished;

  stopped = true;
  clearTimeout(deadline);
  clearInterval(progress);
  shutdown.abort();
  for (const [timer, resolve] of sleepers) {
    clearTimeout(timer);
    resolve();
  }
  sleepers.clear();
  await Promise.all([creator, ...riderLoops]);

  const endedAt = Date.now();
  const assigned = assignedCount();
  const doubleAssigned = [...acceptedBy.values()].filter((by) => by.size > 1).length;
  // Every order that became ready is counted. One that never got a rider counts with the time it has waited so far,
  // so a dispatcher that assigns only the easy orders cannot report a good percentile.
  const readyOrders = [...orders.values()].filter((rec) => rec.readyAt !== undefined);
  const neverAssigned = readyOrders.filter((rec) => rec.assignedAt === undefined).length;
  const sorted = readyOrders
    .map((rec) => Math.max(0, (rec.assignedAt ?? endedAt) - (rec.readyAt as number)))
    .sort((a, b) => a - b);
  const ms = (v: number | null): string => (v === null ? 'n/a' : `${Math.round(v)} ms`);
  const errorLines = [...httpErrors.entries()].sort(([a], [b]) => a.localeCompare(b));

  console.log('\n=== Tomato Live simulation report ===');
  console.log(
    `actors            riders=${riders.length} restaurants=${actors.restaurants.length} customers=${actors.customers.length}`,
  );
  console.log(`orders requested  ${nOrders}`);
  console.log(`orders created    ${orders.size}`);
  console.log(`orders paid       ${paid}`);
  console.log(`orders ready      ${ready}`);
  console.log(`orders assigned   ${assigned}`);
  console.log(`orders delivered  ${delivered}`);
  console.log(
    `time-to-assign    p50=${ms(percentile(sorted, 0.5))} p95=${ms(percentile(sorted, 0.95))} max=${ms(sorted.at(-1) ?? null)} ` +
      `over ${sorted.length} ready orders` +
      (neverAssigned > 0 ? ` (${neverAssigned} never assigned, counted at their wait so far)` : ''),
  );
  console.log(
    `http errors       ${errorLines.length === 0 ? 'none' : errorLines.map(([k, v]) => `${k}=${v}`).join(' ')}`,
  );
  console.log(`wall time         ${((Date.now() - t0) / 1000).toFixed(1)} s`);

  // The run passes only if the whole pipeline worked: every order was created, paid, made ready and given a rider,
  // nothing was assigned twice, and enough orders were delivered. Orders still on the road at the cutoff are allowed
  // up to the --min-delivered share, because the last ones are created too late to finish their trip.
  const needed = Math.ceil(minDelivered * nOrders);
  const gates: (readonly [string, boolean])[] = [
    [`created ${orders.size}/${nOrders}`, orders.size === nOrders],
    [`paid ${paid}/${nOrders}`, paid === nOrders],
    [`marked ready ${ready}/${nOrders}`, ready === nOrders],
    [`assigned to a rider ${assigned}/${nOrders}`, assigned === nOrders],
    [`delivered ${delivered}/${nOrders} (at least ${needed} needed)`, delivered >= needed],
    [`orders accepted by more than one rider: ${doubleAssigned}`, doubleAssigned === 0],
    [`riders over capacity: ${overCapacityRiders.size}`, overCapacityRiders.size === 0],
  ];
  for (const [label, ok] of gates) console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}`);
  if (timedOut)
    console.log(`cutoff of ${durationS + 90} s reached with ${assigned - delivered} orders still with a rider`);
  const passed = gates.every(([, ok]) => ok);
  console.log(passed ? 'OK' : 'FAILED');
  return passed ? 0 : 1;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err);
    process.exit(1);
  },
);
