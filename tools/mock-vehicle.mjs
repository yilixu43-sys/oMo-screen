/**
 * 模拟车端数据源（仅开发用）— 按 screen-udp-v1 的 UDP v1 协议发报
 *
 * 对应车端接入包 screen-udp-v1(1)/udp_protocol.md（2026-12-14）：
 *   50050  UDP v1 单播：统一信封 {v,vehicle,session,type,seq,sent_ms,sample_ns,map_version,origin_id,valid}
 *          type: origin(2s) / status(2s) / pose(20Hz) / global(分包路径,16点/片,毫米)
 *   9002   MQTT 本地替身：不连 Broker，直接把 ugvRealtimeInfo JSON 发到本地端口
 *
 * 用法：
 *   node tools/mock-vehicle.mjs
 *   node tools/mock-vehicle.mjs --host 192.168.1.100 --lan 50050
 *   node tools/mock-vehicle.mjs --drop 20        # 第 20 秒起断流 3 秒，测 500ms 位姿失效
 *   node tools/mock-vehicle.mjs --fail 30        # 第 30 秒起发清除包，测路线清空
 *   node tools/mock-vehicle.mjs --frag-loss 3    # 每 3 片丢 1 片，测“禁止画残缺路线”
 *   node tools/mock-vehicle.mjs --origin 28.1825,112.9405,45
 */

import dgram from 'node:dgram';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomUUID } from 'node:crypto';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const HERE = path.dirname(fileURLToPath(import.meta.url));
const HOST = arg('host', '127.0.0.1');
const LAN_PORT = Number(arg('lan', 50050));
const MQTT_PORT = Number(arg('mqtt', 9002));
const DROP_AT = Number(arg('drop', 0));
const FAIL_AT = Number(arg('fail', 0));
const FRAG_LOSS = Number(arg('frag-loss', 0));   // 每 N 片丢 1 片；0 = 不丢
const DROP_FOR = 3;

const VEHICLE = 'OMO_0008';
const MAP_VERSION = arg('map-version', 'unknown');
const SESSION = randomUUID();
let seq = 0;

const originArg = arg('origin', '28.1825,112.9405,45').split(',').map(Number);
const ORIGIN = { lat: originArg[0], lon: originArg[1], alt: originArg[2] || 0 };
let originId = 1;

/* ---------- 校园环线（和页面地图同一份数据） ---------- */
function loadRoute() {
  try {
    const code = fs.readFileSync(path.join(HERE, '..', 'assets', 'js', 'park-route-data.js'), 'utf8');
    const sandbox = {};
    new Function('window', code)(sandbox);
    if (Array.isArray(sandbox.PARK_ROUTE) && sandbox.PARK_ROUTE.length > 2) {
      return sandbox.PARK_ROUTE.map((p) => [Number(p[0]), Number(p[1])]);
    }
  } catch (e) {
    console.warn('[mock] 读取 park-route-data.js 失败，退回内置折线：' + e.message);
  }
  const out = [];
  let x = 0, y = 0, heading = 0.6;
  for (let i = 0; i < 160; i++) {
    out.push([Number(x.toFixed(2)), Number(y.toFixed(2))]);
    heading += Math.sin(i / 18) * 0.035;
    x += Math.cos(heading) * 1.0;
    y += Math.sin(heading) * 1.0;
  }
  return out;
}
const route = loadRoute();

const lanSock = dgram.createSocket('udp4');
const mqttSock = dgram.createSocket('udp4');

const sendLan = (obj) => {
  const text = JSON.stringify(obj);
  const buf = Buffer.from(text, 'utf8');
  if (buf.length > 1200) {
    console.warn('[mock] 报文超过 1200 字节被丢弃：' + buf.length + 'B type=' + obj.type);
    return;
  }
  lanSock.send(buf, LAN_PORT, HOST);
};
const sendMqtt = (obj) => {
  mqttSock.send(Buffer.from(JSON.stringify(obj), 'utf8'), MQTT_PORT, HOST);
};

/* ---------- v1 信封 ---------- */
function envelope(type, valid, extra) {
  seq++;
  return Object.assign({
    v: 1,
    vehicle: VEHICLE,
    session: SESSION,
    type,
    seq,
    sent_ms: Date.now(),
    sample_ns: type === 'status' ? null : String(BigInt(Date.now()) * 1000000n),
    origin_id: originId,
    map_version: MAP_VERSION,
    valid,
  }, extra);
}

/* ---------- 路线状态 ---------- */
const routeVersion = 1;
let routeActive = true;      // false = 已发清除包
let clearVersion = 0;

function sendOrigin() {
  sendLan(envelope('origin', true, { lla: [ORIGIN.lat, ORIGIN.lon, ORIGIN.alt] }));
}

function sendStatus(quality) {
  sendLan(envelope('status', true, { pose_fresh: true, quality: quality || 'GNSS' }));
}

/** 完整全局快照：每片 16 点，坐标转整数毫米 */
function sendGlobalSnapshot() {
  const total = Math.ceil(route.length / 16);
  for (let part = 0; part < total; part++) {
    if (FRAG_LOSS > 0 && part > 0 && part % FRAG_LOSS === 0) continue;   // 故意丢片
    const pts = route.slice(part * 16, part * 16 + 16)
      .map((p) => [Math.round(p[0] * 1000), Math.round(p[1] * 1000), 0]);
    sendLan(envelope('global', true, {
      frame: 'map', part, parts: total, path_id: 'global', version: routeVersion, points_mm: pts,
    }));
  }
}

function sendGlobalClear() {
  clearVersion = Math.max(clearVersion + 1, routeVersion + 1);
  sendLan(envelope('global', false, {
    frame: 'map', part: 0, parts: 0, path_id: 'global', version: clearVersion,
  }));
}

/* ---------- 启动 ---------- */
sendOrigin();
sendStatus();
sendGlobalSnapshot();
console.log('[mock] session=' + SESSION + ' vehicle=' + VEHICLE + ' 路线 ' + route.length + ' 点 / ' +
  Math.ceil(route.length / 16) + ' 片');

/* ---------- 20Hz 位姿 ---------- */
let index = 0;
let traveled = 0;
let stopped = false;
let battery = 87;
let autoStatus = 2;
const startedAt = Date.now();

const STATUS_TEXT = {
  1: '路线规划中',
  2: '自动驾驶中',
  3: '中途停车',
  4: '自动避让停车',
  5: '已退出自动驾驶',
  6: '自动驾驶完成',
};

const segLen = (i) => {
  const a = route[i % route.length], b = route[(i + 1) % route.length];
  return Math.hypot(b[0] - a[0], b[1] - a[1]);
};
const at = (d) => {
  let acc = 0, i = 0;
  while (i < route.length) {
    const len = segLen(i);
    if (acc + len >= d || i === route.length - 1) {
      const t = len > 0 ? (d - acc) / len : 0;
      const a = route[i], b = route[(i + 1) % route.length];
      return { x: a[0] + (b[0] - a[0]) * t, y: a[1] + (b[1] - a[1]) * t, yaw: Math.atan2(b[1] - a[1], b[0] - a[0]) };
    }
    acc += len;
    i++;
  }
  return { x: route[0][0], y: route[0][1], yaw: 0 };
};
const ringLen = (() => {
  let s = 0;
  for (let i = 0; i < route.length; i++) s += segLen(i);
  return s;
})();

const poseTimer = setInterval(() => {
  const elapsed = (Date.now() - startedAt) / 1000;
  const dropping = DROP_AT > 0 && elapsed >= DROP_AT && elapsed < DROP_AT + DROP_FOR;
  if (dropping) return;

  if (FAIL_AT > 0 && elapsed >= FAIL_AT && routeActive) {
    routeActive = false;
    console.log('[mock] 路线已清除（清除包 valid=false parts=0）');
    sendGlobalClear();
  }

  const speed = stopped ? 0 : Math.min(1.6, 0.6 + (elapsed % 20) * 0.05);
  if (!stopped) {
    traveled = (traveled + speed * 0.05) % ringLen;
  }
  const cur = at(traveled);
  const yaw = Number(cur.yaw.toFixed(5));

  sendLan(envelope('pose', true, {
    frame: 'map',
    quality: 'GNSS',
    speed_mps: Number(speed.toFixed(2)),
    xyz: [Number(cur.x.toFixed(3)), Number(cur.y.toFixed(3)), 0],
    xyzw: [0, 0, Number(Math.sin(yaw / 2).toFixed(6)), Number(Math.cos(yaw / 2).toFixed(6))],
    yaw_rad: yaw,
    yaw_rate_rps: 0,
  }));
}, 50);

/* ---------- 2 秒一次的车辆状态（MQTT 替身，不变） ---------- */
const R = 6378137;
const toLatLon = (x, y) => ({
  lat: ORIGIN.lat + (y / R) * (180 / Math.PI),
  lon: ORIGIN.lon + (x / (R * Math.cos((ORIGIN.lat * Math.PI) / 180))) * (180 / Math.PI),
});

const mqttTimer = setInterval(() => {
  const elapsed = (Date.now() - startedAt) / 1000;
  if (DROP_AT > 0 && elapsed >= DROP_AT && elapsed < DROP_AT + DROP_FOR) return;

  const cur = at(traveled);
  const ll = toLatLon(cur.x, cur.y);
  battery = Math.max(5, battery - 0.05);
  autoStatus = Math.floor(elapsed / 12) % 2 === 1 ? 4 : 2;

  const message = {
    header: {
      messageType: 'ugvRealtimeInfo',
      timestamp: String(Date.now()),
      messageNo: String(Math.floor(elapsed / 2)),
    },
    payload: {
      ugvID: VEHICLE,
      mode: 2,
      status: autoStatus === 2 ? '路线规划中' : '',
      electiricQuantity: Math.round(battery),
      longitude: Number(ll.lon.toFixed(7)),
      latitude: Number(ll.lat.toFixed(7)),
      altitude: ORIGIN.alt,
      speed: stopped ? 0 : Number((0.6 + (elapsed % 20) * 0.05).toFixed(2)),
      isCharging: 0,
      autoStatus,
      total_metre: Number((1234.5 + traveled).toFixed(1)),
      odom_metre: Number((40 + traveled).toFixed(1)),
    },
  };
  sendMqtt(message);
  console.log('[mock] ' + STATUS_TEXT[autoStatus] + ' 电量 ' + Math.round(battery) + '% 速度 ' + message.payload.speed + ' m/s');
}, 2000);

/* ---------- 周期同步：origin / status / global 快照，每 2 秒 ---------- */
const syncTimer = setInterval(() => {
  const elapsed = (Date.now() - startedAt) / 1000;
  if (DROP_AT > 0 && elapsed >= DROP_AT && elapsed < DROP_AT + DROP_FOR) return;
  sendOrigin();
  sendStatus();
  if (routeActive) sendGlobalSnapshot();
  else sendGlobalClear();
}, 2000);

console.log('[mock] 目标 ' + HOST + ' 局域网 UDP ' + LAN_PORT + '，MQTT 替身 UDP ' + MQTT_PORT);
if (DROP_AT > 0) console.log('[mock] 第 ' + DROP_AT + ' 秒起断流 ' + DROP_FOR + ' 秒');
if (FAIL_AT > 0) console.log('[mock] 第 ' + FAIL_AT + ' 秒起发送路线清除包');
if (FRAG_LOSS > 0) console.log('[mock] 每 ' + FRAG_LOSS + ' 片丢 1 片（测重组超时）');

const stop = () => {
  clearInterval(poseTimer);
  clearInterval(mqttTimer);
  clearInterval(syncTimer);
  lanSock.close();
  mqttSock.close();
  process.exit(0);
};
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
