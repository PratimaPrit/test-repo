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
    base: { type: 'string', default: 'http://localhost:8080' },
    orders: { type: 'string', default: '200' },
    riders: { type: 'string', default: '100' },
    restaurants: { type: 'string', default: '10' },
    customers: { type: 'string', default: '50' },
    duration: { type: 'string', default: '120' },
    secret: { type: 'string' },
    lat: { type: 'string', default: '12.9716' },
    lng: { type: 'string', default: '77.5946' },
    'accept-rate': { type: 'string', default: '0.9' },
  },
});

function fail(message: string): never {
  console.error(message);
  process.exit(2);
}

function num(name: keyof typeof argv, min: number, max: number, integer = false): number {
  const n = Number(argv[name]);
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n))) {
    fail(`--${name} must be ${integer ? 'an integer' : 'a number'} in ${min}..${max}, got "${argv[name]}"`);
  }
  return n;
}

const secret = argv.secret ?? process.env.WEBHOOK_SECRET;
if (!secret) fail('webhook secret missing: pass --secret or set WEBHOOK_SECRET');

const base = argv.base.replace(/\/+$/, '');
const nOrders = num('orders', 0, 1_000_000, true);
const nRiders = num('riders', 0, 1000, true);
const nRestaurants = num('restaurants', 1, 1000, true);
const nCustomers = num('customers', 1, 1000, true);
const durationS = num('duration', 0, 86_400);
const near: Point = { lat: num('lat', -90, 90), lng: num('lng', -180, 180) };
const acceptRate = num('accept-rate', 0, 1);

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
  const d = haversine(from, to);
  if (d <= metres) return { lat: to.lat, lng: to.lng };
  const f = metres / d;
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
  if (stopped) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      sleepers.delete(timer);
      resolve();
    }, ms);
    sleepers.set(timer, resolve);
  });
}

const httpErrors = new Map<string, number>();
const countError = (key: string): void => void httpErrors.set(key, (httpErrors.get(key) ?? 0) + 1);

async function call(method: 'GET' | 'POST', path: string, opts: CallOpts = {}): Promise<Res> {
  const headers: Record<string, string> = { ...opts.headers };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  const payload = opts.raw ?? (opts.body === undefined ? undefined : JSON.stringify(opts.body));
  if (payload !== undefined) headers['content-type'] = 'application/json';

  for (let attempt = 0; ; attempt++) {
    let res: Response;
    let body: unknown = null;
    try {
      res = await fetch(base + path, {
        method,
        headers,
        body: payload,
        signal: AbortSignal.any([AbortSignal.timeout(REQUEST_TIMEOUT_MS), shutdown.signal]),
      });
      const text = await res.text();
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }
    } catch {
      if (!stopped) countError('network');
      return { status: 0, ok: false, body: null };
    }
    if (res.status === 429) {
      countError('429');
      if (opts.retry429 && attempt < MAX_429_RETRIES && !stopped) {
        const after = Number(res.headers.get('retry-after'));
        await sleep((Number.isFinite(after) && after > 0 ? Math.min(after, 60) : 1) * 1000);
        if (!stopped) continue;
      }
      return { status: 429, ok: false, body };
    }
    if (!res.ok && !opts.tolerate?.includes(res.status)) countError(String(res.status));
    return { status: res.status, ok: res.ok, body };
  }
}

const orders = new Map<string, OrderRec>();
const acceptedBy = new Map<string, Set<string>>();
const overCapacityRiders = new Set<string>();
const assignMs: number[] = [];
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
  return `t=${t},v1=${createHmac('sha256', secret as string).update(`${t}.${rawBody}`).digest('hex')}`;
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
  if (!created.ok) return;
  const order = created.body as OrderBody;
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
  if (!payment.ok) return;
  rec.paidAt = Date.now();
  paid++;

  await sleep(1000 + Math.random() * 4000);
  if (stopped) return;
  const res = await call('POST', `/api/orders/${order.id}/status`, {
    token: restaurant.token,
    body: { status: 'READY' },
    retry429: true,
  });
  if (!res.ok) return;
  rec.readyAt ??= Date.now();
  ready++;
}

async function ping(rider: Rider): Promise<void> {
  await call('POST', `/api/riders/${rider.id}/location`, { token: rider.token, body: rider.pos });
}

async function pollOffers(rider: Rider): Promise<void> {
  const res = await call('GET', `/api/riders/${rider.id}/offers`, { token: rider.token });
  if (!res.ok) return;
  const offers = (res.body as { offers?: OfferBody[] } | null)?.offers ?? [];
  for (const offer of offers) {
    if (stopped) return;
    if (rider.decided.has(offer.offer_id)) continue;
    rider.decided.add(offer.offer_id);
    if (Math.random() >= acceptRate) continue;

    const accept = await call('POST', `/api/riders/${rider.id}/offers/${offer.offer_id}/accept`, {
      token: rider.token,
      tolerate: [409],
    });
    if (accept.status !== 200) continue;
    const now = Date.now();
    const body = accept.body as AcceptBody | null;
    const orderId = body?.order_id ?? offer.order_id;

    let by = acceptedBy.get(orderId);
    if (!by) acceptedBy.set(orderId, (by = new Set()));
    by.add(rider.id);
    if (++rider.held > rider.capacity) overCapacityRiders.add(rider.id);

    const rec = orders.get(orderId);
    if (rec && rec.assignedAt === undefined) {
      rec.assignedAt = now;
      // The accept can land before the READY response is processed locally; fall back to now.
      rec.readyAt ??= now;
      assignMs.push(Math.max(0, now - rec.readyAt));
    }

    const pickup = offer.pickup ?? body?.order?.pickup;
    const dropoff = offer.dropoff ?? body?.order?.dropoff;
    if (pickup && dropoff) rider.jobs.set(orderId, { orderId, pickup, dropoff, pickedUp: false });
  }
}

function nearestStop(rider: Rider, pickedUp: boolean): Point | undefined {
  let best: Point | undefined;
  let bestD = Infinity;
  for (const job of rider.jobs.values()) {
    if (job.pickedUp !== pickedUp) continue;
    const stop = pickedUp ? job.dropoff : job.pickup;
    const d = haversine(rider.pos, stop);
    if (d < bestD) {
      bestD = d;
      best = stop;
    }
  }
  return best;
}

async function postRiderStatus(rider: Rider, job: Job, status: 'PICKED_UP' | 'DELIVERED'): Promise<void> {
  const res = await call('POST', `/api/orders/${job.orderId}/status`, {
    token: rider.token,
    body: { status },
    retry429: true,
  });
  if (res.ok) {
    if (status === 'PICKED_UP') {
      job.pickedUp = true;
      return;
    }
    rider.jobs.delete(job.orderId);
    rider.held--;
    const rec = orders.get(job.orderId);
    if (rec && rec.deliveredAt === undefined) {
      rec.deliveredAt = Date.now();
      delivered++;
      checkDone();
    }
    return;
  }
  // A 4xx other than 429 is final (order cancelled or reassigned); anything else is retried on the next ping.
  if (res.status >= 400 && res.status < 500 && res.status !== 429) {
    rider.jobs.delete(job.orderId);
    rider.held--;
  }
}

async function moveAndServe(rider: Rider): Promise<void> {
  const target = nearestStop(rider, false) ?? nearestStop(rider, true);
  rider.pos = target ? moveToward(rider.pos, target, STEP_M) : randomPointNear(rider.pos, STEP_M);
  await ping(rider);
  for (const job of [...rider.jobs.values()]) {
    if (stopped) return;
    if (!job.pickedUp && haversine(rider.pos, job.pickup) <= ARRIVE_M) await postRiderStatus(rider, job, 'PICKED_UP');
  }
  for (const job of [...rider.jobs.values()]) {
    if (stopped) return;
    if (job.pickedUp && haversine(rider.pos, job.dropoff) <= ARRIVE_M) await postRiderStatus(rider, job, 'DELIVERED');
  }
}

async function riderLoop(rider: Rider): Promise<void> {
  await sleep(Math.random() * 1000);
  if (stopped) return;
  await ping(rider);
  const start = Date.now();
  const phase = randInt(0, PING_EVERY_TICKS - 1);
  for (let tick = 1; !stopped; tick++) {
    await sleep(Math.max(0, start + tick * 1000 - Date.now()));
    if (stopped) return;
    await pollOffers(rider);
    if ((tick + phase) % PING_EVERY_TICKS === 0 && !stopped) await moveAndServe(rider);
  }
}

function percentile(sorted: readonly number[], p: number): number | null {
  if (sorted.length === 0) return null;
  return sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] as number;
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
      res.status === 404 ? ' (is EVAL_HOOKS_ENABLED=true on the server?)' : res.status === 0 ? ' (server unreachable)' : '';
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

  const intervalMs = nOrders > 0 ? (durationS * 1000) / nOrders : 0;
  const flows: Promise<void>[] = [];
  const creator = (async () => {
    for (let i = 0; i < nOrders && !stopped; i++) {
      await sleep(Math.max(0, started + i * intervalMs - Date.now()));
      if (stopped) break;
      flows.push(orderFlow(actors).catch((err: unknown) => console.error('order flow failed', err)));
    }
    await Promise.all(flows);
    creationDone = true;
    checkDone();
  })();

  let timedOut = false;
  const deadline = setTimeout(() => {
    timedOut = true;
    finish();
  }, (durationS + 90) * 1000);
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

  let doubleAssigned = 0;
  for (const by of acceptedBy.values()) if (by.size > 1) doubleAssigned++;
  const sorted = assignMs.slice().sort((a, b) => a - b);
  const ms = (v: number | null): string => (v === null ? 'n/a' : `${Math.round(v)} ms`);
  const errorLines = [...httpErrors.entries()].sort(([a], [b]) => a.localeCompare(b));
  const allDelivered = delivered === nOrders;

  console.log('\n=== Tomato Live simulation report ===');
  console.log(`actors            riders=${riders.length} restaurants=${actors.restaurants.length} customers=${actors.customers.length}`);
  console.log(`orders requested  ${nOrders}`);
  console.log(`orders created    ${orders.size}`);
  console.log(`orders paid       ${paid}`);
  console.log(`orders ready      ${ready}`);
  console.log(`orders assigned   ${assignedCount()}`);
  console.log(`orders delivered  ${delivered}`);
  console.log(`time-to-assign    p50=${ms(percentile(sorted, 0.5))} p95=${ms(percentile(sorted, 0.95))} max=${ms(sorted.at(-1) ?? null)}`);
  console.log(`http errors       ${errorLines.length === 0 ? 'none' : errorLines.map(([k, v]) => `${k}=${v}`).join(' ')}`);
  console.log(`invariant: orders accepted by more than one rider  ${doubleAssigned}`);
  console.log(`invariant: riders over capacity                    ${overCapacityRiders.size}`);
  console.log(`wall time         ${((Date.now() - t0) / 1000).toFixed(1)} s`);

  // The exit code reports correctness, not speed: an order still on the road at the cutoff is not a failure,
  // an order that could not be created is.
  const invariantBroken = doubleAssigned > 0 || overCapacityRiders.size > 0;
  const creationFailed = orders.size < nOrders;
  if (invariantBroken) console.log('FAIL: invariant violated');
  if (creationFailed) console.log(`FAIL: only ${orders.size}/${nOrders} orders were created (${delivered} delivered)`);
  else if (timedOut && !allDelivered) {
    console.log(`INCOMPLETE: cutoff of ${durationS + 90} s reached with ${delivered}/${nOrders} delivered, ${assignedCount() - delivered} still in transit`);
  }
  if (!invariantBroken && allDelivered) console.log('OK');
  return invariantBroken || creationFailed ? 1 : 0;
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    console.error(err);
    process.exit(1);
  },
);
