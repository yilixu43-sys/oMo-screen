/**
 * 鸥眸乘客屏 · 订单与计费接口客户端
 *
 * 按 docs/接口契约-订单与计费-2026-12-09.md 实现 4 个接口：
 *   GET  /api/trip/current?vehicleId=...   → 当前行程（5 秒轮询）
 *   GET  /api/trip/{tripId}/bill           → 实时账单
 *   POST /api/trip/{tripId}/end            → 结束行程（幂等，唯一写操作）
 *   POST /api/trip/verify                  → 扫码核验订单
 *
 * 鉴权：Authorization: Bearer <设备令牌>；统一返回 {ok,status,data,error}，
 * 网络错误/超时也 resolve（ok=false），由页面决定降级，不抛异常到界面。
 *
 * 三种传输方式（按运行环境自动选择，见 fromEnvironment）：
 *   fetch   —— 浏览器 / 本机调试，直接请求 base
 *   native  —— 主 APK：走原生 OmoNative.httpJson，绕开 https 页面拉 http 的混合内容拦截与 CORS
 *   proxy   —— GeckoView 探针包：走本机 127.0.0.1 的 /api-proxy，同样绕开 CORS
 */
(function (global) {
  'use strict';

  var DEFAULT_TIMEOUT_MS = 8000;

  /* ---------- 基础工具 ---------- */

  // base 允许写成 http://host:8080 或 http://host:8080/api，统一存成不带 /api 的前缀
  function normBase(b) {
    b = String(b || '').trim().replace(/\/+$/, '');
    if (!b) return '';
    if (/\/api$/i.test(b)) b = b.slice(0, -4);
    return b;
  }

  function parseJson(text) {
    if (!text) return null;
    try { return JSON.parse(text); } catch (e) { return null; }
  }

  function errText(data, status) {
    if (data && (data.code || data.message)) return String(data.code || data.message);
    return 'HTTP ' + status;
  }

  /* ---------- 传输：浏览器 fetch ---------- */

  function fetchTransport(req) {
    return new Promise(function (resolve, reject) {
      if (typeof fetch !== 'function') { reject(new Error('NO_FETCH')); return; }
      var ctl = (typeof AbortController !== 'undefined') ? new AbortController() : null;
      var timer = setTimeout(function () {
        if (ctl) { try { ctl.abort(); } catch (e) {} }
        reject(new Error('TIMEOUT'));
      }, req.timeoutMs || DEFAULT_TIMEOUT_MS);
      fetch(req.url, {
        method: req.method,
        headers: req.headers,
        body: req.body == null ? undefined : req.body,
        cache: 'no-store',
        signal: ctl ? ctl.signal : undefined
      }).then(function (r) {
        return r.text().then(function (t) { return { status: r.status, text: t }; });
      }).then(function (x) {
        clearTimeout(timer); resolve(x);
      }).catch(function (e) {
        clearTimeout(timer); reject(e);
      });
    });
  }

  /* ---------- 传输：主 APK 原生桥 OmoNative.httpJson ---------- */

  var nativePending = {};
  var nativeSeq = 0;

  function ensureNativeCallback() {
    if (typeof window === 'undefined') return;
    if (window.__omoHttpDone && window.__omoHttpDone.__omoTrip) return;
    var prev = window.__omoHttpDone;
    var handler = function (id, status, body) {
      var p = nativePending[id];
      if (p) {
        delete nativePending[id];
        clearTimeout(p.timer);
        p.resolve({ status: Number(status) || 0, text: body == null ? '' : String(body) });
        return;
      }
      // 不是本模块发出的请求（例如旧的 httpGet 路径拉取），交回原回调
      if (typeof prev === 'function') { try { prev(id, status, body); } catch (e) {} }
    };
    handler.__omoTrip = true;
    window.__omoHttpDone = handler;
  }

  function nativeTransport(req) {
    return new Promise(function (resolve, reject) {
      var N = (typeof window !== 'undefined') ? window.OmoNative : null;
      if (!N || typeof N.httpJson !== 'function') { reject(new Error('NO_BRIDGE')); return; }
      ensureNativeCallback();
      var id = 'trip' + (++nativeSeq) + '_' + Date.now();
      var timer = setTimeout(function () {
        delete nativePending[id];
        reject(new Error('TIMEOUT'));
      }, (req.timeoutMs || DEFAULT_TIMEOUT_MS) + 1500);
      nativePending[id] = { resolve: resolve, timer: timer };
      try {
        N.httpJson(req.method, req.url, JSON.stringify(req.headers || {}), req.body == null ? '' : req.body, id);
      } catch (e) {
        delete nativePending[id];
        clearTimeout(timer);
        reject(e);
      }
    });
  }

  /* ---------- 传输：GeckoView 探针包本地代理 /api-proxy ---------- */

  function makeProxyTransport(proxyPath) {
    proxyPath = proxyPath || '/api-proxy';
    return function (req) {
      var u = proxyPath + '?u=' + encodeURIComponent(req.url);
      return fetchTransport({
        method: req.method,
        url: u,
        headers: req.headers,
        body: req.body,
        timeoutMs: req.timeoutMs
      });
    };
  }

  /* ---------- 客户端 ---------- */

  function create(opts) {
    opts = opts || {};
    var base = normBase(opts.base);
    var token = String(opts.token || '');
    var vehicleId = String(opts.vehicleId || '');
    var transport = opts.transport || fetchTransport;
    var timeoutMs = opts.timeoutMs || DEFAULT_TIMEOUT_MS;

    function call(method, path, body, query) {
      if (!base) {
        return Promise.resolve({ ok: false, status: 0, data: null, error: 'NO_API' });
      }
      var url = base + path + (query ? ('?' + query) : '');
      var headers = { 'Accept': 'application/json' };
      if (token) headers['Authorization'] = 'Bearer ' + token;
      if (body !== undefined && body !== null) headers['Content-Type'] = 'application/json';
      return transport({
        method: method,
        url: url,
        headers: headers,
        body: body == null ? null : JSON.stringify(body),
        timeoutMs: timeoutMs
      }).then(function (res) {
        var data = parseJson(res.text);
        var ok = res.status >= 200 && res.status < 300 && !!data && !data.error;
        return {
          ok: ok,
          status: res.status,
          data: ok ? data : (data || null),
          error: ok ? null : errText(data, res.status)
        };
      }, function (err) {
        return { ok: false, status: 0, data: null, error: (err && err.message) || 'NETWORK' };
      });
    }

    return {
      configured: !!base,
      base: base,
      vehicleId: vehicleId,

      /** 查当前行程；status 为 none 时返回 {tripId:null,status:'none'} */
      current: function () {
        return call('GET', '/api/trip/current', null,
          'vehicleId=' + encodeURIComponent(vehicleId));
      },

      /** 实时账单 */
      bill: function (tripId) {
        return call('GET', '/api/trip/' + encodeURIComponent(tripId) + '/bill');
      },

      /** 结束行程（幂等；重复调用返回同一份结算单） */
      end: function (tripId) {
        return call('POST', '/api/trip/' + encodeURIComponent(tripId) + '/end',
          { vehicleId: vehicleId, reason: 'user' });
      },

      /** 扫码核验订单 */
      verify: function (code) {
        return call('POST', '/api/trip/verify', { vehicleId: vehicleId, code: String(code == null ? '' : code) });
      }
    };
  }

  /**
   * 按运行环境自动选择配置与传输：
   *   1) URL 参数 ?api=<base>&token=<令牌>&vehicle=<车号>（本机调试 / 临时联调）
   *   2) 主 APK：window.OmoNative.getConfig() → {apiBase, apiToken, vehicleId}
   *   3) 探针包：同源 GET /api-config → {base, token, vehicleId}，走 /api-proxy
   * 都没有则返回 configured=false 的客户端，页面保持本地逻辑不变。
   */
  function fromEnvironment(params) {
    var p = params || (typeof location !== 'undefined' ? new URLSearchParams(location.search) : null);
    var qBase = p ? (p.get('api') || '') : '';
    if (qBase) {
      return Promise.resolve(create({
        base: qBase,
        token: (p.get('token') || ''),
        vehicleId: (p.get('vehicle') || 'OMO_0008'),
        transport: fetchTransport
      }));
    }

    var N = (typeof window !== 'undefined') ? window.OmoNative : null;
    if (N && typeof N.getConfig === 'function') {
      try {
        var c = parseJson(N.getConfig()) || {};
        global.OmoRuntimeConfig = c;   // 供页面读取 screenIp 等运行环境信息
        if (c.apiBase) {
          return Promise.resolve(create({
            base: c.apiBase,
            token: c.apiToken || '',
            vehicleId: c.vehicleId || 'OMO_0008',
            transport: nativeTransport
          }));
        }
      } catch (e) { /* 落到下面 */ }
    }

    // GeckoView 探针包：页面由本机 127.0.0.1 提供，有 /api-config 就说明支持代理
    if (typeof location !== 'undefined' && location.hostname === '127.0.0.1' && typeof fetch === 'function') {
      return fetch('/api-config', { cache: 'no-store' }).then(function (r) {
        if (!r.ok) return create({});
        return r.json().then(function (c) {
          if (!c || !c.base) return create({});
          global.OmoRuntimeConfig = c;
          return create({
            base: c.base,
            token: c.token || '',
            vehicleId: c.vehicleId || 'OMO_0008',
            transport: makeProxyTransport('/api-proxy')
          });
        });
      }).catch(function () { return create({}); });
    }

    return Promise.resolve(create({}));
  }

  var api = {
    create: create,
    fromEnvironment: fromEnvironment,
    fetchTransport: fetchTransport,
    nativeTransport: nativeTransport,
    makeProxyTransport: makeProxyTransport,
    normBase: normBase
  };

  global.OmoTrip = api;
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
})(typeof window !== 'undefined' ? window : globalThis);
