/* Byatjo backend test client (browser). Served by tools/test-client/server.js. */
(() => {
  'use strict';

  const $ = (sel, root = document) => root.querySelector(sel);
  const cfg = window.TEST_CLIENT_CONFIG || { apiUrl: 'http://localhost:3001' };
  const apiInput = $('#apiUrl');
  apiInput.value = localStorage.getItem('tc.api') || cfg.apiUrl;
  apiInput.addEventListener('change', () => localStorage.setItem('tc.api', apiInput.value.trim()));
  const api = () => apiInput.value.trim().replace(/\/$/, '');

  // ------------------------------------------------------------------ shared state
  // Captured automatically from acks, events and HTTP responses.
  const shared = { tripId: '', riderId: '', fare: 20, offerVersion: undefined, offerId: '' };

  const capture = (obj) => {
    if (!obj || typeof obj !== 'object') return;
    const trip = obj.trip && typeof obj.trip === 'object' ? obj.trip : null;
    const tripId = obj.tripId || (trip && (trip._id || trip.tripId));
    if (tripId && typeof tripId === 'string') shared.tripId = tripId;
    const riderId = obj.riderId || (trip && trip.riderId);
    if (riderId) shared.riderId = riderId;
    const fare = obj.agreedFare ?? obj.initialFare ?? obj.fare ?? (trip && trip.fare);
    if (typeof fare === 'number' && fare > 0) shared.fare = fare;
    const ver = obj.offerVersion ?? (trip && trip.riderOffer && trip.riderOffer.version);
    if (typeof ver === 'number') shared.offerVersion = ver;
    const offerId = obj.offerId || (obj.offer && obj.offer._id);
    if (offerId) shared.offerId = String(offerId);
    sessions.forEach((s) => (s.el.tripId.value = shared.tripId));
  };

  // ------------------------------------------------------------------ placeholders
  // Whole-string placeholders keep their type ({{now}} → number, missing → key removed).
  const resolve = (value, s) => {
    const vars = {
      me: s ? s.me : '',
      token: s ? s.token : '',
      tripId: (s && s.el.tripId.value.trim()) || shared.tripId,
      riderId: shared.riderId || (riderSession() && riderSession().me) || '',
      fare: shared.fare,
      offerVersion: shared.offerVersion,
      offerId: shared.offerId,
      now: Date.now(),
      key: (crypto.randomUUID && crypto.randomUUID()) || String(Math.random()).slice(2),
    };
    const walk = (v) => {
      if (typeof v === 'string') {
        const whole = /^\{\{(\w+)\}\}$/.exec(v);
        if (whole) return vars[whole[1]];
        return v.replace(/\{\{(\w+)\}\}/g, (_, k) => (vars[k] === undefined ? '' : String(vars[k])));
      }
      if (Array.isArray(v)) return v.map(walk);
      if (v && typeof v === 'object') {
        const out = {};
        for (const [k, x] of Object.entries(v)) {
          const r = walk(x);
          if (r !== undefined) out[k] = r;
        }
        return out;
      }
      return v;
    };
    return walk(value);
  };

  // ------------------------------------------------------------------ socket event templates
  const P = { lat: 32.88, lng: 13.19 };
  const EVENTS = [
    { event: 'user:identify', label: 'user:identify (role)', body: (r) => ({ role: r }) },
    { event: 'user:identify', label: 'user:identify (token, v2)', body: (r) => ({ token: '{{token}}', role: r }) },
    { event: 'rider:ping', body: () => ({}) },
    { event: 'driver:online', body: () => ({ driverId: '{{me}}', ...P }) },
    { event: 'driver:location', body: () => ({ driverId: '{{me}}', lat: 32.8801, lng: 13.19, ts: '{{now}}' }) },
    { event: 'driver:offline', body: () => ({ driverId: '{{me}}', ...P }) },
    {
      event: 'rider:request_trip',
      body: () => ({ riderId: '{{me}}', pickup: { ...P, address: 'Pickup' }, dropoff: { lat: 32.9, lng: 13.2, address: 'Dropoff' }, initialFare: 20, loadDescription: 'test load' }),
    },
    { event: 'trip:accept', body: () => ({ tripId: '{{tripId}}', driverId: '{{me}}', riderId: '{{riderId}}', amount: '{{fare}}', offerVersion: '{{offerVersion}}', idempotencyKey: '{{key}}' }) },
    { event: 'trip:decline', body: () => ({ tripId: '{{tripId}}' }) },
    { event: 'trip:join', body: (r) => ({ tripId: '{{tripId}}', userId: '{{me}}', role: r }) },
    { event: 'trip:leave', body: () => ({ tripId: '{{tripId}}', userId: '{{me}}' }) },
    { event: 'trip:update', body: () => ({ tripId: '{{tripId}}', status: 'driver_on_the_way' }) },
    { event: 'trip:start', body: () => ({ tripId: '{{tripId}}', driverId: '{{me}}', riderId: '{{riderId}}', ...P }) },
    { event: 'trip:location', body: () => ({ tripId: '{{tripId}}', driverId: '{{me}}', lat: 32.881, lng: 13.19, ts: '{{now}}' }) },
    { event: 'trip:completed', body: () => ({ tripId: '{{tripId}}' }) },
    { event: 'trip:cancel', body: () => ({ tripId: '{{tripId}}', riderId: '{{me}}' }) },
    { event: 'trip:negotiate', body: (r) => ({ tripId: '{{tripId}}', from: r, amount: 25, userId: '{{me}}' }) },
    { event: 'offer:send', body: (r) => (r === 'driver' ? { tripId: '{{tripId}}', riderId: '{{riderId}}', driverId: '{{me}}', amount: 25, role: 'driver' } : { tripId: '{{tripId}}', riderId: '{{me}}', driverId: 'CAPTAIN_ID', amount: 22, role: 'rider' }) },
    { event: 'offer:cancel', body: () => ({ offerId: '{{offerId}}', userId: '{{me}}' }) },
    { event: 'offer:accept', body: () => ({ offerId: '{{offerId}}', userId: '{{me}}' }) },
    { event: 'listen:test', label: 'listen:test (dev only)', body: () => ({ hello: 'world' }) },
  ];

  // ------------------------------------------------------------------ sessions
  const sessions = [];
  const riderSession = () => sessions.find((s) => s.role === 'rider' && s.me);

  const decodeJwt = (t) => {
    try {
      return JSON.parse(atob(t.split('.')[1].replace(/-/g, '+').replace(/_/g, '/')));
    } catch {
      return null;
    }
  };
  const findToken = (o) => {
    if (!o || typeof o !== 'object') return null;
    if (typeof o.accessToken === 'string') return o.accessToken;
    if (typeof o.token === 'string') return o.token;
    for (const v of Object.values(o)) {
      const t = findToken(v);
      if (t) return t;
    }
    return null;
  };
  const time = () => new Date().toTimeString().slice(0, 8);
  const fmt = (v) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));

  const createSession = (title, role) => {
    const node = $('#sessionTpl').content.firstElementChild.cloneNode(true);
    $('#sessions').appendChild(node);
    const el = {};
    for (const k of ['email', 'password', 'login', 'token', 'me', 'connect', 'disconnect', 'handshake', 'event', 'emit', 'tripId', 'payload', 'clear', 'hideLoc', 'log', 'badge'])
      el[k] = $(`.${k}`, node);
    $('.title', node).textContent = title;
    const key = `tc.${title}`;
    const s = { title, role, el, socket: null, token: '', me: '' };
    sessions.push(s);

    const log = (cls, text) => {
      const line = document.createElement('div');
      line.className = cls;
      line.textContent = `${time()} ${text}`;
      el.log.appendChild(line);
      while (el.log.childNodes.length > 500) el.log.removeChild(el.log.firstChild);
      el.log.scrollTop = el.log.scrollHeight;
    };
    s.log = log;
    const badge = (text, cls = '') => {
      el.badge.textContent = text;
      el.badge.className = `badge ${cls}`;
    };

    const setToken = (t) => {
      s.token = (t || '').trim().replace(/^Bearer\s+/i, '');
      el.token.value = s.token;
      localStorage.setItem(`${key}.token`, s.token);
      const p = s.token ? decodeJwt(s.token) : null;
      s.me = (p && p.id) || '';
      el.me.textContent = p
        ? `id ${p.id} · role ${p.role || '?'} · expires ${p.exp ? new Date(p.exp * 1000).toLocaleString() : 'never'}`
        : s.token
          ? 'token is not a JWT'
          : 'no identity';
      refreshHttpAs();
    };
    el.email.value = localStorage.getItem(`${key}.email`) || '';
    setToken(localStorage.getItem(`${key}.token`) || '');
    el.token.addEventListener('change', () => setToken(el.token.value));

    el.login.onclick = async () => {
      localStorage.setItem(`${key}.email`, el.email.value.trim());
      try {
        const res = await fetch(`${api()}/auth/login`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          credentials: 'include',
          body: JSON.stringify({ email: el.email.value.trim(), password: el.password.value }),
        });
        const body = await res.json().catch(() => ({}));
        const t = findToken(body);
        if (!res.ok || !t) return log('bad', `login failed (${res.status}): ${fmt(body)}`);
        setToken(t);
        log('sys', `logged in as ${s.me}`);
      } catch (e) {
        log('bad', `login error: ${e.message}`);
      }
    };

    // event select
    EVENTS.forEach((e, i) => el.event.add(new Option(e.label || e.event, String(i))));
    const fillPayload = () => {
      const e = EVENTS[Number(el.event.value)];
      el.payload.value = JSON.stringify(e.body(role), null, 2);
    };
    el.event.onchange = fillPayload;
    el.event.value = String(EVENTS.findIndex((e) => e.event === (role === 'driver' ? 'driver:online' : 'rider:request_trip')));
    fillPayload();

    el.connect.onclick = () => {
      if (!window.io) return log('bad', 'Socket.IO client not loaded (click "Load Socket.IO client")');
      if (s.socket) s.socket.disconnect();
      const opts = { path: '/socket.io/', transports: ['websocket'], forceNew: true };
      if (el.handshake.checked && s.token) opts.auth = (cb) => cb({ token: s.token });
      const sock = window.io(api(), opts);
      s.socket = sock;
      badge('connecting…');
      sock.on('connect', () => {
        badge(`connected ${sock.id}`, 'on');
        log('sys', `connected (${el.handshake.checked && s.token ? 'token in handshake' : 'no handshake token: send user:identify'})`);
      });
      sock.on('disconnect', (reason) => {
        badge(`disconnected (${reason})`, reason === 'io client disconnect' ? '' : 'err');
        log('sys', `disconnected: ${reason}`);
      });
      sock.on('connect_error', (err) => {
        badge('connect error', 'err');
        log('bad', `connect_error: ${err.message} ${err.data ? fmt(err.data) : ''}`);
      });
      sock.onAny((event, ...args) => {
        const payload = args.length === 1 ? args[0] : args;
        capture(payload);
        if (el.hideLoc.checked && /location:update$/.test(event)) return;
        log(event === 'auth:error' ? 'bad' : 'in', `◀ ${event} ${fmt(payload)}`);
      });
    };
    el.disconnect.onclick = () => s.socket && s.socket.disconnect();

    el.emit.onclick = () => {
      const e = EVENTS[Number(el.event.value)];
      if (!s.socket || !s.socket.connected) return log('bad', 'not connected');
      let body;
      try {
        body = resolve(JSON.parse(el.payload.value || '{}'), s);
      } catch (err) {
        return log('bad', `invalid JSON: ${err.message}`);
      }
      log('out', `▶ ${e.event} ${fmt(body)}`);
      const t0 = performance.now();
      const timer = setTimeout(() => log('bad', `✖ ${e.event}: no ack after 10 s`), 10_000);
      s.socket.emit(e.event, body, (ack) => {
        clearTimeout(timer);
        capture(ack);
        log(ack && ack.success === false ? 'bad' : 'ack', `✔ ack ${e.event} (${Math.round(performance.now() - t0)} ms) ${fmt(ack)}`);
      });
    };
    el.clear.onclick = () => (el.log.textContent = '');
    return s;
  };

  createSession('Rider', 'rider');
  createSession('Captain 1', 'driver');
  createSession('Captain 2', 'driver');

  // ------------------------------------------------------------------ Socket.IO client loader
  $('#loadIo').onclick = () => {
    const tag = document.createElement('script');
    tag.src = `${api()}/socket.io/socket.io.js`;
    tag.onload = () => ($('#ioStatus').textContent = `loaded from ${api()}`);
    tag.onerror = () => ($('#ioStatus').textContent = `failed: is the backend running at ${api()}?`);
    document.head.appendChild(tag);
  };
  $('#loadIo').click();

  // ------------------------------------------------------------------ HTTP actions
  const ROUTES = [
    ['POST', '/auth/login', { email: '', password: '' }],
    ['GET', '/auth/me'],
    ['POST', '/api/drivers/online', { driverId: '{{me}}', ...P }],
    ['POST', '/api/drivers/location', { driverId: '{{me}}', tripId: '{{tripId}}', lat: 32.8802, lng: 13.19 }],
    ['POST', '/api/drivers/nearby', { ...P }],
    ['POST', '/api/riders/request-trip', { riderId: '{{me}}', pickup: { ...P }, dropoff: { lat: 32.9, lng: 13.2 }, initialFare: 20 }],
    ['POST', '/api/trips/accept', { tripId: '{{tripId}}', driverId: '{{me}}', riderId: '{{riderId}}', amount: '{{fare}}', offerVersion: '{{offerVersion}}', idempotencyKey: '{{key}}' }],
    ['POST', '/api/trips/update', { tripId: '{{tripId}}', status: 'driver_arrived' }],
    ['POST', '/api/trips/complete', { tripId: '{{tripId}}' }],
    ['POST', '/api/trips/negotiate', { tripId: '{{tripId}}', from: 'driver', amount: 25, userId: '{{me}}' }],
    ['GET', '/api/trips/all'],
    ['GET', '/api/trips/rider/{{me}}?page=1&limit=10'],
    ['GET', '/api/trips/driver/{{me}}?page=1&limit=10'],
    ['GET', '/api/alltrips?page=1&limit=10'],
    ['GET', '/api/alltripstoday'],
    ['GET', '/api/trips/scheduled?page=1&limit=20'],
    ['DELETE', '/api/trips/delete/{{tripId}}'],
    ['GET', '/api/online'],
    ['GET', '/api/onlineoffline'],
    ['GET', '/api/drivers'],
    ['GET', '/api/allusers'],
  ];
  const routeSel = $('#httpRoute');
  ROUTES.forEach(([m, p], i) => routeSel.add(new Option(`${m} ${p}`, String(i))));
  const fillRoute = () => {
    const [m, p, body] = ROUTES[Number(routeSel.value)];
    $('#httpMethod').value = m;
    $('#httpPath').value = p;
    $('#httpBody').value = body ? JSON.stringify(body, null, 2) : '';
  };
  routeSel.onchange = fillRoute;
  fillRoute();

  function refreshHttpAs() {
    const sel = $('#httpAs');
    if (!sel) return;
    const cur = sel.value;
    sel.innerHTML = '';
    sel.add(new Option('anonymous (no token)', ''));
    sessions.forEach((s) => sel.add(new Option(`${s.title}${s.me ? ` (${s.me})` : ''}`, s.title)));
    sel.value = cur && [...sel.options].some((o) => o.value === cur) ? cur : sessions[0] ? sessions[0].title : '';
  }
  refreshHttpAs();

  $('#httpSend').onclick = async () => {
    const s = sessions.find((x) => x.title === $('#httpAs').value) || null;
    const method = $('#httpMethod').value.trim().toUpperCase();
    const path = resolve($('#httpPath').value.trim(), s);
    const out = $('#httpOut');
    let body;
    if ($('#httpBody').value.trim() && method !== 'GET') {
      try {
        body = JSON.stringify(resolve(JSON.parse($('#httpBody').value), s));
      } catch (e) {
        out.textContent = `invalid JSON: ${e.message}`;
        return;
      }
    }
    const headers = { 'Content-Type': 'application/json' };
    if (s && s.token) headers.Authorization = `Bearer ${s.token}`;
    const t0 = performance.now();
    try {
      const res = await fetch(`${api()}${path}`, { method, headers, body, credentials: 'include' });
      const text = await res.text();
      let parsed = text;
      try {
        parsed = JSON.parse(text);
        capture(parsed);
        if (path === '/auth/login' && s && findToken(parsed)) {
          s.el.token.value = findToken(parsed);
          s.el.token.dispatchEvent(new Event('change'));
        }
      } catch {
        /* not JSON */
      }
      out.textContent = `${method} ${path} → ${res.status} (${Math.round(performance.now() - t0)} ms)\n${body ? `request: ${body}\n` : ''}\n${fmt(parsed)}`;
    } catch (e) {
      out.textContent = `${method} ${path} failed: ${e.message} (backend down, or CORS)`;
    }
  };
})();
