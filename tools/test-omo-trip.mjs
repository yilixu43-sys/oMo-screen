/**
 * omo-trip.js 与 mock-api.mjs 的离线自检（Node 22，无第三方依赖）
 *
 * 覆盖契约里的关键行为：
 *   - 当前行程：none → running
 *   - 实时账单：时长/里程/时间费/里程费/合计 与 fareRule 一致
 *   - 结束行程：返回结算单（prepaid/refund/closedBy），重复调用结果完全一致（幂等）
 *   - 轮询视角：结束后 current 为 closed；小程序结束（dev/close）后 bill 仍可读
 *   - 错误分支：错令牌 401、未知 tripId 404、核验失败 ORDER_NOT_FOUND
 *
 * 用法：node tools/test-omo-trip.mjs
 */

import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const OmoTrip = require(path.join(ROOT, 'assets/js/omo-trip.js'));

const PORT = 8199;
const BASE = `http://127.0.0.1:${PORT}`;
const TOKEN = 'test-token';

let pass = 0, fail = 0;
function ok(cond, name, extra) {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra !== undefined ? '  → ' + JSON.stringify(extra) : '')); }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHealth(tries = 40) {
  for (let i = 0; i < tries; i++) {
    try {
      const r = await fetch(BASE + '/api/health');
      if (r.ok) return true;
    } catch { /* retry */ }
    await sleep(100);
  }
  return false;
}

async function devPost(p, body) {
  const r = await fetch(BASE + p, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Authorization': 'Bearer ' + TOKEN },
    body: JSON.stringify(body || {})
  });
  return { status: r.status, data: await r.json() };
}

const child = spawn(process.execPath, [path.join(ROOT, 'tools/mock-api.mjs'), '--port', String(PORT), '--token', TOKEN], {
  stdio: ['ignore', 'pipe', 'pipe']
});
child.stderr.on('data', (d) => process.stderr.write('[mock-api] ' + d));

try {
  const up = await waitHealth();
  if (!up) throw new Error('mock-api 未启动');
  console.log('[1] 接口客户端基本行为');
  const client = OmoTrip.create({ base: BASE, token: TOKEN, vehicleId: 'OMO_0008' });
  ok(client.configured === true, 'base 去掉末尾 /api 后 configured=true', client.base);

  let r = await client.current();
  ok(r.ok && r.data.status === 'none' && r.data.tripId === null, '无行程时 current 返回 none');

  r = await client.bill('T-none');
  ok(!r.ok && r.status === 404 && r.error === 'TRIP_NOT_FOUND', '未知 tripId 的 bill 返回 404 TRIP_NOT_FOUND', r);

  const bad = OmoTrip.create({ base: BASE, token: 'wrong', vehicleId: 'OMO_0008' });
  r = await bad.current();
  ok(!r.ok && r.status === 401 && r.error === 'UNAUTHORIZED', '错令牌返回 401 UNAUTHORIZED', r);

  r = await client.verify('NOT-A-CODE');
  ok(!r.ok && r.status === 404 && r.error === 'ORDER_NOT_FOUND', '核验失败返回 ORDER_NOT_FOUND', r);

  console.log('[2] 下单 → 运行中 → 账单');
  const started = await devPost('/api/dev/start', { backdateS: 186 });
  ok(started.status === 200 && started.data.status === 'running', 'dev/start 创建 running 行程', started);
  const tripId = started.data.tripId;

  r = await client.current();
  ok(r.ok && r.data.tripId === tripId && r.data.status === 'running', 'current 返回 running 行程');
  ok(r.data.prepaid === 200 && r.data.fareRule && r.data.fareRule.timePerMin === 0.5, 'trip 带 prepaid=200 与 fareRule');

  r = await client.bill(tripId);
  const b = r.data;
  ok(r.ok && b.durationS >= 186 && b.distanceM > 0, 'bill 返回时长与里程', b);
  ok(b.timeFee === Math.floor(b.durationS / 60) * 0.5, '时间费 = 整分钟 × 0.5', { timeFee: b.timeFee, durationS: b.durationS });
  const extra = b.distanceM / 1000 > 1.5 ? Math.ceil(b.distanceM / 1000 - 1.5) : 0;
  ok(b.distanceFee === 10 + extra * 5, '里程费 = 起步 10 + 超出公里 × 5', b.distanceFee);
  ok(b.total === Math.round((b.timeFee + b.distanceFee) * 10) / 10, '合计 = 时间费 + 里程费', b.total);

  r = await client.verify(started.data.orderNo);
  ok(r.ok && r.data.tripId === tripId, 'verify 用订单号核验成功');

  console.log('[3] 结束行程（幂等）');
  const e1 = await client.end(tripId);
  ok(e1.ok && e1.data.status === 'closed', 'end 返回 closed 结算单');
  ok(e1.data.closedBy === 'screen', 'closedBy=screen', e1.data.closedBy);
  ok(e1.data.refund === Math.round(Math.max(0, e1.data.prepaid - e1.data.total) * 10) / 10, 'refund = prepaid - total', e1.data);

  const e2 = await client.end(tripId);
  ok(e2.ok && JSON.stringify(e2.data) === JSON.stringify(e1.data), '重复 end 返回同一份结算单（幂等）', { e1: e1.data, e2: e2.data });

  r = await client.current();
  ok(r.ok && r.data.status === 'closed' && r.data.tripId === tripId, '结束后 current 为 closed');

  r = await client.bill(tripId);
  ok(r.ok && r.data.total === e1.data.total && r.data.distanceM === e1.data.distanceM, '结束后 bill 与结算单一致', r.data);

  console.log('[4] 小程序结束（屏幕轮询感知）');
  const s2 = await devPost('/api/dev/start', { backdateS: 65 });
  const t2 = s2.data.tripId;
  const closed = await devPost('/api/dev/close', {});
  ok(closed.status === 200 && closed.data.closedBy === 'miniapp', 'dev/close 由小程序结束');
  r = await client.current();
  ok(r.ok && r.data.tripId === t2 && r.data.status === 'closed', '屏幕 current 轮询看到 closed');
  r = await client.bill(t2);
  ok(r.ok && r.data.total === closed.data.total, 'closed 后 bill 返回同一份金额', { bill: r.data.total, closed: closed.data.total });
} catch (e) {
  fail++;
  console.error('  FAIL  测试异常: ' + (e && e.stack || e));
} finally {
  child.kill();
}

console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
process.exit(fail ? 1 : 0);
