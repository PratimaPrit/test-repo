'use strict';

const STATUSES = ['PLACED', 'ACCEPTED', 'READY', 'PICKED_UP', 'DELIVERED'];
const TERMINAL = new Set(['DELIVERED', 'CANCELLED']);
const LOG_CAP = 200;
const MAP_W = 400;
const MAP_H = 300;
const MAP_PAD = 40;
// labels are drawn to the right of their dot, so the right edge needs room for the longest one
const MAP_LABEL_ROOM = 70;
const METRES_PER_DEG_LAT = 111320;

const el = {
  run: document.getElementById('run-demo'),
  form: document.getElementById('track-form'),
  trackOrder: document.getElementById('track-order'),
  trackToken: document.getElementById('track-token'),
  message: document.getElementById('message'),
  orderId: document.getElementById('order-id'),
  timeline: document.getElementById('timeline'),
  eta: document.getElementById('eta'),
  etaAt: document.getElementById('eta-at'),
  log: document.getElementById('log'),
  leg: document.getElementById('map-leg'),
  dots: {
    pickup: document.getElementById('dot-pickup'),
    dropoff: document.getElementById('dot-dropoff'),
    rider: document.getElementById('dot-rider'),
  },
};

const view = {
  status: null,
  points: { pickup: null, dropoff: null, rider: null },
  etaSeconds: null,
  etaSetAt: 0,
};

let session = null;

class ApiError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

async function readError(res) {
  let code = `HTTP_${res.status}`;
  let message = res.statusText;
  try {
    const body = await res.json();
    if (body && body.error) {
      code = body.error.code;
      message = body.error.message;
    }
  } catch {
    // non-JSON error body: keep the HTTP status and its text
  }
  return new ApiError(res.status, code, message);
}

async function api(method, path, { token, body, headers, signal }) {
  const h = { ...headers };
  if (token) h.authorization = `Bearer ${token}`;
  if (body !== undefined) h['content-type'] = 'application/json';
  const res = await fetch(path, {
    method,
    headers: h,
    body: body === undefined ? undefined : JSON.stringify(body),
    signal,
  });
  if (!res.ok) throw await readError(res);
  const text = await res.text();
  return text ? JSON.parse(text) : null;
}

function sleep(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason);
    } else {
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', onAbort);
        resolve();
      }, ms);
      const onAbort = () => {
        clearTimeout(timer);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
  });
}

// randomUUID is missing on plain-http origins other than localhost
function uuidFromRandomBytes() {
  const b = crypto.getRandomValues(new Uint8Array(16));
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const hex = Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function uuid() {
  return crypto.randomUUID ? crypto.randomUUID() : uuidFromRandomBytes();
}

function parseOrNull(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function makeSseParser(onEvent, onRetry) {
  // tracking frames are unnamed (their type is inside data), so the `event:` field is not read
  let buffer = '';
  let data = [];
  let lastId = '';

  function line(text) {
    if (text === '') {
      if (data.length > 0) onEvent({ id: lastId, data: data.join('\n') });
      data = [];
    } else if (!text.startsWith(':')) {
      const colon = text.indexOf(':');
      const field = colon === -1 ? text : text.slice(0, colon);
      const rest = colon === -1 ? '' : text.slice(colon + 1);
      const value = rest.startsWith(' ') ? rest.slice(1) : rest;
      if (field === 'data') data.push(value);
      else if (field === 'id') lastId = value;
      else if (field === 'retry' && /^\d+$/.test(value)) onRetry(Number(value));
    }
  }

  return function feed(chunk) {
    buffer += chunk;
    let start = 0;
    for (let nl = buffer.indexOf('\n'); nl !== -1; nl = buffer.indexOf('\n', start)) {
      const end = nl > start && buffer[nl - 1] === '\r' ? nl - 1 : nl;
      line(buffer.slice(start, end));
      start = nl + 1;
    }
    buffer = buffer.slice(start);
  };
}

function setMessage(text, isError) {
  el.message.textContent = text;
  el.message.hidden = !text;
  el.message.classList.toggle('error', isError);
}

function describeError(err) {
  return err instanceof ApiError ? `${err.code}: ${err.message}` : String(err && err.message ? err.message : err);
}

function addLog(kind, text, isError) {
  const row = document.createElement('li');
  if (isError) row.className = 'error';
  for (const [cls, value] of [
    ['time', new Date().toLocaleTimeString()],
    ['kind', kind],
    ['text', text],
  ]) {
    const span = document.createElement('span');
    span.className = cls;
    span.textContent = value;
    row.appendChild(span);
  }
  el.log.prepend(row);
  while (el.log.childElementCount > LOG_CAP) el.log.lastElementChild.remove();
}

function renderTimeline() {
  el.timeline.replaceChildren();
  const cancelled = view.status === 'CANCELLED';
  const reached = STATUSES.indexOf(view.status);
  for (let i = 0; i < STATUSES.length; i++) {
    const li = document.createElement('li');
    li.textContent = STATUSES[i];
    if (i < reached) li.className = 'done';
    else if (i === reached) li.className = view.status === 'DELIVERED' ? 'done' : 'current';
    el.timeline.appendChild(li);
  }
  if (cancelled) {
    const li = document.createElement('li');
    li.textContent = 'CANCELLED';
    li.className = 'cancelled current';
    el.timeline.appendChild(li);
  }
}

function setStatus(status) {
  if (status && status !== view.status) {
    view.status = status;
    renderTimeline();
  }
}

function formatEta(seconds) {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function renderEta() {
  if (view.etaSeconds === null || view.etaSeconds === undefined) {
    el.eta.textContent = '--:--';
  } else {
    const elapsed = TERMINAL.has(view.status) ? 0 : (Date.now() - view.etaSetAt) / 1000;
    el.eta.textContent = formatEta(view.etaSeconds - elapsed);
  }
}

function setEta(seconds, etaAt) {
  view.etaSeconds = typeof seconds === 'number' ? seconds : null;
  view.etaSetAt = Date.now();
  el.etaAt.textContent = view.etaSeconds !== null && etaAt ? `arrives ${new Date(etaAt).toLocaleTimeString()}` : '';
  renderEta();
}

function validPoint(p) {
  return p && Number.isFinite(p.lat) && Number.isFinite(p.lng) ? { lat: p.lat, lng: p.lng } : null;
}

function axis(values) {
  let min = Math.min(...values);
  let span = Math.max(...values) - min;
  if (span < 1e-9) {
    // all points coincide on this axis: centre them in a ~200 m window
    span = 0.002;
    min -= span / 2;
  }
  return { min, span };
}

function renderMap() {
  const present = Object.values(view.points).filter(Boolean);
  if (present.length === 0) {
    el.leg.setAttribute('visibility', 'hidden');
    for (const dot of Object.values(el.dots)) dot.setAttribute('visibility', 'hidden');
  } else {
    drawMap(present);
  }
}

function drawMap(present) {
  const lat = axis(present.map((p) => p.lat));
  const lng = axis(present.map((p) => p.lng));
  const project = (p) => ({
    x: MAP_PAD + ((p.lng - lng.min) / lng.span) * (MAP_W - MAP_PAD - MAP_LABEL_ROOM),
    y: MAP_PAD + (1 - (p.lat - lat.min) / lat.span) * (MAP_H - 2 * MAP_PAD),
  });
  const xy = {};
  for (const [name, dot] of Object.entries(el.dots)) {
    const p = view.points[name];
    if (p) {
      xy[name] = project(p);
      dot.setAttribute('transform', `translate(${xy[name].x.toFixed(1)} ${xy[name].y.toFixed(1)})`);
      dot.setAttribute('visibility', 'visible');
    } else {
      dot.setAttribute('visibility', 'hidden');
    }
  }
  if (xy.pickup && xy.dropoff) {
    el.leg.setAttribute('x1', xy.pickup.x.toFixed(1));
    el.leg.setAttribute('y1', xy.pickup.y.toFixed(1));
    el.leg.setAttribute('x2', xy.dropoff.x.toFixed(1));
    el.leg.setAttribute('y2', xy.dropoff.y.toFixed(1));
    el.leg.setAttribute('visibility', 'visible');
  } else {
    el.leg.setAttribute('visibility', 'hidden');
  }
}

function setPoint(name, point) {
  const p = validPoint(point);
  if (p) {
    view.points[name] = p;
    renderMap();
  }
}

function applyOrder(order) {
  el.orderId.textContent = order.id;
  setStatus(order.status);
  view.points.pickup = validPoint(order.pickup) ?? view.points.pickup;
  view.points.dropoff = validPoint(order.dropoff) ?? view.points.dropoff;
  renderMap();
  if (view.etaSeconds === null) setEta(order.eta_seconds, order.eta_at);
}

function applyTrackEvent(eventName, data) {
  setStatus(data.status);
  setPoint('rider', data.rider_location);
  setEta(data.eta_seconds, data.eta_at);
  const parts = [`status=${data.status}`];
  if (typeof data.eta_seconds === 'number') parts.push(`eta=${data.eta_seconds}s`);
  if (data.rider_id) parts.push(`rider=…${String(data.rider_id).slice(-6)}`);
  if (data.rider_location) parts.push(`at ${data.rider_location.lat.toFixed(5)},${data.rider_location.lng.toFixed(5)}`);
  addLog(eventName, parts.join(' '), false);
}

function startSession() {
  if (session) {
    session.abort.abort(new DOMException('superseded', 'AbortError'));
    clearInterval(session.etaTimer);
  }
  view.status = null;
  view.points = { pickup: null, dropoff: null, rider: null };
  view.etaSeconds = null;
  el.orderId.textContent = 'none';
  el.etaAt.textContent = '';
  el.log.replaceChildren();
  setMessage('', false);
  renderTimeline();
  renderEta();
  renderMap();
  session = { abort: new AbortController(), etaTimer: setInterval(renderEta, 1000) };
  return session.abort.signal;
}

function isAbort(err, signal) {
  return signal.aborted || (err && err.name === 'AbortError');
}

async function readStream(orderId, token, signal, onRetry) {
  const res = await fetch(`/api/orders/${encodeURIComponent(orderId)}/track`, {
    headers: { authorization: `Bearer ${token}`, accept: 'text/event-stream' },
    signal,
  });
  if (!res.ok) throw await readError(res);
  const feed = makeSseParser((frame) => {
    const data = parseOrNull(frame.data);
    if (data) applyTrackEvent(data.type, data);
  }, onRetry);
  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
    feed(decoder.decode(chunk.value, { stream: true }));
  }
}

async function track(orderId, token, signal) {
  let retryMs = 3000;
  let open = true;
  while (open && !signal.aborted) {
    try {
      await readStream(orderId, token, signal, (ms) => {
        retryMs = ms;
      });
      open = !TERMINAL.has(view.status);
      addLog('stream', open ? `ended, reconnecting in ${retryMs} ms` : 'closed by server', false);
    } catch (err) {
      const aborted = isAbort(err, signal);
      // a 4xx will not fix itself (auth, not found, stream cap)
      const fatal = err instanceof ApiError && err.status < 500;
      open = !aborted && !fatal;
      if (!aborted) addLog('stream', describeError(err), true);
      if (!aborted && fatal) setMessage(`Tracking failed. ${describeError(err)}`, true);
    }
    if (open) {
      await sleep(retryMs, signal).catch(() => {
        open = false;
      });
    }
  }
}

function riderStart(pickup, dropoff) {
  const mPerDegLng = METRES_PER_DEG_LAT * Math.cos((pickup.lat * Math.PI) / 180);
  let north = (pickup.lat - dropoff.lat) * METRES_PER_DEG_LAT;
  let east = (pickup.lng - dropoff.lng) * mPerDegLng;
  const len = Math.hypot(north, east);
  if (len < 1) {
    north = 1;
    east = 0;
  } else {
    north /= len;
    east /= len;
  }
  // 800 m beyond the pickup, on the far side from the dropoff
  return {
    lat: pickup.lat + (north * 800) / METRES_PER_DEG_LAT,
    lng: pickup.lng + (east * 800) / mPerDegLng,
  };
}

async function runDemo() {
  const signal = startSession();
  const step = (text) => {
    setMessage(text, false);
    addLog('demo', text, false);
  };
  try {
    step('Creating actors');
    let actors;
    try {
      actors = await api('POST', '/api/eval/actors', {
        body: { riders: 1, restaurants: 1, customers: 1, near: { lat: 12.9716, lng: 77.5946 }, rider_capacity: 2 },
        signal,
      });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        throw new Error('The eval hook is disabled. Start the server with EVAL_HOOKS_ENABLED=true to run the demo.');
      }
      throw err;
    }
    const rider = actors.riders[0];
    const restaurant = actors.restaurants[0];
    const customer = actors.customers[0];

    step('Placing order');
    let order = await api('POST', '/api/orders', {
      token: customer.token,
      headers: { 'idempotency-key': uuid() },
      body: {
        restaurant_id: restaurant.id,
        items: [
          { name: 'Margherita pizza', quantity: 1, price: 249 },
          { name: 'Tomato soup', quantity: 2, price: 99 },
        ],
      },
      signal,
    });
    applyOrder(order);
    const orderPath = `/api/orders/${encodeURIComponent(order.id)}`;
    const riderPath = `/api/riders/${encodeURIComponent(rider.id)}`;
    const pickup = order.pickup;
    const dropoff = order.dropoff;

    track(order.id, customer.token, signal);

    step('Paying through the mock provider');
    try {
      await api('POST', `/api/payments/mock/${encodeURIComponent(order.id)}/pay`, { token: customer.token, signal });
    } catch (err) {
      if (err instanceof ApiError && err.status === 404) {
        throw new Error(
          'The mock payment provider is disabled. Start the server with MOCK_PAYMENTS_ENABLED=true to run the demo.',
        );
      }
      throw err;
    }

    step('Waiting for the order to be accepted');
    order = await api('GET', orderPath, { token: customer.token, signal });
    applyOrder(order);
    for (let i = 0; order.status !== 'ACCEPTED'; i++) {
      if (i >= 40) throw new Error(`Order did not reach ACCEPTED (status ${order.status}).`);
      await sleep(500, signal);
      order = await api('GET', orderPath, { token: customer.token, signal });
      applyOrder(order);
    }

    step('Restaurant marks the order READY');
    applyOrder(
      await api('POST', `${orderPath}/status`, { token: restaurant.token, body: { status: 'READY' }, signal }),
    );

    let pos = riderStart(pickup, dropoff);
    const ping = async () => {
      await api('POST', `${riderPath}/location`, { token: rider.token, body: pos, signal });
      setPoint('rider', pos);
    };

    step('Rider is online and waiting for an offer');
    let offer = null;
    for (let i = 0; !offer; i++) {
      await ping();
      const res = await api('GET', `${riderPath}/offers`, { token: rider.token, signal });
      offer = res.offers.find((o) => o.order_id === order.id) ?? null;
      if (!offer && i >= 45)
        throw new Error('No offer reached the rider. Is the dispatch worker running (ROLE=all or worker)?');
      if (!offer) await sleep(1000, signal);
    }

    step('Rider accepts the offer');
    await api('POST', `${riderPath}/offers/${encodeURIComponent(offer.offer_id)}/accept`, {
      token: rider.token,
      signal,
    });

    const moveTo = async (target) => {
      const from = pos;
      for (let i = 1; i <= 10; i++) {
        await sleep(1000, signal);
        pos = {
          lat: from.lat + ((target.lat - from.lat) * i) / 10,
          lng: from.lng + ((target.lng - from.lng) * i) / 10,
        };
        await ping();
      }
    };

    step('Rider heads to the pickup');
    await moveTo(pickup);
    applyOrder(await api('POST', `${orderPath}/status`, { token: rider.token, body: { status: 'PICKED_UP' }, signal }));

    step('Rider heads to the dropoff');
    await moveTo(dropoff);
    applyOrder(await api('POST', `${orderPath}/status`, { token: rider.token, body: { status: 'DELIVERED' }, signal }));

    step('Delivered');
  } catch (err) {
    if (!isAbort(err, signal)) {
      setMessage(describeError(err), true);
      addLog('error', describeError(err), true);
    }
  }
}

async function trackOnly(orderId, token) {
  const signal = startSession();
  try {
    setMessage('Loading order', false);
    const order = await api('GET', `/api/orders/${encodeURIComponent(orderId)}`, { token, signal });
    applyOrder(order);
    setMessage(`Tracking order ${order.id}`, false);
    await track(order.id, token, signal);
  } catch (err) {
    if (!isAbort(err, signal)) {
      setMessage(describeError(err), true);
      addLog('error', describeError(err), true);
    }
  }
}

el.run.addEventListener('click', () => {
  runDemo();
});

el.form.addEventListener('submit', (event) => {
  event.preventDefault();
  const orderId = el.trackOrder.value.trim();
  const token = el.trackToken.value.trim().replace(/^Bearer\s+/i, '');
  if (orderId && token) trackOnly(orderId, token);
});

renderTimeline();
