/**
 * 订单/计费接口 mock 服务器（只用于本机联调与自检，不参与 APK 构建）
 *
 * 按 docs/接口契约-订单与计费-2026-12-09.md 实现屏幕侧 4 个接口：
 *   GET  /api/trip/current?vehicleId=...   当前行程
 *   GET  /api/trip/{tripId}/bill           实时账单
 *   POST /api/trip/{tripId}/end            结束行程（幂等，重复调用返回同一份结算单）
 *   POST /api/trip/verify                  扫码核验订单
 *   GET  /api/health                       探活
 *
 * 另加两个仅 mock 有的开发接口，用来模拟「小程序下单 / 小程序结束」：
 *   POST /api/dev/start  { vehicleId?, routeName?, backdateS?, prepaid?, fareRule?, passenger? }
 *   POST /api/dev/close  { tripId? }       把当前行程置为 closed（closedBy: "miniapp"）
 *
 * 用法：
 *   node tools/mock-api.mjs                      # http://127.0.0.1:8099 ，默认令牌 dev-token
 *   node tools/mock-api.mjs --port 8100 --token abc --auto   # --auto 启动即有一段 running 行程
 */

import http from 'node:http';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};
const PORT = Number(arg('port', 8099));
const TOKEN = arg('token', 'dev-token');
const AUTO = argv.includes('--auto');
const VEHICLE = arg('vehicle', 'OMO_0008');

const RULE = { version: 'v1', timePerMin: 0.5, baseFare: 10, baseKm: 1.5, perKm: 5 };
const round1 = (n) => Math.round(n * 10) / 10;

/** @type {null | {tripId:string, orderNo:string, vehicleId:string, status:string, routeName:string,
 *   passenger:{phoneMasked:string, seats:number}, prepaid:number, fareRule:object, startedAt:number,
 *   closedAt:number|null, closedBy:string|null, endResult:object|null}} */
let trip = null;
let seq = 0;

function nowIso(ms = Date.now()) {
  const d = new Date(ms);
  const off = -d.getTimezoneOffset();
  const sign = off >= 0 ? '+' : '-';
  const pad = (n) => String(Math.floor(Math.abs(n))).padStart(2, '0');
  return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
    'T' + pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()) +
    sign + pad(off / 60) + ':' + pad(off % 60);
}

function createTrip(opts = {}) {
  seq += 1;
  const t = new Date();
  const stamp = String(t.getFullYear()) + String(t.getMonth() + 1).padStart(2, '0') + String(t.getDate()).padStart(2, '0') +
    String(t.getHours()).padStart(2, '0') + String(t.getMinutes()).padStart(2, '0') + String(t.getSeconds()).padStart(2, '0');
  const backdateS = Number(opts.backdateS || 0);
  trip = {
    tripId: 'T' + stamp + (seq > 1 ? String(seq) : ''),
    orderNo: 'OMO' + stamp + (seq > 1 ? String(seq) : ''),
    vehicleId: opts.vehicleId || VEHICLE,
    status: 'running',
    routeName: opts.routeName || '图书馆广场 · 环线',
    passenger: Object.assign({ phoneMasked: '138****1234', seats: 2 }, opts.passenger || {}),
    prepaid: Number(opts.prepaid || 200),
    fareRule: Object.assign({}, RULE, opts.fareRule || {}),
    startedAt: Date.now() - Math.max(0, backdateS) * 1000,
    closedAt: null,
    closedBy: null,
    endResult: null
  };
  return trip;
}

function computeBill(t, atMs = Date.now()) {
  const durationS = Math.max(0, Math.floor((atMs - t.startedAt) / 1000));
  // 模拟里程：每秒 2.5 米（约 9 km/h），上限 5 km，保证测试与截图数字稳定可复现
  const distanceM = Math.min(5000, Math.round(durationS * 2.5));
  const rule = t.fareRule;
  const mins = Math.floor(durationS / 60);
  const timeFee = round1(mins * rule.timePerMin);
  const km = distanceM / 1000;
  const extra = km > rule.baseKm ? Math.ceil(km - rule.baseKm) : 0;
  const distanceFee = round1(rule.baseFare + extra * rule.perKm);
  const total = round1(timeFee + distanceFee);
  return { tripId: t.tripId, distanceM, durationS, timeFee, distanceFee, total, updatedAt: nowIso(atMs) };
}

function tripView(t) {
  return {
    tripId: t.tripId,
    orderNo: t.orderNo,
    vehicleId: t.vehicleId,
    status: t.status,
    routeName: t.routeName,
    passenger: t.passenger,
    prepaid: t.prepaid,
    fareRule: t.fareRule,
    startedAt: nowIso(t.startedAt)
  };
}

function settle(t, closedBy) {
  if (t.endResult) return t.endResult;      // 幂等：同一 tripId 永远返回同一份结算单
  const at = t.closedAt || Date.now();
  const b = computeBill(t, at);
  const refund = round1(Math.max(0, t.prepaid - b.total));
  t.status = 'closed';
  t.closedAt = at;
  t.closedBy = closedBy;
  t.endResult = {
    tripId: t.tripId,
    status: 'closed',
    distanceM: b.distanceM,
    durationS: b.durationS,
    timeFee: b.timeFee,
    distanceFee: b.distanceFee,
    total: b.total,
    prepaid: t.prepaid,
    refund,
    closedAt: nowIso(at),
    closedBy
  };
  return t.endResult;
}

function send(res, status, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Headers': 'Authorization, Content-Type',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
  });
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let raw = '';
    req.on('data', (c) => { raw += c; if (raw.length > 65536) req.destroy(); });
    req.on('end', () => {
      if (!raw) return resolve({});
      try { resolve(JSON.parse(raw)); } catch { resolve({}); }
    });
    req.on('error', () => resolve({}));
  });
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS'
    });
    res.end();
    return;
  }

  const u = new URL(req.url, 'http://127.0.0.1');
  const p = u.pathname;

  if (p === '/api/health') {
    send(res, 200, { ok: true, time: nowIso(), trip: trip ? trip.status : 'none' });
    return;
  }

  // 鉴权：除 /api/health 外都要 Bearer 令牌
  const auth = req.headers['authorization'] || '';
  if (TOKEN && auth !== 'Bearer ' + TOKEN) {
    send(res, 401, { code: 'UNAUTHORIZED', message: 'missing or invalid device token' });
    return;
  }

  // ---- 开发辅助（仅 mock）----
  if (p === '/api/dev/start' && req.method === 'POST') {
    const body = await readBody(req);
    const t = createTrip(body);
    send(res, 200, tripView(t));
    return;
  }
  if (p === '/api/dev/close' && req.method === 'POST') {
    if (!trip) { send(res, 404, { code: 'NO_TRIP', message: 'no trip' }); return; }
    const s = settle(trip, 'miniapp');
    send(res, 200, s);
    return;
  }

  // ---- 契约接口 ----
  if (p === '/api/trip/current' && req.method === 'GET') {
    if (!trip || trip.vehicleId !== (u.searchParams.get('vehicleId') || VEHICLE)) {
      send(res, 200, { tripId: null, status: 'none' });
      return;
    }
    send(res, 200, tripView(trip));
    return;
  }

  let m = p.match(/^\/api\/trip\/([^/]+)\/bill$/);
  if (m && req.method === 'GET') {
    if (!trip || trip.tripId !== decodeURIComponent(m[1])) {
      send(res, 404, { code: 'TRIP_NOT_FOUND', message: 'trip not found' });
      return;
    }
    if (trip.status === 'closed' && trip.endResult) {
      const s = trip.endResult;
      send(res, 200, {
        tripId: s.tripId, distanceM: s.distanceM, durationS: s.durationS,
        timeFee: s.timeFee, distanceFee: s.distanceFee, total: s.total, updatedAt: s.closedAt
      });
      return;
    }
    send(res, 200, computeBill(trip));
    return;
  }

  m = p.match(/^\/api\/trip\/([^/]+)\/end$/);
  if (m && req.method === 'POST') {
    const body = await readBody(req);
    if (!trip || trip.tripId !== decodeURIComponent(m[1])) {
      send(res, 404, { code: 'TRIP_NOT_FOUND', message: 'trip not found' });
      return;
    }
    if (body.vehicleId && body.vehicleId !== trip.vehicleId) {
      send(res, 400, { code: 'VEHICLE_MISMATCH', message: 'vehicleId does not match trip' });
      return;
    }
    send(res, 200, settle(trip, 'screen'));
    return;
  }

  if (p === '/api/trip/verify' && req.method === 'POST') {
    const body = await readBody(req);
    const code = String(body.code || '').trim();
    if (!trip || !code || (code !== trip.orderNo && code !== trip.tripId)) {
      send(res, 404, { code: 'ORDER_NOT_FOUND', message: 'order not found' });
      return;
    }
    send(res, 200, tripView(trip));
    return;
  }

  send(res, 404, { code: 'NOT_FOUND', message: 'no such endpoint' });
});

server.listen(PORT, '127.0.0.1', () => {
  if (AUTO) createTrip({ backdateS: 120 });
  console.log(`[mock-api] http://127.0.0.1:${PORT}  token=${TOKEN || '(none)'}  auto=${AUTO}`);
});
