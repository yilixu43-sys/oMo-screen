/**
 * 鸥眸乘客屏 · 数据适配层
 *
 * 页面只依赖这里，不关心数据从哪来：
 *   1) HTTP 事件流（开发用 Node 桥接）；2) 车机原生通过 OmoData.feed() 直接喂；
 *   3) 本地模拟（没有真实数据时）。
 *
 * 通道约定见 docs/udp-protocol-v1.md（车端 screen-udp-v1 接入包，2026-12-14）：
 *   UDP 50050 单播，UTF-8 JSON，每包 ≤1200 字节，统一信封：
 *     {v, vehicle, session, type, seq, sent_ms, sample_ns, map_version, origin_id, valid}
 *   type: pose(20Hz) / status / origin / global(分包路径,毫米) / local / gnss
 *   路径不再走 HTTP，随 UDP 分片（每片 16 点，part/parts/version，清除包 valid=false）。
 * 旧版 v0（t + route.path_url + HTTP 拉路径）仍保留兼容分支，便于回看历史录包。
 *
 * 超时后保留原始值但标记 stale，由页面决定显示“—”，
 * 避免把旧值或未知电量显示成 0。
 */
(function (global) {
  'use strict';

  var EARTH_R = 6378137;
  var TWO_PI = Math.PI * 2;

  var AUTO_STATUS = {
    0: '未开启',
    1: '路线规划中',
    2: '自动驾驶中',
    3: '中途停车',
    4: '自动避让停车',
    5: '已退出自动驾驶',
    6: '自动驾驶完成',
  };

  var MODE = { 0: '锁车', 1: 'APP 控制', 2: '自动驾驶', 3: '手动驾驶', 4: '遥控' };

  function num(v) {
    return typeof v === 'number' && isFinite(v) ? v : null;
  }

  /** 航向统一到 [-π, π)，与协议一致；车头朝东为 0，逆时针为正 */
  function normYaw(rad) {
    if (typeof rad !== 'number' || !isFinite(rad)) return 0;
    var a = (rad + Math.PI) % TWO_PI;
    if (a < 0) a += TWO_PI;
    return a - Math.PI;
  }

  /** 兼容 [[x,y],...] 与 [{x,y},...] 两种写法 */
  function normalizePts(body) {
    var raw = body && (body.pts || body.path || body.points);
    if (!Array.isArray(raw)) return [];
    var out = [];
    for (var i = 0; i < raw.length; i++) {
      var p = raw[i];
      var x = Array.isArray(p) ? num(p[0]) : num(p && p.x);
      var y = Array.isArray(p) ? num(p[1]) : num(p && p.y);
      if (x === null || y === null) continue;
      out.push([x, y]);
    }
    return out;
  }

  function create(options) {
    var opts = options || {};
    var vehicle = opts.vehicle || 'OMO_0008';
    var poseTimeout = opts.poseTimeoutMs || 500;
    var mqttTimeout = opts.mqttTimeoutMs || 6000;
    var streamTimeout = opts.streamTimeoutMs || 5000;
    var pathTimeout = opts.pathTimeoutMs || 5000;
    var pathRetries = opts.pathRetries === undefined ? 3 : opts.pathRetries;
    // v1 协议规定：位姿 500ms、全局快照 6s、通信 6s、分包重组 3s
    var offlineTimeout = opts.offlineTimeoutMs || 6000;
    var globalTimeout = opts.globalTimeoutMs || 6000;
    var localTimeout = opts.localTimeoutMs || 500;
    var assemblyTimeout = opts.assemblyTimeoutMs || 3000;

    var listeners = [];
    var rawListeners = [];
    var source = null;
    var mockTimer = null;
    var notifyTimer = null;
    var pathAbort = null;
    var pathRetryTimer = null;

    var state = {
      stream: 'disconnected',
      lastPacketAt: 0,
      pose: { ok: false, stale: true, valid: true, x: 0, y: 0, z: 0, yaw: 0, vMs: null, loc: '', quality: '', ts: 0, rx: 0, lastPacketAt: 0, ageMs: null },
      mqtt: {
        ok: false, stale: true, speedMs: null, battery: null, charging: false,
        mode: null, autoStatus: null, status: '', lat: null, lon: null,
        ugvId: '', odomM: null, totalM: null, ts: 0, rx: 0, ageMs: null,
      },
      // MQTT 链路本身的状态，和"有没有数据"是两件事：
      // 连上了但车没上报，页面应当说"已连接·无数据"，而不是"未连接"
      mqttLink: 'none',
      origin: null,
      status: null,
      gnss: null,
      route: { state: 'none', id: null, url: null, reason: '', loading: false, error: '', attempts: 0, ms: null, count: 0 },
      path: [],
      localPath: [],
      pathState: 'none',
      counters: { pose: 0, mqtt: 0, path: 0, pathFail: 0 },
      rateHz: 0,
      // v1 链路诊断：页面可显示在线/离线、丢包估计、当前会话
      v1: {
        online: false, session: '', seq: 0, missing: 0, duplicate: 0, reordered: 0,
        expired: 0, datagrams: 0, originId: null, mapVersion: '', lastType: '',
      },
    };

    var rateWindow = [];

    function emit() {
      var snapshot = serialize();
      for (var i = 0; i < listeners.length; i++) {
        try { listeners[i](snapshot); } catch (e) { /* 单个订阅者出错不影响其他 */ }
      }
    }

    function serialize() {
      var s = state;
      return {
        stream: s.stream,
        pose: s.pose,
        mqtt: s.mqtt,
        mqttLink: s.mqttLink,
        origin: s.origin,
        status: s.status,
        gnss: s.gnss,
        route: s.route,
        path: s.path,
        localPath: s.localPath,
        pathState: s.pathState,
        counters: s.counters,
        rateHz: s.rateHz,
        v1: s.v1,
        speedKmh: s.mqtt.speedMs === null ? null : s.mqtt.speedMs * 3.6,
        autoText: s.mqtt.autoStatus === null ? '—' : (AUTO_STATUS[s.mqtt.autoStatus] || '未知'),
        modeText: s.mqtt.mode === null ? '—' : (MODE[s.mqtt.mode] || '未知'),
      };
    }

    function touch() {
      state.lastPacketAt = Date.now();
    }

    function applyPose(p) {
      var x = num(p.x), y = num(p.y);
      if (x === null || y === null) return;
      var pose = state.pose;
      pose.x = x;
      pose.y = y;
      pose.z = num(p.z) || 0;
      pose.yaw = normYaw(num(p.yaw) !== null ? p.yaw : (num(p.h) !== null ? p.h : pose.yaw));
      pose.vMs = num(p.v);
      pose.loc = typeof p.loc === 'string' ? p.loc : '';
      pose.quality = pose.loc;
      pose.ts = num(p.ts) || Date.now();
      pose.rx = Date.now();
      pose.lastPacketAt = pose.rx;
      pose.ok = true;
      pose.stale = false;
      pose.valid = true;
      state.counters.pose++;
      rateWindow.push(pose.rx);
    }

    function applyOrigin(o) {
      var lat = num(o.lat_deg);
      if (lat === null) lat = num(o.lat);
      var lon = num(o.lon_deg);
      if (lon === null) lon = num(o.lon);
      if (lat === null || lon === null) return;

      var alt = num(o.alt_m);
      if (alt === null) alt = num(o.alt) || 0;

      var id = o.origin_id === undefined || o.origin_id === null ? null : String(o.origin_id);
      var prev = state.origin;

      state.origin = { id: id, lat: lat, lon: lon, alt: alt, rx: Date.now() };

      // 原点换了，之前按旧原点算的路径点整体偏移，必须重拉
      if (prev && prev.id && id && prev.id !== id) {
        state.path = [];
        state.pathState = 'none';
        state.route.attempts = 0;
        if (state.route.state === 'OK' && state.route.url) fetchPath(state.route.url);
      }
    }

    function applyRoute(p) {
      var st = typeof p.state === 'string' ? p.state.toUpperCase() : 'NONE';
      var rid = p.route_id !== undefined ? p.route_id : (p.route !== undefined ? p.route : null);
      var url = typeof p.path_url === 'string' && p.path_url ? p.path_url : null;

      if (st === 'FAIL') {
        cancelFetch();
        state.route = {
          state: 'FAIL', id: rid, url: null, reason: typeof p.reason === 'string' ? p.reason : '',
          loading: false, error: '', attempts: 0, ms: null, count: 0,
        };
        state.path = [];
        state.pathState = 'failed';
        return;
      }

      if (st !== 'OK') return;

      var idChanged = rid !== null && String(rid) !== String(state.route.id);
      state.route.state = 'OK';
      state.route.id = rid;
      state.route.reason = '';
      if (url) state.route.url = url;

      var needFetch = !!state.route.url && (idChanged || !state.path.length || state.pathState === 'failed');
      if (needFetch) {
        state.route.attempts = 0;
        fetchPath(state.route.url);
      } else if (!state.route.url) {
        state.route.error = '车端未给 path_url';
        state.pathState = state.path.length ? 'ready' : 'failed';
      }
    }

    /* ---------- 路径 HTTP 拉取 ---------- */
    function cancelFetch() {
      if (pathRetryTimer) {
        global.clearTimeout(pathRetryTimer);
        pathRetryTimer = null;
      }
      if (pathAbort) {
        try { pathAbort.abort(); } catch (e) { /* 已结束 */ }
        pathAbort = null;
      }
      state.route.loading = false;
    }

    /* 车机上页面跑在 https://appassets 源，直接 fetch http://车端/path 会被
       mixedContentMode 拦掉，所以优先走原生 OmoNative.httpGet；
       电脑浏览器没有原生接口，退回普通 fetch。 */
    var REG = global.__omoHttpRegistry || (global.__omoHttpRegistry = { seq: 0, pending: {} });

    global.__omoHttpDone = function (id, status, body) {
      var p = REG.pending[id];
      if (!p) return;
      delete REG.pending[id];
      p.resolve({ ok: status >= 200 && status < 300, status: status, body: body });
    };

    function httpJson(url, timeoutMs, ctl) {
      var native = global.OmoNative;
      if (native && typeof native.httpGet === 'function') {
        return new Promise(function (resolve, reject) {
          var id = 'q' + (++REG.seq);
          var timer = global.setTimeout(function () {
            delete REG.pending[id];
            reject(new Error('车端响应超时'));
          }, timeoutMs);
          REG.pending[id] = {
            resolve: function (r) { global.clearTimeout(timer); resolve(r); },
            reject: function (e) { global.clearTimeout(timer); reject(e); },
          };
          try {
            native.httpGet(url, id);
          } catch (e) {
            global.clearTimeout(timer);
            delete REG.pending[id];
            reject(e);
          }
        });
      }
      if (typeof global.fetch !== 'function') return Promise.reject(new Error('环境不支持 fetch'));
      var init = { cache: 'no-store', headers: { Accept: 'application/json' } };
      if (ctl) init.signal = ctl.signal;
      return global.fetch(url, init).then(function (res) {
        if (!res.ok) return { ok: false, status: res.status, body: '' };
        return res.text().then(function (t) { return { ok: true, status: res.status, body: t }; });
      });
    }

    function fetchPath(url) {
      var native = global.OmoNative;
      var hasNative = !!(native && typeof native.httpGet === 'function');
      if (!hasNative && typeof global.fetch !== 'function') {
        state.route.error = '环境不支持 fetch';
        state.pathState = 'failed';
        return;
      }
      cancelFetch();

      var ctl = typeof global.AbortController === 'function' ? new global.AbortController() : null;
      pathAbort = ctl;
      state.route.loading = true;
      if (state.pathState !== 'ready') state.pathState = 'loading';

      var started = Date.now();
      var timer = null;
      if (ctl) timer = global.setTimeout(function () { try { ctl.abort(); } catch (e) { /* 忽略 */ } }, pathTimeout);

      httpJson(url, pathTimeout, ctl)
        .then(function (res) {
          if (!res.ok) throw new Error('HTTP ' + res.status);
          var body = res.body;
          if (typeof body === 'string') {
            try { body = JSON.parse(body); } catch (e) { throw new Error('路径不是合法 JSON'); }
          }
          return body;
        })
        .then(function (body) {
          if (ctl && ctl !== pathAbort) return; // 已被更新的请求取代
          var pts = normalizePts(body);
          if (!pts.length) throw new Error('路径为空');

          // 原点和路径版本必须对得上，否则整条线会偏移
          var bodyOriginId = body && body.origin_id !== undefined && body.origin_id !== null ? String(body.origin_id) : null;
          if (bodyOriginId && state.origin && state.origin.id && bodyOriginId !== state.origin.id) {
            throw new Error('origin_id 不一致');
          }

          state.path = pts;
          state.pathState = 'ready';
          state.route.id = body && body.route_id !== undefined ? body.route_id : state.route.id;
          state.route.count = pts.length;
          state.route.ms = Date.now() - started;
          state.route.loading = false;
          state.route.error = '';
          state.route.attempts = 0;
          state.counters.path++;
        })
        .catch(function (err) {
          // 请求已被更新的拉取或 FAIL 取代时，失败不该覆盖当前状态
          if (ctl && ctl !== pathAbort) return;
          state.route.loading = false;
          state.route.error = (err && err.message) || '拉取失败';
          state.route.ms = Date.now() - started;
          state.counters.pathFail++;
          if (state.pathState !== 'ready') state.pathState = 'failed';

          // 网络抖动或车端还没准备好，退避重试；有旧路径时不打扰画面
          if (state.route.attempts < pathRetries && state.route.state === 'OK' && state.route.url === url) {
            state.route.attempts++;
            pathRetryTimer = global.setTimeout(function () {
              pathRetryTimer = null;
              if (state.route.state === 'OK' && state.route.url === url) fetchPath(url);
            }, 1000 * state.route.attempts);
          }
        })
        .then(function () {
          if (timer) global.clearTimeout(timer);
        });
    }

    /* ============================================================
       UDP v1 接收机（screen-udp-v1 / udp_protocol.md，2026-12-14）
       完整实现：车辆过滤 → 会话切换 → seq 去重 → 原点换代 → 分包重组 → 超时
       结果写进页面已经在用的 state（pose / origin / path / pathState），
       页面渲染不用知道协议版本。
       ============================================================ */
    var V1_KINDS = { pose: 1, status: 1, origin: 1, gnss: 1, global: 1, local: 1 };
    // 只有这三个质量算有效定位；DEAD_RECKONING / DEGRADED_* / SOLVER_RECOVERY /
    // LOCAL_UNINITIALIZED / UNKNOWN 一律按无效处理，不落图
    var V1_GOOD_QUALITY = { GNSS: 1, MAP_WINDOW: 1, MAP_GNSS_WINDOW: 1 };

    function vectorN(values, size) {
      if (!Array.isArray(values) || values.length !== size) return false;
      for (var i = 0; i < size; i++) {
        if (typeof values[i] !== 'number' || !isFinite(values[i])) return false;
      }
      return true;
    }

    var v1 = {
      session: null, retired: [], floor: 0, high: 0, first: 0, unique: 0,
      seen: Object.create(null), seenCount: 0, lastRx: 0,
      mapKey: null, latest: {}, versions: {}, pending: {}, data: {},
      globalAt: 0, localAt: 0,
    };

    function v1ResetSession() {
      v1.floor = 0; v1.high = 0; v1.first = 0; v1.unique = 0;
      v1.seen = Object.create(null); v1.seenCount = 0;
      v1ResetMap();
    }

    function v1ResetMap() {
      v1.latest = {}; v1.versions = {}; v1.pending = {}; v1.data = {};
      v1.globalAt = 0; v1.localAt = 0;
    }

    /** 清空画面上的坐标类数据（位姿、路径、原点）；MQTT 的车辆状态不受影响 */
    function v1ClearDisplay() {
      state.path = [];
      state.localPath = [];
      state.pathState = 'none';
      state.route = { state: 'none', id: null, url: null, reason: '', loading: false, error: '', attempts: 0, ms: null, count: 0 };
      state.pose.ok = false;
      state.pose.stale = true;
      state.pose.valid = true;
      state.pose.x = 0; state.pose.y = 0; state.pose.z = 0;
      state.pose.yaw = 0; state.pose.vMs = null;
      state.pose.loc = ''; state.pose.quality = '';
      state.origin = null;
      state.status = null;
      state.gnss = null;
    }

    /** 把已完整重组好的 global / local 路径同步到页面使用的 state.path */
    function v1SyncPath() {
      var g = v1.data.global, l = v1.data.local;
      if (g && g.length >= 2) {
        state.path = g;
        state.localPath = l || [];
        state.pathState = 'ready';
        state.route = { state: 'OK', id: v1.versions.global, url: null, reason: '', loading: false, error: '', attempts: 0, ms: null, count: g.length };
      } else if (l && l.length >= 2) {
        state.path = l;
        state.localPath = l;
        state.pathState = 'ready';
        state.route = { state: 'OK', id: v1.versions.local, url: null, reason: '', loading: false, error: '', attempts: 0, ms: null, count: l.length };
      } else {
        state.path = [];
        state.localPath = l || [];
        state.pathState = 'none';
        state.route = { state: 'none', id: null, url: null, reason: '', loading: false, error: '', attempts: 0, ms: null, count: 0 };
      }
    }

    function v1Expire(now) {
      // 6 秒没有本车有效协议包 → 通信离线，清空显示与分片
      if (v1.lastRx && now - v1.lastRx > offlineTimeout) {
        v1ResetMap();
        v1.lastRx = 0;
        v1.floor = v1.high;
        state.v1.online = false;
        v1ClearDisplay();
      }
      // 分包 3 秒没收齐 → 丢弃临时组，禁止画残缺路线
      for (var k in v1.pending) {
        if (now >= v1.pending[k].deadline) {
          delete v1.pending[k];
          state.v1.expired++;
        }
      }
      // 6 秒没有完整全局快照 → 清除全局线（发送端默认每 2 秒补发）
      if (v1.data.global && now - v1.globalAt > globalTimeout) {
        delete v1.data.global;
        v1SyncPath();
      }
      // 局部参考线 500ms 失效
      if (v1.data.local && now - v1.localAt > localTimeout) {
        delete v1.data.local;
        v1SyncPath();
      }
    }

    function v1Path(msg, now) {
      var kind = msg.type, version = msg.version;
      if (msg.path_id !== kind || msg.frame !== 'map') return false;
      if (typeof version !== 'number' || version % 1 || !isFinite(version)) return false;

      var old = v1.versions[kind];
      if (old === undefined) old = -1;
      if (version < old) return false;
      if (version > old) {
        // 更高版本：立即撤下旧路线，清掉旧分片
        delete v1.data[kind];
        delete v1.pending[kind];
        v1.versions[kind] = version;
        v1SyncPath();
      }
      // 清除包：valid=false, part=0, parts=0，省略 points_mm
      if (msg.valid === false) {
        delete v1.data[kind];
        delete v1.pending[kind];
        v1SyncPath();
        return true;
      }

      var part = msg.part, total = msg.parts, points = msg.points_mm;
      if (typeof part !== 'number' || typeof total !== 'number' || part % 1 || total % 1) return false;
      if (!(part >= 0 && part < total && total <= 1500)) return false;
      if (!Array.isArray(points) || points.length < 1 || points.length > 16) return false;
      if (part + 1 < total && points.length !== 16) return false;
      for (var i = 0; i < points.length; i++) {
        var p = points[i];
        if (!Array.isArray(p) || p.length !== 3) return false;
        for (var j = 0; j < 3; j++) {
          if (typeof p[j] !== 'number' || p[j] % 1 || !isFinite(p[j]) || Math.abs(p[j]) > 2000000000) return false;
        }
      }

      var group = v1.pending[kind];
      if (!group) {
        group = v1.pending[kind] = { deadline: now + assemblyTimeout, total: total, pieces: {} };
      }
      if (group.total !== total) return false;
      group.pieces[part] = points;            // 重复 part 只算一次
      if (Object.keys(group.pieces).length !== total) return false;

      var out = [];
      for (var index = 0; index < total; index++) {
        var piece = group.pieces[index];
        for (var n = 0; n < piece.length; n++) {
          out.push([piece[n][0] / 1000, piece[n][1] / 1000]);   // 毫米 → 米
        }
      }
      delete v1.pending[kind];
      v1.data[kind] = out;
      if (kind === 'global') { v1.globalAt = now; state.counters.path++; }
      else { v1.localAt = now; }
      v1SyncPath();
      return true;
    }

    function v1Accept(msg, now) {
      if (msg.v !== 1 || msg.vehicle !== vehicle) return false;
      var kind = msg.type;
      if (!V1_KINDS[kind]) return false;
      if (typeof msg.session !== 'string' || !msg.session) return false;
      if (typeof msg.seq !== 'number' || msg.seq % 1 || msg.seq < 1) return false;
      if (typeof msg.valid !== 'boolean') return false;
      if (typeof msg.origin_id !== 'number' || msg.origin_id % 1 || msg.origin_id < 0) return false;

      v1Expire(now);

      // 新 session：清空旧显示、版本、序号窗口与分片；短期记住已退出会话
      if (v1.session !== msg.session) {
        if (v1.retired.indexOf(msg.session) >= 0) return false;
        if (v1.session) {
          v1.retired.push(v1.session);
          if (v1.retired.length > 32) v1.retired.shift();
        }
        v1.session = msg.session;
        v1ResetSession();
        v1ClearDisplay();
        state.v1.session = msg.session;
      }

      if (msg.seq <= v1.floor) return false;
      if (v1.seen[msg.seq]) { state.v1.duplicate++; return false; }
      if (msg.seq < v1.high) {
        state.v1.reordered++;
        if (msg.seq <= v1.high - 4096) return false;
      }
      if (!v1.first || msg.seq < v1.first) v1.first = msg.seq;
      if (msg.seq > v1.high) v1.high = msg.seq;
      v1.unique++;
      v1.seen[msg.seq] = 1;
      v1.seenCount++;
      if (v1.seenCount > 8192) {
        var pruned = Object.create(null);
        for (var key in v1.seen) {
          if (Number(key) > v1.high - 4096) pruned[key] = 1;
        }
        v1.seen = pruned;
        v1.seenCount = Object.keys(pruned).length;
      }

      // origin_id 增大或 map_version 变化：清空旧坐标数据，拒绝低代号
      var mapKey = msg.origin_id + '|' + (typeof msg.map_version === 'string' ? msg.map_version : '');
      if (v1.mapKey !== mapKey) {
        if (v1.mapKey) {
          var prevOrigin = Number(String(v1.mapKey).split('|')[0]);
          if (msg.origin_id <= prevOrigin) return false;
        }
        v1.mapKey = mapKey;
        v1ResetMap();
        v1ClearDisplay();
        state.v1.originId = msg.origin_id;
        state.v1.mapVersion = typeof msg.map_version === 'string' ? msg.map_version : '';
      }

      v1.lastRx = now;
      state.v1.online = true;
      state.v1.datagrams++;
      state.v1.seq = v1.high;
      state.v1.lastType = kind;
      state.v1.missing = Math.max(0, v1.high - v1.first + 1 - v1.unique);

      if (kind === 'global' || kind === 'local') return v1Path(msg, now);

      if (msg.seq <= (v1.latest[kind] || 0)) return false;

      if (kind === 'pose') {
        var quality = typeof msg.quality === 'string' ? msg.quality : '';
        if (!msg.valid) {
          // 无效位姿（如 motion_odom / LOCAL_UNINITIALIZED）：隐藏定位标记，等新的有效位姿
          v1.latest.pose = msg.seq;
          state.pose.valid = false;
          state.pose.ok = false;
          state.pose.stale = true;
          state.pose.quality = quality;
          state.pose.loc = quality;
          state.pose.lastPacketAt = now;
          return true;
        }
        if (msg.frame !== 'map') return false;
        if (!vectorN(msg.xyz, 3) || !vectorN(msg.xyzw, 4) || !isFinite(msg.yaw_rad)) return false;
        v1.latest.pose = msg.seq;
        if (!V1_GOOD_QUALITY[quality]) {
          // 推算/降级/未知质量一律按无效处理
          state.pose.valid = false;
          state.pose.ok = false;
          state.pose.stale = true;
          state.pose.quality = quality;
          state.pose.loc = quality;
          state.pose.lastPacketAt = now;
          return true;
        }
        applyPose({
          x: msg.xyz[0], y: msg.xyz[1], z: msg.xyz[2], yaw: msg.yaw_rad,
          v: typeof msg.speed_mps === 'number' ? msg.speed_mps : null,
          loc: quality, ts: msg.sent_ms,
        });
        state.pose.quality = quality;
        state.pose.valid = true;
        state.pose.lastPacketAt = now;
        return true;
      }

      if (kind === 'origin') {
        if (!msg.valid) {
          // 原点失效：清空按旧原点算的坐标数据
          v1.latest.origin = msg.seq;
          delete v1.data.global;
          delete v1.data.local;
          v1.pending = {};
          v1SyncPath();
          state.pose.ok = false;
          state.pose.stale = true;
          state.pose.valid = false;
          state.origin = null;
          return true;
        }
        if (!vectorN(msg.lla, 3)) return false;
        v1.latest.origin = msg.seq;
        state.origin = { id: msg.origin_id, lat: msg.lla[0], lon: msg.lla[1], alt: msg.lla[2], valid: true, rx: now };
        return true;
      }

      if (kind === 'status') {
        var sq = typeof msg.quality === 'string' ? msg.quality : '';
        v1.latest.status = msg.seq;
        state.status = { valid: msg.valid === true, poseFresh: msg.pose_fresh === true, quality: sq, rx: now };
        if (!msg.valid || !V1_GOOD_QUALITY[sq]) {
          // 收到更新的无效状态：隐藏定位标记，等新的有效位姿
          state.pose.ok = false;
          state.pose.stale = true;
          state.pose.valid = false;
        }
        return true;
      }

      if (kind === 'gnss') {
        if (!msg.valid) {
          v1.latest.gnss = msg.seq;
          state.gnss = null;
          return true;
        }
        if (!vectorN(msg.lla, 3)) return false;
        v1.latest.gnss = msg.seq;
        state.gnss = { lat: msg.lla[0], lon: msg.lla[1], alt: msg.lla[2], fix: num(msg.fix), rx: now };
        return true;
      }

      return false;
    }

    function applyMqtt(payload) {
      if (!payload || typeof payload !== 'object') return;
      var m = state.mqtt;
      if (num(payload.speed) !== null) m.speedMs = payload.speed;
      if (num(payload.electiricQuantity) !== null) m.battery = payload.electiricQuantity;
      if (num(payload.isCharging) !== null) m.charging = payload.isCharging === 1;
      if (num(payload.mode) !== null) m.mode = payload.mode;
      if (num(payload.autoStatus) !== null) m.autoStatus = payload.autoStatus;
      if (typeof payload.status === 'string') m.status = payload.status;
      if (num(payload.latitude) !== null) m.lat = payload.latitude;
      if (num(payload.longitude) !== null) m.lon = payload.longitude;
      if (typeof payload.ugvID === 'string') m.ugvId = payload.ugvID;
      if (num(payload.odom_metre) !== null) m.odomM = payload.odom_metre;
      if (num(payload.total_metre) !== null) m.totalM = payload.total_metre;
      m.ts = num(payload.__ts) || Date.now();
      m.rx = Date.now();
      m.ok = true;
      m.stale = false;
      state.counters.mqtt++;
    }

    /** 统一入口：事件流、原生桥接、手工测试都走这里 */
    function feed(message) {
      if (!message || typeof message !== 'object') return;
      var channel = message.ch || message.channel;
      var packet = message.packet || message;
      touch();

      for (var r = 0; r < rawListeners.length; r++) {
        try { rawListeners[r](message); } catch (e) { /* 忽略订阅者的异常 */ }
      }

      if (channel === 'mqtt') {
        var body = packet.payload && typeof packet.payload === 'object' ? packet.payload : packet;
        var ts = null;
        if (packet.header && packet.header.timestamp) ts = Number(packet.header.timestamp);
        if (ts) body = Object.assign({}, body, { __ts: ts });
        applyMqtt(body);
        return;
      }

      // 原生推来的链路状态（连上/断开/未配置），不参与数据判断
      if (channel === 'sys') {
        if (message.mqtt) state.mqttLink = String(message.mqtt);
        return;
      }

      // UDP v1 信封（v + session + type）：走 v1 接收机
      if (packet.v === 1 && typeof packet.session === 'string' && typeof packet.type === 'string') {
        v1Accept(packet, Date.now());
        return;
      }

      var t = packet.t || packet.type;
      if (t === 'pose') applyPose(packet);
      else if (t === 'origin') applyOrigin(packet);
      else if (t === 'route') applyRoute(packet);
      else if (t === 'path' && Array.isArray(packet.pts)) {
        // 兜底：车端若把整条路径放在单包里也能接，不作为主路径
        var pts = normalizePts(packet);
        if (pts.length) {
          state.path = pts;
          state.pathState = 'ready';
          state.counters.path++;
        }
      }
    }

    function connect(url) {
      disconnect();
      if (typeof global.EventSource !== 'function') {
        state.stream = 'unsupported';
        emit();
        return;
      }
      source = new global.EventSource(url);
      state.stream = 'connecting';
      source.onopen = function () { state.stream = 'open'; emit(); };
      source.onerror = function () { state.stream = 'reconnecting'; emit(); };
      source.onmessage = function (e) {
        try { feed(JSON.parse(e.data)); } catch (err) { /* 忽略坏包 */ }
      };
      emit();
    }

    function disconnect() {
      if (source) {
        source.close();
        source = null;
      }
      state.stream = 'disconnected';
      emit();
    }

    function tick() {
      var now = Date.now();

      v1Expire(now);

      if (state.pose.ok && now - state.pose.rx > poseTimeout) {
        state.pose.stale = true;
        state.pose.ok = false;
      }
      if (state.mqtt.ok && now - state.mqtt.rx > mqttTimeout) {
        state.mqtt.stale = true;
        state.mqtt.ok = false;
      }
      state.pose.ageMs = state.pose.rx ? now - state.pose.rx : null;
      state.mqtt.ageMs = state.mqtt.rx ? now - state.mqtt.rx : null;

      while (rateWindow.length && now - rateWindow[0] > 1000) rateWindow.shift();
      state.rateHz = rateWindow.length;

      if (state.stream === 'open' && state.lastPacketAt && now - state.lastPacketAt > streamTimeout) {
        state.stream = 'silent';
      } else if (state.stream === 'silent' && state.lastPacketAt && now - state.lastPacketAt <= streamTimeout) {
        state.stream = 'open';
      }

      emit();
    }

    /* ---------- 没有实车时的本地模拟 ---------- */
    function startMock() {
      stopMock();
      var t0 = Date.now();
      var battery = 87;

      // 有真实校园环线就沿环线跑，没有才退回直线，保证演示画面和地图对得上
      var ring = (global.PARK_ROUTE && global.PARK_ROUTE.length > 2) ? global.PARK_ROUTE : null;
      var path = ring ? ring.slice(0, Math.round(ring.length * 0.72)) : (function () {
        var a = [];
        for (var i = 0; i < 160; i++) a.push([i * 1.0, Math.sin(i / 15) * 3]);
        return a;
      })();

      var acc = [0], total = 0;
      for (var i = 1; i < path.length; i++) {
        total += Math.hypot(path[i][0] - path[i - 1][0], path[i][1] - path[i - 1][1]);
        acc.push(total);
      }
      function at(d) {
        var i = 1;
        while (i < path.length - 1 && acc[i] < d) i++;
        var seg = acc[i] - acc[i - 1];
        var t = seg > 0 ? (d - acc[i - 1]) / seg : 0;
        return {
          x: path[i - 1][0] + (path[i][0] - path[i - 1][0]) * t,
          y: path[i - 1][1] + (path[i][1] - path[i - 1][1]) * t,
          yaw: Math.atan2(path[i][1] - path[i - 1][1], path[i][0] - path[i - 1][0]),
        };
      }

      state.origin = { id: 'MOCK_ORIGIN', lat: 28.1825, lon: 112.9405, alt: 45, valid: true, rx: Date.now() };
      state.v1.online = true;
      state.v1.session = 'MOCK';
      state.route = { state: 'OK', id: 1, url: 'mock://local', reason: '', loading: false, error: '', attempts: 0, ms: 0, count: path.length };
      state.pathState = 'ready';
      state.path = path;

      mockTimer = global.setInterval(function () {
        var s = (Date.now() - t0) / 1000;
        // 单程跑完就停住，剩余距离单调递减到 0，不会绕圈重置
        var travelled = Math.min(s * 3.0, total * 0.999);
        var cur = at(travelled);
        applyPose({
          t: 'pose', ts: Date.now(), x: cur.x, y: cur.y, z: 0,
          yaw: cur.yaw, v: 3.0, loc: 'GNSS',
        });
        if (Math.round(s * 10) % 20 === 0) {
          battery = Math.max(5, battery - 0.05);
          applyMqtt({
            ugvID: 'OMO_0008', mode: 2, status: '路线规划中',
            electiricQuantity: Math.round(battery), speed: 3.0,
            isCharging: 0, autoStatus: 2, latitude: 28.1825, longitude: 112.9405,
            odom_metre: 40 + travelled, total_metre: 1234.5 + travelled,
          });
        }
        touch();
      }, 50);
    }

    function stopMock() {
      if (mockTimer) {
        global.clearInterval(mockTimer);
        mockTimer = null;
      }
      if (state.v1.session === 'MOCK') {
        state.v1.online = false;
        state.v1.session = '';
      }
    }

    /** ENU 米转经纬度，用于把路径叠加到 OSM 底图上 */
    function enuToLatLon(x, y) {
      var o = state.origin;
      if (!o) return null;
      var dLat = (y / EARTH_R) * (180 / Math.PI);
      var dLon = (x / (EARTH_R * Math.cos((o.lat * Math.PI) / 180))) * (180 / Math.PI);
      return { lat: o.lat + dLat, lon: o.lon + dLon };
    }

    notifyTimer = global.setInterval(tick, 100);

    return {
      state: state,
      feed: feed,
      connect: connect,
      disconnect: disconnect,
      refreshPath: function () {
        if (state.route.url && state.route.url.indexOf('mock://') !== 0) {
          state.route.attempts = 0;
          fetchPath(state.route.url);
        }
      },
      startMock: startMock,
      stopMock: stopMock,
      enuToLatLon: enuToLatLon,
      snapshot: serialize,
      on: function (fn) {
        listeners.push(fn);
        return function () {
          var i = listeners.indexOf(fn);
          if (i >= 0) listeners.splice(i, 1);
        };
      },
      /** 订阅原始报文，用于自检页和日志，不参与状态计算 */
      onRaw: function (fn) {
        rawListeners.push(fn);
        return function () {
          var i = rawListeners.indexOf(fn);
          if (i >= 0) rawListeners.splice(i, 1);
        };
      },
      AUTO_STATUS: AUTO_STATUS,
      MODE: MODE,
    };
  }

  global.OmoData = { create: create, AUTO_STATUS: AUTO_STATUS, MODE: MODE, normYaw: normYaw };
})(typeof window !== 'undefined' ? window : globalThis);
