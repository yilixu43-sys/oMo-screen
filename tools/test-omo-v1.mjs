/**
 * omo-data.js 的 UDP v1 接收机自检（不依赖浏览器/车机）
 * 用法：node tools/test-omo-v1.mjs
 */
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const code = fs.readFileSync(path.join(HERE, '..', 'assets', 'js', 'omo-data.js'), 'utf8');
vm.runInThisContext(code, { filename: 'omo-data.js' });
const OmoData = globalThis.OmoData;

let failed = 0;
const ok = (cond, name, extra) => {
  if (cond) console.log('  PASS ' + name);
  else { failed++; console.log('  FAIL ' + name + (extra ? '  ' + JSON.stringify(extra) : '')); }
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const SESSION = 'sess-a';
let seq = 0;
const env = (type, valid, extra) => Object.assign({
  v: 1, vehicle: 'OMO_0008', session: SESSION, type, seq: ++seq,
  sent_ms: Date.now(), sample_ns: null, origin_id: 1, map_version: 'unknown', valid,
}, extra);

function makeData() {
  const d = OmoData.create({ vehicle: 'OMO_0008' });
  d.stopMock();
  return d;
}

async function main() {
  console.log('1) 信封 / 车辆过滤 / 原点 / 位姿');
  {
    const d = makeData();
    const bad = env('pose', true, { frame: 'map', quality: 'GNSS', xyz: [1, 2, 0], xyzw: [0, 0, 0, 1], yaw_rad: 0 });
    bad.vehicle = 'OMO0008';
    d.feed({ ch: 'lan', packet: bad });
    ok(d.state.v1.online === false, '车辆号不一致被丢弃');

    d.feed({ ch: 'lan', packet: env('origin', true, { lla: [28.1825, 112.9405, 45] }) });
    ok(d.state.origin && Math.abs(d.state.origin.lat - 28.1825) < 1e-9, 'origin.lla → 经纬度');
    ok(d.state.v1.online === true, '链路在线');

    d.feed({ ch: 'lan', packet: env('pose', true, { frame: 'map', quality: 'GNSS', speed_mps: 1.2, xyz: [2, 3, 0], xyzw: [0, 0, 0, 1], yaw_rad: 1.5708 }) });
    ok(d.state.pose.ok && d.state.pose.x === 2 && d.state.pose.y === 3, '有效位姿落图');
    ok(d.state.pose.quality === 'GNSS', 'quality 透传');
    ok(Math.abs(d.state.pose.yaw - 1.5708) < 1e-6, 'yaw_rad 原样（东为 0 逆时针正）');

    const dup = env('pose', true, { frame: 'map', quality: 'GNSS', xyz: [9, 9, 0], xyzw: [0, 0, 0, 1], yaw_rad: 0 });
    dup.seq = seq - 1;   // 重复 seq
    d.feed({ ch: 'lan', packet: dup });
    ok(d.state.pose.x === 2, '重复 seq 被丢弃');
    ok(d.state.v1.duplicate === 1, 'duplicate 计数');

    console.log('2) 无效位姿 / motion_odom / 降级质量');
    d.feed({ ch: 'lan', packet: env('pose', false, { frame: 'motion_odom', quality: 'LOCAL_UNINITIALIZED', xyz: [0, 0, 0], xyzw: [0, 0, 0, 1], yaw_rad: 0 }) });
    ok(d.state.pose.ok === false && d.state.pose.valid === false, 'valid=false 不落图');

    d.feed({ ch: 'lan', packet: env('pose', true, { frame: 'map', quality: 'DEAD_RECKONING', xyz: [1, 1, 0], xyzw: [0, 0, 0, 1], yaw_rad: 0 }) });
    ok(d.state.pose.ok === false, 'DEAD_RECKONING 按无效处理');

    d.feed({ ch: 'lan', packet: env('pose', true, { frame: 'motion_odom', quality: 'GNSS', xyz: [1, 1, 0], xyzw: [0, 0, 0, 1], yaw_rad: 0 }) });
    ok(d.state.pose.ok === false, 'frame=motion_odom 不落图');

    d.feed({ ch: 'lan', packet: env('pose', true, { frame: 'map', quality: 'GNSS', xyz: [4, 5, 0], xyzw: [0, 0, 0, 1], yaw_rad: 0 }) });
    ok(d.state.pose.ok === true && d.state.pose.x === 4, '重新收到有效位姿恢复显示');

    console.log('3) 500ms 位姿过期（status/origin 不能续命）');
    d.feed({ ch: 'lan', packet: env('status', true, { pose_fresh: true, quality: 'GNSS' }) });
    await sleep(650);
    ok(d.state.pose.ok === false && d.state.pose.stale === true, '650ms 后位姿过期');
    ok(d.state.v1.online === true, '链路仍在线');
    d.feed({ ch: 'lan', packet: env('status', false, { pose_fresh: false, quality: 'LOCAL_UNINITIALIZED' }) });
    ok(d.state.status && d.state.status.valid === false, 'status 无效被记录');
  }

  console.log('4) 路径分包重组（乱序 / 重复片 / 清除 / 版本）');
  {
    const d = makeData();
    d.feed({ ch: 'lan', packet: env('origin', true, { lla: [28.18, 112.94, 45] }) });
    d.feed({ ch: 'lan', packet: env('status', true, { pose_fresh: true, quality: 'GNSS' }) });

    const mk = (part, total, version, pts, extra) => env('global', true, Object.assign({
      frame: 'map', part, parts: total, path_id: 'global', version, points_mm: pts,
    }, extra || {}));
    const p0 = Array.from({ length: 16 }, (_, i) => [i * 1000, i * 500, 0]);
    const p1 = [[16000, 8000, 0], [17000, 8500, 0]];

    d.feed({ ch: 'lan', packet: mk(1, 2, 1, p1) });
    ok(d.state.pathState === 'none' && d.state.path.length === 0, '只收一片不画残缺路线');
    d.feed({ ch: 'lan', packet: mk(0, 2, 1, p0) });
    ok(d.state.pathState === 'ready', '收齐后 ready');
    ok(d.state.path.length === 18, '总点数 18');
    ok(d.state.path[0][0] === 0 && d.state.path[16][0] === 16 && d.state.path[17][1] === 8.5, '毫米转米且按片序拼接');
    ok(d.state.route.id === 1, 'route.id = version');

    // 同版本重发其中一片，不破坏已完成的路线
    d.feed({ ch: 'lan', packet: mk(0, 2, 1, p0) });
    ok(d.state.pathState === 'ready' && d.state.path.length === 18, '同版本重发保持完整');

    // 更高版本只来一片：立即撤下旧线
    d.feed({ ch: 'lan', packet: mk(0, 2, 2, p0) });
    ok(d.state.pathState === 'none' && d.state.path.length === 0, '更高版本到来立即撤下旧线');
    // 旧版本迟到被拒绝
    d.feed({ ch: 'lan', packet: mk(1, 2, 1, p1) });
    ok(d.state.pathState === 'none', '旧版本迟到分片被拒绝');
    d.feed({ ch: 'lan', packet: mk(1, 2, 2, p1) });
    ok(d.state.pathState === 'ready' && d.state.route.id === 2, '新版本收齐后显示');

    // 清除包
    d.feed({ ch: 'lan', packet: env('global', false, { frame: 'map', part: 0, parts: 0, path_id: 'global', version: 3 }) });
    ok(d.state.pathState === 'none' && d.state.path.length === 0, '清除包清空路线');
    d.feed({ ch: 'lan', packet: mk(1, 2, 2, p1) });
    ok(d.state.pathState === 'none', '清除后旧版本迟到被拒绝');

    // 6 秒没有完整快照 → 清空
    d.feed({ ch: 'lan', packet: mk(0, 2, 4, p0) });
    d.feed({ ch: 'lan', packet: mk(1, 2, 4, p1) });
    ok(d.state.pathState === 'ready', '版本 4 收齐');
    d.state.v1.session = SESSION;   // 保持会话
    await sleep(6200);
    ok(d.state.pathState === 'none', '6 秒无完整全局快照后清空（期间无任何包→离线）');
  }

  console.log('5) 会话切换 / origin_id 增大 / 退会话丢弃');
  {
    const d = makeData();
    const mk = (session, part, total, version, origin) => ({
      v: 1, vehicle: 'OMO_0008', session, type: 'global', seq: 1, sent_ms: Date.now(), sample_ns: null,
      origin_id: origin, map_version: 'unknown', valid: true, frame: 'map', part, parts: total,
      path_id: 'global', version, points_mm: [[1000, 0, 0], [2000, 0, 0]],
    });
    // 用单点分片（total=1）简化
    d.feed({ ch: 'lan', packet: mk('s1', 0, 1, 1, 1) });
    ok(d.state.pathState === 'ready', 's1 路径显示');
    d.feed({ ch: 'lan', packet: mk('s2', 0, 1, 1, 1) });
    ok(d.state.pathState === 'ready', '新会话 s2 正常');
    d.feed({ ch: 'lan', packet: mk('s1', 0, 1, 2, 1) });
    ok(d.state.pathState === 'ready' && d.state.route.id === 1, '已退出会话 s1 的包被丢弃');

    // origin_id 增大 → 清空旧坐标数据
    const before = d.state.pathState;
    d.feed({ ch: 'lan', packet: { ...mk('s2', 0, 1, 3, 2), seq: 99 } });
    ok(before === 'ready' && d.state.pathState === 'ready', 'origin_id 增大后新一代可绘制');
    // 低代号迟到
    d.feed({ ch: 'lan', packet: { ...mk('s2', 0, 1, 4, 1), seq: 100 } });
    ok(d.state.route.id === 3, 'origin_id 回退的包被拒绝');
  }

  console.log('6) 分包 3 秒超时丢弃');
  {
    const d = makeData();
    d.feed({ ch: 'lan', packet: env('origin', true, { lla: [28.18, 112.94, 45] }) });
    d.feed({ ch: 'lan', packet: env('global', true, { frame: 'map', part: 0, parts: 2, path_id: 'global', version: 1, points_mm: Array.from({ length: 16 }, () => [0, 0, 0]) }) });
    await sleep(3200);
    d.feed({ ch: 'lan', packet: env('global', true, { frame: 'map', part: 1, parts: 2, path_id: 'global', version: 1, points_mm: [[1000, 0, 0], [2000, 0, 0]] }) });
    ok(d.state.pathState === 'none', '首片 3 秒后才来尾片：临时组已丢弃，不拼旧片');
    ok(d.state.v1.expired >= 1, 'expired 计数 +1');
  }

  console.log(failed === 0 ? '\n全部通过' : '\n有 ' + failed + ' 项失败');
  process.exit(failed === 0 ? 0 : 1);
}

main();
