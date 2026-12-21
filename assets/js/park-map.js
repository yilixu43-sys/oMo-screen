/**
 * 校园地图渲染器（Canvas 2D，无第三方依赖、不联网、离线可用）
 *
 * 数据来源：
 *   park-route-data.js —— 环线走向，由车辆真实轨迹转成，ENU 米。
 *   park-scene-data.js —— 水面、建筑、步道、球场、停车场、绿化。
 *                         环线形状是实测的；建筑与水面的相对位置是**视觉示意**，
 *                         未经现场测绘，拿到真实 GPS 原点后应替换为实测数据。
 *
 * 用法：
 *   const map = ParkMap.create(canvas, { padding: 110 });
 *   map.setPath(pts);        // [[x,y],...] ENU 米，规划路线
 *   map.setPose({x,y,yaw});  // 车辆当前位置与朝向（弧度）
 *   map.setProgress(0.42);   // 已行驶比例 0..1，画成灰色
 *   map.render();            // 手动重绘；setXxx 内部也会触发
 *
 * 没有 path 时，默认把 PARK_ROUTE 当路线画（校园接驳环线就是这个）。
 */
window.ParkMap = (function () {
  'use strict';

  var COLORS = {
    bg: '#eef3ec',
    green: '#dfeadd',
    green2: '#e9f1e5',
    roadEdge: '#c6d2ca',
    road: '#ffffff',
    roadLine: '#dde5e0',
    route: '#ed702c',
    routeGlow: 'rgba(237,112,44,.16)',
    done: '#b9c6cc',
    doneHead: '#8fa1aa',
    ink: '#2b3a3f',
    // 场景层
    waterTop: '#d3e8ef',
    waterBot: '#b6d7e3',
    waterEdge: '#a4c6d2',
    roofWarm: ['#f8f1e0', '#e7dbc4'],
    roofPlain: ['#f6f3ea', '#e3ddce'],
    roofBrick: ['#f3e5da', '#e3d0c2'],
    treeDark: 'rgba(150,183,144,.72)',
    treeLight: 'rgba(178,205,170,.62)',
    treeShadow: 'rgba(120,148,116,.16)',
    pathFill: '#f7f4ec',
    pathEdge: 'rgba(196,192,180,.55)',
  };

  var SCENE = window.PARK_SCENE || null;

  var SILENT = (function () {
    try { return window.matchMedia('(prefers-reduced-motion: reduce)').matches; }
    catch (e) { return false; }
  })();

  /* ---------- 折线工具 ---------- */
  function cumLength(pts) {
    var acc = [0], total = 0;
    for (var i = 1; i < pts.length; i++) {
      total += Math.hypot(pts[i][0] - pts[i - 1][0], pts[i][1] - pts[i - 1][1]);
      acc.push(total);
    }
    return { acc: acc, total: total };
  }

  /** 沿折线取前 ratio 比例的点，返回新数组（末点做插值） */
  function sliceByRatio(pts, acc, ratio) {
    if (ratio <= 0) return [];
    if (ratio >= 1) return pts.slice();
    var target = acc[acc.length - 1] * ratio;
    var out = [pts[0]];
    for (var i = 1; i < pts.length; i++) {
      if (acc[i] <= target) {
        out.push(pts[i]);
        continue;
      }
      var seg = acc[i] - acc[i - 1];
      var t = seg > 0 ? (target - acc[i - 1]) / seg : 0;
      out.push([
        pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t,
        pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t,
      ]);
      break;
    }
    return out;
  }

  /** 取折线 ratio 之后的部分（起点做插值），用于画"还剩多少" */
  function sliceFrom(pts, acc, ratio) {
    if (ratio <= 0) return pts.slice();
    if (ratio >= 1) return [];
    var target = acc[acc.length - 1] * ratio;
    var out = [];
    for (var i = 1; i < pts.length; i++) {
      if (acc[i] <= target) continue;
      var seg = acc[i] - acc[i - 1];
      var t = seg > 0 ? (target - acc[i - 1]) / seg : 0;
      if (!out.length) {
        out.push([
          pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t,
          pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t,
        ]);
      }
      out.push(pts[i]);
    }
    return out;
  }

  /** 在折线上按等距取点，用来撒方向箭头 */
  function sampleAlong(pts, acc, stepM, phase) {
    var total = acc[acc.length - 1];
    var out = [];
    if (total <= 0) return out;
    var d = ((phase || 0) * stepM) % stepM;
    var i = 1;
    while (d < total) {
      while (i < pts.length && acc[i] < d) i++;
      if (i >= pts.length) break;
      var seg = acc[i] - acc[i - 1];
      var t = seg > 0 ? (d - acc[i - 1]) / seg : 0;
      var x = pts[i - 1][0] + (pts[i][0] - pts[i - 1][0]) * t;
      var y = pts[i - 1][1] + (pts[i][1] - pts[i - 1][1]) * t;
      var ang = Math.atan2(pts[i][1] - pts[i - 1][1], pts[i][0] - pts[i - 1][0]);
      out.push([x, y, ang]);
      d += stepM;
    }
    return out;
  }

  /* ---------- 渲染器 ---------- */
  function create(canvas, opts) {
    opts = opts || {};
    var ctx = canvas.getContext('2d');
    var padding = opts.padding == null ? 110 : opts.padding;
    var dpr = 1, W = 0, H = 0;

    var view = { scale: 1, ox: 0, oy: 0 };
    var routePts = (window.PARK_ROUTE || []).slice();
    var routeGeo = routePts.length ? cumLength(routePts) : { acc: [0], total: 0 };

    var pathPts = null, pathGeo = null;
    var pose = null;
    var progress = 0;
    var markerList = [];
    var t0 = performance.now();
    var raf = null;
    var visible = true;

    /* 坐标变换：ENU 米 → 画布像素（y 轴翻转） */
    function sx(x) { return x * view.scale + view.ox; }
    function sy(y) { return -y * view.scale + view.oy; }

    function fit() {
      var cw = canvas.clientWidth || canvas.width;
      var ch = canvas.clientHeight || canvas.height;
      if (!cw || !ch) return;
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      W = cw; H = ch;
      canvas.width = Math.round(cw * dpr);
      canvas.height = Math.round(ch * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

      var src = pathPts && pathPts.length ? pathPts : routePts;
      if (!src.length) { view.scale = 1; view.ox = W / 2; view.oy = H / 2; return; }

      var minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      // 路网参与定视野，保证整条环线始终可见
      var all = routePts.concat(src);
      for (var i = 0; i < all.length; i++) {
        var p = all[i];
        if (p[0] < minX) minX = p[0];
        if (p[0] > maxX) maxX = p[0];
        if (p[1] < minY) minY = p[1];
        if (p[1] > maxY) maxY = p[1];
      }
      // 校园场景一起参与，否则建筑会被裁到画外
      if (SCENE && SCENE.bounds) {
        var sb = SCENE.bounds;
        if (sb.x0 < minX) minX = sb.x0;
        if (sb.x1 > maxX) maxX = sb.x1;
        if (sb.y0 < minY) minY = sb.y0;
        if (sb.y1 > maxY) maxY = sb.y1;
      }
      var bw = Math.max(maxX - minX, 1), bh = Math.max(maxY - minY, 1);
      // 左侧留出浮层卡片的宽度，地图重心往右偏
      var leftBias = opts.leftBias == null ? 0.22 : opts.leftBias;
      var availW = Math.max(60, W - padding * 2 - W * leftBias);
      var availH = Math.max(60, H - padding * 2);
      view.scale = Math.max(0.01, Math.min(availW / bw, availH / bh));
      view.ox = padding + (availW - bw * view.scale) / 2 + W * leftBias - minX * view.scale;
      view.oy = padding + (availH - bh * view.scale) / 2 + maxY * view.scale;
    }

    function tracePolyline(pts) {
      ctx.beginPath();
      ctx.moveTo(sx(pts[0][0]), sy(pts[0][1]));
      for (var i = 1; i < pts.length; i++) ctx.lineTo(sx(pts[i][0]), sy(pts[i][1]));
    }

    function drawBackdrop() {
      var g = ctx.createLinearGradient(0, 0, W * 0.3, H);
      g.addColorStop(0, '#f9faf5');
      g.addColorStop(1, '#eef3e9');
      ctx.fillStyle = g;
      ctx.fillRect(0, 0, W, H);
    }

    /* ---------- 场景层：地面、水面、建筑、设施 ---------- */

    function tracePoly(pts) {
      ctx.beginPath();
      ctx.moveTo(sx(pts[0][0]), sy(pts[0][1]));
      for (var i = 1; i < pts.length; i++) ctx.lineTo(sx(pts[i][0]), sy(pts[i][1]));
      ctx.closePath();
    }

    function polyRange(pts) {
      var minY = Infinity, maxY = -Infinity, minX = Infinity, maxX = -Infinity;
      for (var i = 0; i < pts.length; i++) {
        if (pts[i][1] < minY) minY = pts[i][1];
        if (pts[i][1] > maxY) maxY = pts[i][1];
        if (pts[i][0] < minX) minX = pts[i][0];
        if (pts[i][0] > maxX) maxX = pts[i][0];
      }
      return { minX: minX, maxX: maxX, minY: minY, maxY: maxY };
    }

    /** 地面分区：运动区、教学区、广场、停车带 —— 先铺大色块 */
    function drawGrounds() {
      if (!SCENE || !SCENE.grounds) return;
      var list = SCENE.grounds;
      for (var i = 0; i < list.length; i++) {
        var gg = list[i];
        tracePoly(gg.pts);
        ctx.fillStyle = gg.tone === 'pave' ? 'rgba(223,225,215,.26)'
          : gg.tone === 'plaza' ? 'rgba(241,237,227,.92)'
            : 'rgba(223,236,219,.78)';
        ctx.fill();
      }
    }

    /** 操场：塑胶跑道 + 内场草皮 + 分道线 */
    function drawTracks() {
      if (!SCENE || !SCENE.tracks) return;
      for (var i = 0; i < SCENE.tracks.length; i++) {
        var t = SCENE.tracks[i];
        var RX = t.rx * view.scale, RY = t.ry * view.scale;
        if (RX < 5) continue;
        var cx = sx(t.cx), cy = sy(t.cy);

        ctx.beginPath();
        ctx.ellipse(cx, cy, RX, RY, 0, 0, Math.PI * 2);
        ctx.fillStyle = '#dcbda8';
        ctx.fill();

        var iw = Math.max(1, t.w * view.scale);
        ctx.beginPath();
        ctx.ellipse(cx, cy, Math.max(1, RX - iw), Math.max(1, RY - iw), 0, 0, Math.PI * 2);
        ctx.fillStyle = '#d3e3ca';
        ctx.fill();

        // 分道线
        ctx.strokeStyle = 'rgba(255,255,255,.5)';
        ctx.lineWidth = 1;
        for (var k = 1; k <= 4; k++) {
          var f = k / 5;
          ctx.beginPath();
          ctx.ellipse(cx, cy, RX - iw * f, RY - iw * f, 0, 0, Math.PI * 2);
          ctx.stroke();
        }
      }
    }

    /** 草地斑块：大半径柔光，打破一整片纯色，让地面有起伏感 */
    var PATCHES = [
      [-104, -58, 48], [-62, -150, 54], [8, -34, 42], [54, -26, 46],
      [62, -122, 48], [-132, -142, 44], [-34, -190, 42], [26, -168, 40],
      [-20, -96, 50], [40, -96, 36],
    ];

    function drawPatches() {
      for (var i = 0; i < PATCHES.length; i++) {
        var s = PATCHES[i];
        var X = sx(s[0]), Y = sy(s[1]), R = s[2] * view.scale;
        if (R < 10) continue;
        var rg = ctx.createRadialGradient(X, Y, 0, X, Y, R);
        rg.addColorStop(0, i % 2 ? 'rgba(205,221,195,.34)' : 'rgba(255,255,255,.26)');
        rg.addColorStop(1, 'rgba(205,221,195,0)');
        ctx.fillStyle = rg;
        ctx.beginPath();
        ctx.arc(X, Y, R, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    /** 水面：渐变 + 岸线 + 波纹 + 湖心岛 */
    function drawWater() {
      if (!SCENE || !SCENE.water) return;
      for (var i = 0; i < SCENE.water.length; i++) {
        var w = SCENE.water[i];
        var rg0 = polyRange(w.pts);

        tracePoly(w.pts);
        var g = ctx.createLinearGradient(0, sy(rg0.maxY), 0, sy(rg0.minY));
        g.addColorStop(0, COLORS.waterTop);
        g.addColorStop(1, COLORS.waterBot);
        ctx.fillStyle = g;
        ctx.fill();

        ctx.strokeStyle = COLORS.waterEdge;
        ctx.lineWidth = 1.6;
        ctx.stroke();

        // 波纹
        ctx.save();
        tracePoly(w.pts);
        ctx.clip();
        // 岸边浅水带，让岸线不显得像刀切
        tracePoly(w.pts);
        ctx.strokeStyle = 'rgba(255,255,255,.45)';
        ctx.lineWidth = 7;
        ctx.stroke();
        var yTop = sy(rg0.maxY), yBot = sy(rg0.minY);
        ctx.strokeStyle = 'rgba(255,255,255,.40)';
        ctx.lineWidth = 1.1;
        for (var r = 0; r < 8; r++) {
          var yy = yTop + (yBot - yTop) * (r + 0.6) / 8.4;
          var amp = 1.6 + (r % 3) * 1.5;
          ctx.beginPath();
          for (var xx = sx(rg0.minX) - 20; xx <= sx(rg0.maxX) + 20; xx += 22) {
            var yv = yy + Math.sin((xx + r * 37) / 40) * amp;
            if (xx === sx(rg0.minX) - 20) ctx.moveTo(xx, yv); else ctx.lineTo(xx, yv);
          }
          ctx.stroke();
        }
        ctx.restore();
      }

      var isl = SCENE.islands || [];
      for (var k = 0; k < isl.length; k++) {
        var s = isl[k];
        ctx.beginPath();
        ctx.ellipse(sx(s.cx), sy(s.cy), s.rx * view.scale, s.ry * view.scale, 0, 0, Math.PI * 2);
        ctx.fillStyle = '#c8ddbd';
        ctx.fill();
        ctx.strokeStyle = 'rgba(148,188,143,.55)';
        ctx.lineWidth = 1;
        ctx.stroke();
      }
    }

    /** 球场：塑胶底 + 白线 */
    function drawCourts() {
      if (!SCENE || !SCENE.courts) return;
      for (var i = 0; i < SCENE.courts.length; i++) {
        var c = SCENE.courts[i], r = c.rect;
        var x0 = sx(r[0]), x1 = sx(r[2]);
        var ya = sy(r[3]), yb = sy(r[1]);
        var w = x1 - x0, h = yb - ya;
        if (w < 6 || h < 6) continue;

        ctx.fillStyle = c.kind === 'basket' ? '#9dbfc6' : '#b8cbb4';
        roundRect(ctx, x0, ya, w, h, 2);
        ctx.fill();

        ctx.strokeStyle = 'rgba(255,255,255,.72)';
        ctx.lineWidth = 1.1;
        roundRect(ctx, x0 + 2, ya + 2, w - 4, h - 4, 1);
        ctx.stroke();

        // 中线 + 中圈
        ctx.beginPath();
        ctx.moveTo(x0 + w / 2, ya + 2);
        ctx.lineTo(x0 + w / 2, yb - 2);
        ctx.stroke();
        ctx.beginPath();
        ctx.arc(x0 + w / 2, ya + h / 2, Math.min(w, h) * 0.15, 0, Math.PI * 2);
        ctx.stroke();

        // 两端禁区
        var keyD = h * 0.16, keyW = w * 0.34;
        ctx.strokeRect(x0 + w / 2 - keyW / 2, ya + 2, keyW, keyD);
        ctx.strokeRect(x0 + w / 2 - keyW / 2, yb - 2 - keyD, keyW, keyD);
      }
    }

    /** 停车场：底色 + 车位分隔线 */
    function drawLots() {
      if (!SCENE || !SCENE.lots) return;
      for (var i = 0; i < SCENE.lots.length; i++) {
        var r = SCENE.lots[i].rect;
        var n = SCENE.lots[i].n || 8;
        var x0 = sx(r[0]), x1 = sx(r[2]);
        var ya = sy(r[3]), yb = sy(r[1]);
        var w = x1 - x0, h = yb - ya;
        if (w < 8 || h < 4) continue;

        ctx.fillStyle = 'rgba(222,219,209,.92)';
        roundRect(ctx, x0, ya, w, h, 2);
        ctx.fill();

        ctx.strokeStyle = 'rgba(255,255,255,.95)';
        ctx.lineWidth = 1.2;
        for (var k = 1; k < n; k++) {
          var xx = x0 + w * k / n;
          ctx.beginPath();
          ctx.moveTo(xx, ya + h * 0.14);
          ctx.lineTo(xx, yb - h * 0.14);
          ctx.stroke();
        }
        ctx.strokeStyle = 'rgba(255,255,255,.85)';
        ctx.beginPath();
        ctx.moveTo(x0 + 2, ya + h * 0.5);
        ctx.lineTo(x1 - 2, ya + h * 0.5);
        ctx.stroke();
      }
    }

    /** 次级校内道路：比环线细、比步道宽，用来把建筑串成街区 */
    function drawRoads() {
      if (!SCENE || !SCENE.roads) return;
      var list = SCENE.roads;
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      for (var i = 0; i < list.length; i++) {
        var p = list[i];
        var w = Math.max(2.5, p.w * view.scale);
        tracePolyline(p.pts);
        ctx.strokeStyle = COLORS.roadEdge;
        ctx.lineWidth = w + 2.5;
        ctx.stroke();
        tracePolyline(p.pts);
        ctx.strokeStyle = '#fbfaf5';
        ctx.lineWidth = w;
        ctx.stroke();
      }
      ctx.restore();
    }

    /** 步道：从环线通往各建筑 */
    function drawPaths() {
      if (!SCENE || !SCENE.paths) return;
      var list = SCENE.paths;
      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';
      for (var i = 0; i < list.length; i++) {
        var p = list[i];
        var w = Math.max(1.6, p.w * view.scale);
        tracePolyline(p.pts);
        ctx.strokeStyle = COLORS.pathEdge;
        ctx.lineWidth = w + 2;
        ctx.stroke();
        tracePolyline(p.pts);
        ctx.strokeStyle = COLORS.pathFill;
        ctx.lineWidth = w;
        ctx.stroke();
      }
      ctx.restore();
    }

    /** 沿环线外侧补的行道树：自动生成，撞到建筑就跳过 */
    function buildStreetTrees() {
      if (!routePts.length || !SCENE) return [];
      var acc = cumLength(routePts);
      var total = acc.total;
      if (total <= 0) return [];

      // 近似环心，用来判断哪边是"外侧"
      var cxs = 0, cys = 0;
      for (var i = 0; i < routePts.length; i++) { cxs += routePts[i][0]; cys += routePts[i][1]; }
      cxs /= routePts.length; cys /= routePts.length;

      var bs = SCENE.buildings || [];
      var out = [];
      var step = 18, off = 11;

      for (var d = step * 0.5; d < total - 2; d += step) {
        var i2 = 1;
        while (i2 < routePts.length - 1 && acc.acc[i2] < d) i2++;
        var seg = acc.acc[i2] - acc.acc[i2 - 1];
        var tt = seg > 0 ? (d - acc.acc[i2 - 1]) / seg : 0;
        var px = routePts[i2 - 1][0] + (routePts[i2][0] - routePts[i2 - 1][0]) * tt;
        var py = routePts[i2 - 1][1] + (routePts[i2][1] - routePts[i2 - 1][1]) * tt;
        var dx = routePts[i2][0] - routePts[i2 - 1][0];
        var dy = routePts[i2][1] - routePts[i2 - 1][1];
        var L = Math.hypot(dx, dy) || 1;
        var nx = -dy / L, ny = dx / L;
        if ((px - cxs) * nx + (py - cys) * ny < 0) { nx = -nx; ny = -ny; }

        var tx = px + nx * off, ty = py + ny * off;

        var blocked = false;
        for (var b = 0; b < bs.length; b++) {
          var r = bs[b].rect;
          if (tx > r[0] - 5 && tx < r[2] + 5 && ty > r[1] - 5 && ty < r[3] + 5) { blocked = true; break; }
        }
        if (blocked) continue;
        out.push([Math.round(tx * 10) / 10, Math.round(ty * 10) / 10, 3.2]);
      }
      return out;
    }

    var streetTrees = buildStreetTrees();

    /** 长支路两侧种行道树，避免支路在草地上看起来像一道划痕 */
    function buildPathTrees() {
      if (!SCENE || !SCENE.paths) return [];
      var out = [];
      var list = SCENE.paths;
      for (var i = 0; i < list.length; i++) {
        var p = list[i];
        if (p.w < 3.6 || !p.pts || p.pts.length < 2) continue;
        var g = cumLength(p.pts);
        if (g.total < 40) continue;
        var side = 1;
        for (var d = 9; d < g.total - 6; d += 15) {
          var j = 1;
          while (j < p.pts.length - 1 && g.acc[j] < d) j++;
          var seg = g.acc[j] - g.acc[j - 1];
          var tt = seg > 0 ? (d - g.acc[j - 1]) / seg : 0;
          var px = p.pts[j - 1][0] + (p.pts[j][0] - p.pts[j - 1][0]) * tt;
          var py = p.pts[j - 1][1] + (p.pts[j][1] - p.pts[j - 1][1]) * tt;
          var dx = p.pts[j][0] - p.pts[j - 1][0];
          var dy = p.pts[j][1] - p.pts[j - 1][1];
          var L = Math.hypot(dx, dy) || 1;
          var nx = -dy / L * side, ny = dx / L * side;
          out.push([px + nx * 6.4, py + ny * 6.4, 2.5]);
          side = -side;
        }
      }
      return out;
    }

    var pathTrees = buildPathTrees();

    /** 树：投影 + 两层树冠 */
    function drawTrees() {
      if (!SCENE || !SCENE.trees) return;
      drawTreeList(SCENE.trees);
      drawTreeList(streetTrees);
      drawTreeList(pathTrees);
    }

    function drawTreeList(tr) {
      for (var i = 0; i < tr.length; i++) {
        var t = tr[i];
        var X = sx(t[0]), Y = sy(t[1]), R = t[2] * view.scale;
        if (R < 1.6) continue;

        ctx.beginPath();
        ctx.ellipse(X + R * 0.22, Y + R * 0.26, R * 0.94, R * 0.66, 0, 0, Math.PI * 2);
        ctx.fillStyle = COLORS.treeShadow;
        ctx.fill();

        ctx.beginPath();
        ctx.arc(X, Y, R, 0, Math.PI * 2);
        ctx.fillStyle = COLORS.treeLight;
        ctx.fill();

        ctx.beginPath();
        ctx.arc(X - R * 0.16, Y - R * 0.18, R * 0.68, 0, Math.PI * 2);
        ctx.fillStyle = COLORS.treeDark;
        ctx.fill();
      }
    }

    /** 建筑：基底铺装 + 投影 + 体块 + 顶部女儿墙 + 屋面机组 */
    function drawBuildings() {
      if (!SCENE || !SCENE.buildings) return;
      var bs = SCENE.buildings;
      var i, b, r, x0, x1, ya, yb, w, h;

      // 第一轮：基底铺装。让建筑落在场地上，而不是浮在草地
      for (i = 0; i < bs.length; i++) {
        if (bs[i].link) continue;
        r = bs[i].rect;
        x0 = sx(r[0]); x1 = sx(r[2]);
        ya = sy(r[3]); yb = sy(r[1]);
        var pad = Math.max(3, 6 * view.scale);
        ctx.fillStyle = 'rgba(231,229,219,.62)';
        roundRect(ctx, x0 - pad, ya - pad, (x1 - x0) + pad * 2, (yb - ya) + pad * 2, 6);
        ctx.fill();
      }

      // 第二轮：体块
      for (i = 0; i < bs.length; i++) {
        b = bs[i]; r = b.rect;
        x0 = sx(r[0]); x1 = sx(r[2]);
        ya = sy(r[3]); yb = sy(r[1]);
        w = x1 - x0; h = yb - ya;
        if (w < 3 || h < 3) continue;

        // 连廊：半透明 + 虚线，和主楼区分开
        if (b.link) {
          ctx.save();
          ctx.fillStyle = 'rgba(228,224,213,.85)';
          roundRect(ctx, x0, ya, w, h, 2);
          ctx.fill();
          ctx.setLineDash([4, 3]);
          ctx.strokeStyle = 'rgba(150,146,135,.55)';
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.restore();
          continue;
        }

        // 体块：先投一层柔和落影，再叠渐变面，比偏移色块更像"立"在地面上
        ctx.save();
        ctx.shadowColor = 'rgba(110,122,116,.26)';
        ctx.shadowBlur = 10;
        ctx.shadowOffsetX = 3;
        ctx.shadowOffsetY = 5;
        ctx.fillStyle = 'rgba(244,241,232,.96)';
        roundRect(ctx, x0, ya, w, h, 3);
        ctx.fill();
        ctx.restore();

        var tone = b.tone === 'warm' ? COLORS.roofWarm
          : b.tone === 'brick' ? COLORS.roofBrick : COLORS.roofPlain;
        var g = ctx.createLinearGradient(x0, ya, x0 + w * 0.35, yb);
        g.addColorStop(0, tone[0]);
        g.addColorStop(1, tone[1]);
        ctx.fillStyle = g;
        roundRect(ctx, x0, ya, w, h, 3);
        ctx.fill();

        ctx.strokeStyle = 'rgba(148,144,133,.52)';
        ctx.lineWidth = 1.1;
        roundRect(ctx, x0 + 0.5, ya + 0.5, w - 1, h - 1, 3);
        ctx.stroke();

        // 底部立面：一条略深的带子，给出体积感
        var wall = Math.min(5, h * 0.2);
        if (wall > 1.2) {
          ctx.save();
          roundRect(ctx, x0, ya, w, h, 3);
          ctx.clip();
          ctx.fillStyle = 'rgba(176,169,154,.22)';
          ctx.fillRect(x0, yb - wall, w, wall);
          ctx.restore();
        }

        // 女儿墙：顶部浅色带，做出屋面边缘
        ctx.fillStyle = 'rgba(255,255,255,.48)';
        ctx.fillRect(x0 + 2, ya + 1.5, w - 4, Math.max(1.4, h * 0.07));

        // 屋面分块：纵向淡线，暗示结构缝，避免大块面糊成一片
        if (w > 42 && h > 24) {
          var nl = w > 76 ? 3 : 2;
          ctx.strokeStyle = 'rgba(255,255,255,.46)';
          ctx.lineWidth = 1;
          for (var q = 1; q < nl; q++) {
            var qx = x0 + w * q / nl;
            ctx.beginPath();
            ctx.moveTo(qx, ya + 2);
            ctx.lineTo(qx, yb - 2);
            ctx.stroke();
          }
        }

        // 屋面机组：小方块 + 落影，给出设备感
        var nz = w > 46 ? 2 : 1;
        for (var z = 0; z < nz; z++) {
          var bw2 = Math.min(7, w * 0.16), bh2 = Math.min(5, h * 0.2);
          var bx = nz === 1 ? x0 + w * 0.5 - bw2 / 2 : x0 + w * (0.26 + 0.42 * z);
          var by = ya + h * 0.46;
          ctx.fillStyle = 'rgba(120,124,118,.18)';
          ctx.fillRect(bx + 1, by + 1, bw2, bh2);
          ctx.fillStyle = 'rgba(214,210,199,.95)';
          ctx.fillRect(bx, by, bw2, bh2);
          ctx.strokeStyle = 'rgba(160,156,145,.55)';
          ctx.lineWidth = 0.8;
          ctx.strokeRect(bx, by, bw2, bh2);
        }
      }
    }

    /** 地名标注：白色描边打底，避免压在建筑上糊掉 */
    function drawLabels() {
      if (!SCENE || !SCENE.labels) return;
      var ls = SCENE.labels;
      ctx.save();
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.font = '600 14px ui-sans-serif,system-ui,"PingFang SC","Microsoft YaHei",sans-serif';
      ctx.lineJoin = 'round';
      for (var i = 0; i < ls.length; i++) {
        if (!ls[i].text) continue;
        var tx = sx(ls[i].x), ty = sy(ls[i].y);
        ctx.lineWidth = 3.6;
        ctx.strokeStyle = 'rgba(255,255,255,.9)';
        ctx.strokeText(ls[i].text, tx, ty);
        ctx.fillStyle = 'rgba(86,100,94,.9)';
        ctx.fillText(ls[i].text, tx, ty);
      }
      ctx.restore();
    }

    /** 环线围起来的地面：铺成绿化底，避免中间一大片空 */
    function drawGreen() {
      if (routePts.length < 3) return;
      var closed = routePts.concat([routePts[0]]);
      ctx.save();
      tracePolyline(closed);
      ctx.closePath();
      var g = ctx.createRadialGradient(
        sx(-20), sy(-100), 20,
        sx(-20), sy(-100), Math.max(W, H) * 0.6
      );
      g.addColorStop(0, '#f0f5e8');
      g.addColorStop(1, '#e3edd9');
      ctx.fillStyle = g;
      ctx.fill();
      ctx.clip();

      // 贴着路边的内侧阴影：让绿地看起来是被道路围起来的林地
      tracePolyline(closed);
      ctx.strokeStyle = 'rgba(122,158,116,.18)';
      ctx.lineWidth = 90;
      ctx.lineJoin = 'round';
      ctx.stroke();
      ctx.restore();
    }

    function roadWidth() {
      return Math.max(18, Math.min(40, 27 * (view.scale / 5)));
    }

    /** 路网：路肩 + 路面（不画中心线，路线会盖在上面） */
    function drawRoad() {
      if (routePts.length < 2) return;
      var w = roadWidth();
      var pts = routePts.concat([routePts[0]]);

      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';

      tracePolyline(pts);
      ctx.strokeStyle = COLORS.roadEdge;
      ctx.lineWidth = w + 8;
      ctx.stroke();

      tracePolyline(pts);
      ctx.strokeStyle = COLORS.road;
      ctx.lineWidth = w;
      ctx.stroke();

      ctx.restore();
    }

    function currentPath() {
      return pathPts && pathPts.length >= 2 ? pathPts : routePts;
    }

    function currentGeo() {
      return pathPts && pathPts.length >= 2 ? pathGeo : routeGeo;
    }

    /** 规划路线：已行驶灰色 + 未行驶橙色 + 方向箭头；没有规划路线就只留路网 */
    function drawRoute(now) {
      if (!pathPts || pathPts.length < 2) return;
      var pts = pathPts, geo = pathGeo;
      if (pts.length < 2) return;

      var donePts = sliceByRatio(pts, geo.acc, progress);
      var restPts = sliceFrom(pts, geo.acc, progress);

      var w = roadWidth() * 0.52;

      ctx.save();
      ctx.lineJoin = 'round';
      ctx.lineCap = 'round';

      // 剩余段：先铺光晕，再画实线
      if (restPts.length >= 2) {
        tracePolyline(restPts);
        ctx.strokeStyle = COLORS.routeGlow;
        ctx.lineWidth = w + 11;
        ctx.stroke();

        tracePolyline(restPts);
        ctx.strokeStyle = COLORS.route;
        ctx.lineWidth = w;
        ctx.stroke();

        // 箭头
        var arrows = sampleAlong(restPts, cumLength(restPts).acc, 48, 0);
        for (var i = 0; i < arrows.length; i++) {
          var a = arrows[i];
          ctx.save();
          ctx.translate(sx(a[0]), sy(a[1]));
          ctx.rotate(-a[2]);
          ctx.fillStyle = 'rgba(255,255,255,.94)';
          var s = w * 0.38;
          ctx.beginPath();
          ctx.moveTo(s, 0);
          ctx.lineTo(-s * 0.8, s * 0.72);
          ctx.lineTo(-s * 0.8, -s * 0.72);
          ctx.closePath();
          ctx.fill();
          ctx.restore();
        }

        // 沿路线流动的光点，表示行进方向
        if (!SILENT) {
          var flow = ((now - t0) / 2600) % 1;
          var dots = sampleAlong(restPts, cumLength(restPts).acc, 120, flow);
          for (var k = 0; k < dots.length; k++) {
            var d = dots[k];
            var glow = ctx.createRadialGradient(sx(d[0]), sy(d[1]), 0, sx(d[0]), sy(d[1]), w * 1.5);
            glow.addColorStop(0, 'rgba(255,255,255,.95)');
            glow.addColorStop(1, 'rgba(255,255,255,0)');
            ctx.fillStyle = glow;
            ctx.beginPath();
            ctx.arc(sx(d[0]), sy(d[1]), w * 1.5, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      // 已行驶段
      if (donePts.length >= 2) {
        tracePolyline(donePts);
        ctx.strokeStyle = COLORS.done;
        ctx.lineWidth = w;
        ctx.stroke();
      }
      ctx.restore();
    }

    function drawMarkers() {
      for (var i = 0; i < markerList.length; i++) {
        var m = markerList[i];
        var X = sx(m.x), Y = sy(m.y);
        if (m.kind === 'poi') { drawPoi(X, Y, m); continue; }
        var r = m.kind === 'end' ? 15 : 11;

        ctx.save();
        ctx.shadowColor = 'rgba(43,58,63,.22)';
        ctx.shadowBlur = 12;
        ctx.shadowOffsetY = 3;
        ctx.beginPath();
        ctx.arc(X, Y, r + 3, 0, Math.PI * 2);
        ctx.fillStyle = '#ffffff';
        ctx.fill();
        ctx.restore();

        ctx.beginPath();
        ctx.arc(X, Y, r, 0, Math.PI * 2);
        ctx.fillStyle = m.kind === 'end' ? COLORS.route : (m.kind === 'start' ? COLORS.doneHead : '#5b6d75');
        ctx.fill();

        if (m.kind === 'end') {
          // 小旗
          ctx.strokeStyle = '#fff';
          ctx.lineWidth = 2.2;
          ctx.lineCap = 'round';
          ctx.beginPath();
          ctx.moveTo(X - 2, Y + 5);
          ctx.lineTo(X - 2, Y - 6);
          ctx.stroke();
          ctx.beginPath();
          ctx.moveTo(X - 2, Y - 6);
          ctx.lineTo(X + 5.5, Y - 3.5);
          ctx.lineTo(X - 2, Y - 1);
          ctx.closePath();
          ctx.fillStyle = '#fff';
          ctx.fill();
        }

        if (m.label) {
          ctx.save();
          ctx.font = '600 13px ui-sans-serif,system-ui,"PingFang SC","Microsoft YaHei",sans-serif';
          var tw = ctx.measureText(m.label).width;
          var lx = X, ly = Y - r - 22;
          // 起点在路网北侧，标签朝下放，避免压到北面的建筑
          if (m.kind === 'start') ly = Y + r + 24;
          else if (ly - 14 < 6) ly = Y + r + 34;   // 贴到画布顶边就改画在下面
          ctx.fillStyle = 'rgba(255,255,255,.94)';
          roundRect(ctx, lx - tw / 2 - 9, ly - 14, tw + 18, 24, 12);
          ctx.fill();
          ctx.fillStyle = COLORS.ink;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(m.label, lx, ly - 1);
          ctx.restore();
        }
      }
    }

    /** 途经点：小白点 + 名称，压在路线上方但不抢眼 */
    function drawPoi(X, Y, m) {
      ctx.save();
      ctx.shadowColor = 'rgba(43,58,63,.20)';
      ctx.shadowBlur = 8;
      ctx.shadowOffsetY = 2;
      ctx.beginPath();
      ctx.arc(X, Y, 9, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.restore();

      ctx.beginPath();
      ctx.arc(X, Y, 9, 0, Math.PI * 2);
      ctx.strokeStyle = 'rgba(139,160,150,.55)';
      ctx.lineWidth = 1.6;
      ctx.stroke();

      ctx.beginPath();
      ctx.arc(X, Y, 3.4, 0, Math.PI * 2);
      ctx.fillStyle = m.tint || '#8fa8a0';
      ctx.fill();

      if (!m.label) return;
      ctx.save();
      ctx.font = '600 13px ui-sans-serif,system-ui,"PingFang SC","Microsoft YaHei",sans-serif';
      ctx.textBaseline = 'middle';
      ctx.textAlign = 'center';
      var tw = ctx.measureText(m.label).width;
      // 沿"远离环心"的方向把标签推出去，避免压在路线上
      var ox = m.ox || 1, oy = m.oy || 0;
      var lx = X + ox * 40, ly = Y + oy * 42;
      lx = Math.max(tw / 2 + 10, Math.min(W - tw / 2 - 10, lx));
      ly = Math.max(16, Math.min(H - 16, ly));

      ctx.fillStyle = 'rgba(255,255,255,.95)';
      roundRect(ctx, lx - tw / 2 - 9, ly - 12, tw + 18, 24, 12);
      ctx.fill();
      ctx.fillStyle = '#54666e';
      ctx.fillText(m.label, lx, ly);
      ctx.restore();
    }

    function roundRect(c, x, y, w, h, r) {
      c.beginPath();
      c.moveTo(x + r, y);
      c.arcTo(x + w, y, x + w, y + h, r);
      c.arcTo(x + w, y + h, x, y + h, r);
      c.arcTo(x, y + h, x, y, r);
      c.arcTo(x, y, x + w, y, r);
      c.closePath();
    }

    function drawCar(now) {
      if (!pose) return;
      var X = sx(pose.x), Y = sy(pose.y);

      // 定位范围光晕，呼吸感
      var pulse = SILENT ? 0.5 : (Math.sin((now - t0) / 900) + 1) / 2;
      var rg = ctx.createRadialGradient(X, Y, 0, X, Y, 46 + pulse * 10);
      rg.addColorStop(0, 'rgba(237,112,44,.28)');
      rg.addColorStop(1, 'rgba(237,112,44,0)');
      ctx.fillStyle = rg;
      ctx.beginPath();
      ctx.arc(X, Y, 46 + pulse * 10, 0, Math.PI * 2);
      ctx.fill();

      ctx.save();
      ctx.translate(X, Y);
      ctx.rotate(-(pose.yaw || 0));

      ctx.shadowColor = 'rgba(43,58,63,.3)';
      ctx.shadowBlur = 14;
      ctx.shadowOffsetY = 4;
      ctx.beginPath();
      ctx.arc(0, 0, 17, 0, Math.PI * 2);
      ctx.fillStyle = '#ffffff';
      ctx.fill();

      ctx.shadowColor = 'transparent';
      ctx.beginPath();
      ctx.arc(0, 0, 13, 0, Math.PI * 2);
      ctx.fillStyle = COLORS.route;
      ctx.fill();

      // 朝向箭头
      ctx.beginPath();
      ctx.moveTo(6.5, 0);
      ctx.lineTo(-4, 5);
      ctx.lineTo(-4, -5);
      ctx.closePath();
      ctx.fillStyle = '#ffffff';
      ctx.fill();
      ctx.restore();
    }

    function render() {
      if (!W) fit();
      if (!W || !H) return;   // 视图还没显示出来（display:none 时量不到尺寸），先不画
      var now = performance.now();
      ctx.clearRect(0, 0, W, H);
      drawBackdrop();
      drawGrounds();
      drawTracks();
      drawGreen();
      drawPatches();
      drawWater();
      drawCourts();
      drawLots();
      drawRoads();
      drawPaths();
      drawTrees();
      drawBuildings();
      drawLabels();
      drawRoad();
      drawRoute(now);
      drawMarkers();
      drawCar(now);
    }

    function loop() {
      if (!visible) { raf = null; return; }
      render();
      raf = requestAnimationFrame(loop);
    }

    function start() {
      if (raf || SILENT) { render(); return; }
      raf = requestAnimationFrame(loop);
    }

    function stop() {
      if (raf) { cancelAnimationFrame(raf); raf = null; }
    }

    function setPath(pts) {
      pathPts = pts && pts.length >= 2
        ? pts.map(function (p) { return [+p[0], +p[1]]; })
        : null;
      pathGeo = pathPts ? cumLength(pathPts) : null;
      fit();
      if (SILENT) render();
    }

    function setPose(p) {
      pose = p ? { x: +p.x, y: +p.y, yaw: +p.yaw || 0 } : null;
      if (SILENT) render();
    }

    function setProgress(r) {
      progress = Math.max(0, Math.min(1, +r || 0));
      if (SILENT) render();
    }

    function setMarkers(list) {
      markerList = Array.isArray(list) ? list.slice() : [];
      if (SILENT) render();
    }

    function resize() {
      fit();
      render();
    }

    var onResize = function () { resize(); };
    window.addEventListener('resize', onResize);

    fit();
    render();

    return {
      setPath: setPath,
      setPose: setPose,
      setProgress: setProgress,
      setMarkers: setMarkers,
      render: render,
      resize: resize,
      start: start,
      stop: stop,
      /** 当前缩放：1 米 = 多少像素，用于画比例尺 */
      scale: function () { return view.scale; },
      /** 车辆行驶比例变化时重算视野（跟随/全览由 fit 决定） */
      refit: function () { fit(); },
      setVisible: function (v) {
        visible = !!v;
        if (visible) start(); else stop();
      },
      destroy: function () {
        stop();
        window.removeEventListener('resize', onResize);
      },
    };
  }

  return { create: create };
})();
