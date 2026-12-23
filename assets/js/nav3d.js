/* ============================================================
   鸥眸 · 3D 跟随视角导航渲染器（Canvas 2D，无第三方库）
   ------------------------------------------------------------
   坐标：ENU 米（+X 东、+Y 北），与 park-route-data.js / omo-data.js 一致。
   用法：
     var nav = Nav3D.create(canvas);
     nav.setVisible(true);
     nav.setData({ path: s.path, pathState: s.pathState,
                  pose: poseOk ? {x:p.x,y:p.y,yaw:p.yaw} : null, speedKmh: kmh });
     var info = nav.info();  // 给页面 HUD 用（方向、剩余、进度、下一转向距离）
   数据约定：
     - path 非空且 pathState==='ready' 时按「已规划路线」绘制（含蓝色引导带，开放路径不绕回）；
     - 否则退回 park-route-data.js 的校园环线做底图，只画道路，不画引导带，不编造已规划路线；
     - pose 为空（定位中断/未连接）时不画车、不沿用旧位姿，相机停在最后位置。
============================================================ */
(function (global) {
  'use strict';

  var SCENE = global.PARK_SCENE || {};
  var ROUTE = global.PARK_ROUTE || [];

  var POIS = [
    { k: 0.25, name: '教学楼 B' },
    { k: 0.50, name: '宿舍楼' },
    { k: 0.75, name: '停车场' },
    { k: 1.00, name: '图书馆广场' }
  ];

  function angDiff(a, b) {
    var d = a - b;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    return d;
  }

  function create(cv, options) {
    options = options || {};
    var ctx = cv.getContext('2d');
    var W = 0, H = 0, F = 0, Hc = 0;

    function resize() {
      var dpr = Math.min(global.devicePixelRatio || 1, 2);
      W = cv.clientWidth; H = cv.clientHeight;
      if (!W || !H) return;
      cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      F = H * 0.92; Hc = H * 0.50;
    }

    /* ---------- 路线几何 ---------- */
    var geo = { pts: [], n: 0, acc: [0], total: 0, closed: false, sig: '' };

    function buildGeo(list, sig) {
      var clean = [];
      for (var i = 0; i < list.length; i++) {
        var a = list[i];
        if (!a || !isFinite(a[0]) || !isFinite(a[1])) continue;
        if (clean.length) {
          var l = clean[clean.length - 1];
          if (Math.hypot(a[0] - l[0], a[1] - l[1]) < 1e-3) continue;
        }
        clean.push([+a[0], +a[1]]);
      }
      var n = clean.length, acc = [0], total = 0;
      for (var k = 1; k < n; k++) {
        total += Math.hypot(clean[k][0] - clean[k - 1][0], clean[k][1] - clean[k - 1][1]);
        acc.push(total);
      }
      var closed = false;
      if (n > 2) {
        var gap = Math.hypot(clean[0][0] - clean[n - 1][0], clean[0][1] - clean[n - 1][1]);
        if (gap < 2 && gap > 0.01) {
          closed = true;
          total += gap;
        }
      }
      geo = { pts: clean, n: n, acc: acc, total: total, closed: closed, sig: sig };
    }

    function at(s) {
      var g = geo, n = g.n;
      if (!n) return null;
      if (g.closed) {
        s = ((s % g.total) + g.total) % g.total;
      } else {
        s = Math.max(0, Math.min(g.total, s));
      }
      var lo = 0, hi = n;
      while (lo + 1 < hi) {
        var m = (lo + hi) >> 1;
        if (g.acc[m] <= s) lo = m; else hi = m;
      }
      var p, q, base, seg;
      if (lo >= n - 1) {
        p = g.pts[n - 1]; q = g.pts[0];
        base = g.acc[n - 1];
      } else {
        p = g.pts[lo]; q = g.pts[lo + 1];
        base = g.acc[lo];
      }
      seg = Math.hypot(q[0] - p[0], q[1] - p[1]) || 1;
      var t = (s - base) / seg;
      return {
        x: p[0] + (q[0] - p[0]) * t,
        y: p[1] + (q[1] - p[1]) * t,
        dx: (q[0] - p[0]) / seg,
        dy: (q[1] - p[1]) / seg
      };
    }

    function headingAt(s) {
      var p = at(s);
      return p ? Math.atan2(p.dy, p.dx) : 0;
    }

    function nearestS(x, y) {
      var g = geo, n = g.n;
      if (n < 2) return { s: 0, dist: Infinity };
      var bestS = 0, bestD2 = Infinity;
      var segs = g.closed ? n : n - 1;
      for (var i = 0; i < segs; i++) {
        var p = g.pts[i], q = g.pts[(i + 1) % n];
        var vx = q[0] - p[0], vy = q[1] - p[1];
        var len2 = vx * vx + vy * vy || 1e-9;
        var t = ((x - p[0]) * vx + (y - p[1]) * vy) / len2;
        t = Math.max(0, Math.min(1, t));
        var px = p[0] + vx * t, py = p[1] + vy * t;
        var d2 = (x - px) * (x - px) + (y - py) * (y - py);
        if (d2 < bestD2) {
          bestD2 = d2;
          bestS = g.acc[i] + Math.sqrt(len2) * t;
        }
      }
      return { s: bestS, dist: Math.sqrt(bestD2) };
    }

    /* ---------- 相机与投影 ---------- */
    var cam = null;
    function buildCam(x, y, yaw) {
      var back = 11.6, up = 6.9, ahead = 26;
      var ex = x - Math.cos(yaw) * back, ey = y - Math.sin(yaw) * back, ez = up;
      var tx = x + Math.cos(yaw) * ahead, ty = y + Math.sin(yaw) * ahead, tz = 0.8;
      var fx = tx - ex, fy = ty - ey, fz = tz - ez;
      var l = Math.hypot(fx, fy, fz) || 1; fx /= l; fy /= l; fz /= l;
      var rx = fy, ry = -fx, rz = 0;
      l = Math.hypot(rx, ry) || 1; rx /= l; ry /= l;
      var ux = ry * fz - rz * fy, uy = rz * fx - rx * fz, uz = rx * fy - ry * fx;
      cam = { ex: ex, ey: ey, ez: ez, fx: fx, fy: fy, fz: fz, rx: rx, ry: ry, rz: rz, ux: ux, uy: uy, uz: uz };
    }

    function proj(x, y, z) {
      if (!cam) return null;
      var dx = x - cam.ex, dy = y - cam.ey, dz = (z || 0) - cam.ez;
      var zc = dx * cam.fx + dy * cam.fy + dz * cam.fz;
      if (zc < 0.9) return null;
      var xc = dx * cam.rx + dy * cam.ry + dz * cam.rz;
      var yc = dx * cam.ux + dy * cam.uy + dz * cam.uz;
      return { x: W / 2 + F * xc / zc, y: Hc - F * yc / zc, z: zc };
    }

    function horizonY() {
      var hx = cam.fx, hy = cam.fy, l = Math.hypot(hx, hy) || 1; hx /= l; hy /= l;
      var dotF = hx * cam.fx + hy * cam.fy, dotU = hx * cam.ux + hy * cam.uy;
      return Hc - F * (dotU / (dotF || 1e-6));
    }

    /* ---------- 绘制辅助 ---------- */
    function quad(pa, pb, pc, pd, fill) {
      if (!pa || !pb || !pc || !pd) return;
      ctx.beginPath();
      ctx.moveTo(pa.x, pa.y); ctx.lineTo(pb.x, pb.y); ctx.lineTo(pc.x, pc.y); ctx.lineTo(pd.x, pd.y);
      ctx.closePath(); ctx.fillStyle = fill; ctx.fill();
    }

    function strip(s0, s1, half, step, z, fill) {
      if (s1 <= s0) return;
      var prev = null;
      for (var d = s0; d <= s1 + 1e-6; d += step) {
        var p = at(Math.min(d, s1)), nx = -p.dy, ny = p.dx;
        var A = proj(p.x + nx * half, p.y + ny * half, z);
        var B = proj(p.x - nx * half, p.y - ny * half, z);
        if (prev) quad(prev.A, A, B, prev.B, fill);
        prev = { A: A, B: B };
      }
    }

    function offsetLine(offset, half, s0, s1, z, fill, dashOn, dashOff) {
      var period = (dashOn || 0) + (dashOff || 0);
      for (var d = s0; d < s1; d += 1) {
        if (period) { var ph = ((d - s0) % period + period) % period; if (ph >= dashOn) continue; }
        var p = at(d), p2 = at(d + 1), nx = -p.dy, ny = p.dx;
        var ox = p.x + nx * offset, oy = p.y + ny * offset;
        var ox2 = p2.x + nx * offset, oy2 = p2.y + ny * offset;
        var A = proj(ox + nx * half, oy + ny * half, z);
        var B = proj(ox - nx * half, oy - ny * half, z);
        var A2 = proj(ox2 + nx * half, oy2 + ny * half, z);
        var B2 = proj(ox2 - nx * half, oy2 - ny * half, z);
        quad(A, A2, B2, B, fill);
      }
    }

    function shade(c, k) {
      return 'rgb(' + Math.round(c[0] * k) + ',' + Math.round(c[1] * k) + ',' + Math.round(c[2] * k) + ')';
    }

    /* ---------- 场景元素 ---------- */
    var TONE = { warm: [226, 205, 178], plain: [205, 214, 224], brick: [203, 164, 150] };
    var BLD = (SCENE.buildings || []).map(function (b) {
      var r = b.rect;
      return {
        x0: r[0], y0: r[1], x1: r[2], y1: r[3],
        h: (b.floors || 2) * 3.3 + 1.2,
        cx: (r[0] + r[2]) / 2, cy: (r[1] + r[3]) / 2,
        tone: TONE[b.tone] || TONE.plain
      };
    });

    function drawSky(hz) {
      var g = ctx.createLinearGradient(0, 0, 0, Math.max(1, hz));
      g.addColorStop(0, '#b9d2ea'); g.addColorStop(0.55, '#d9e7f5'); g.addColorStop(1, '#f2f7fb');
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, Math.max(0, hz));
      var g2 = ctx.createLinearGradient(0, hz, 0, H);
      g2.addColorStop(0, '#f1f4f0'); g2.addColorStop(0.18, '#dfe7dd'); g2.addColorStop(1, '#b9c9bd');
      ctx.fillStyle = g2; ctx.fillRect(0, Math.max(0, hz), W, H - Math.max(0, hz));
    }

    function drawWater() {
      (SCENE.water || []).forEach(function (w) {
        var sp = [], ok = true;
        for (var i = 0; i < w.pts.length; i++) {
          var q = proj(w.pts[i][0], w.pts[i][1], 0.02);
          if (!q) { ok = false; break; }
          sp.push(q);
        }
        if (!ok || sp.length < 3) return;
        ctx.beginPath(); ctx.moveTo(sp[0].x, sp[0].y);
        for (var j = 1; j < sp.length; j++) ctx.lineTo(sp[j].x, sp[j].y);
        ctx.closePath(); ctx.fillStyle = '#a9cbe6'; ctx.fill();
      });
    }

    function drawBuildings(carX, carY) {
      var list = BLD.filter(function (b) { return Math.hypot(b.cx - carX, b.cy - carY) < 155; })
        .sort(function (a, b) { return Math.hypot(b.cx - carX, b.cy - carY) - Math.hypot(a.cx - carX, a.cy - carY); });
      for (var k = 0; k < list.length; k++) {
        var b = list[k], h = b.h;
        var c = [
          [b.x0, b.y0, 0], [b.x1, b.y0, 0], [b.x1, b.y1, 0], [b.x0, b.y1, 0],
          [b.x0, b.y0, h], [b.x1, b.y0, h], [b.x1, b.y1, h], [b.x0, b.y1, h]
        ];
        var P = c.map(function (q) { return proj(q[0], q[1], q[2]); });
        var midx = b.cx, midy = b.cy, midz = h / 2;
        var toEye = [cam.ex - midx, cam.ey - midy, cam.ez - midz];
        var tl = Math.hypot(toEye[0], toEye[1], toEye[2]) || 1;
        toEye = [toEye[0] / tl, toEye[1] / tl, toEye[2] / tl];
        var walls = [
          { n: [0, -1, 0], p: [P[0], P[1], P[5], P[4]] },
          { n: [0, 1, 0], p: [P[2], P[3], P[7], P[6]] },
          { n: [1, 0, 0], p: [P[1], P[2], P[6], P[5]] },
          { n: [-1, 0, 0], p: [P[3], P[0], P[4], P[7]] }
        ];
        for (var w = 0; w < 4; w++) {
          var wall = walls[w];
          var d = wall.n[0] * toEye[0] + wall.n[1] * toEye[1];
          if (d <= 0) continue;
          quad(wall.p[0], wall.p[1], wall.p[2], wall.p[3], shade(b.tone, 0.74 + 0.26 * d));
        }
        quad(P[4], P[5], P[6], P[7], shade(b.tone, 1.12));
        ctx.strokeStyle = 'rgba(40,60,90,.10)'; ctx.lineWidth = 1;
        if (P[4] && P[5] && P[6] && P[7]) {
          ctx.beginPath(); ctx.moveTo(P[4].x, P[4].y); ctx.lineTo(P[5].x, P[5].y);
          ctx.lineTo(P[6].x, P[6].y); ctx.lineTo(P[7].x, P[7].y); ctx.closePath(); ctx.stroke();
        }
      }
    }

    function drawTrees(carX, carY) {
      var list = (SCENE.trees || []).map(function (t) { return { x: t[0], y: t[1], h: t[2] * 1.9 }; })
        .filter(function (t) { var d = Math.hypot(t.x - carX, t.y - carY); return d > 4 && d < 110; })
        .sort(function (a, b) { return Math.hypot(b.x - carX, b.y - carY) - Math.hypot(a.x - carX, a.y - carY); });
      for (var i = 0; i < list.length; i++) {
        var t = list[i], base = proj(t.x, t.y, 0), top = proj(t.x, t.y, t.h);
        if (!base || !top) continue;
        var r = Math.max(2, F * 1.9 / base.z);
        ctx.fillStyle = 'rgba(70,100,80,.35)';
        ctx.beginPath(); ctx.ellipse(base.x, base.y, r * 1.15, r * 0.42, 0, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = '#5b8a63';
        ctx.beginPath(); ctx.arc(top.x, top.y, r, 0, Math.PI * 2); ctx.fill();
        ctx.fillStyle = 'rgba(140,190,140,.45)';
        ctx.beginPath(); ctx.arc(top.x - r * 0.28, top.y - r * 0.3, r * 0.55, 0, Math.PI * 2); ctx.fill();
      }
    }

    /* ---------- 自身车辆：按实车（橙黑双色敞篷接驳车）建模 ---------- */
    var CAR_COL = {
      orange: [236, 112, 38], orangeDeep: [206, 88, 26], orangeHi: [248, 136, 62],
      black: [33, 37, 41], blackSoft: [48, 53, 59], dark: [23, 26, 29],
      steel: [150, 157, 164], hub: [176, 182, 189], seat: [50, 55, 61], seatTop: [72, 78, 86],
      red: [232, 64, 60], lamp: [255, 238, 196], glass: [176, 210, 236], white: [240, 243, 246]
    };
    var LIGHT = (function () { var x = -0.28, y = 0.34, z = 0.90, l = Math.hypot(x, y, z); return [x / l, y / l, z / l]; })();

    function drawOwnCar(cx0, cy0, yaw) {
      var fx = Math.cos(yaw), fy = Math.sin(yaw), lx = -fy, ly = fx;
      var CS = 1.12;
      function toW(a, l, z) { a *= CS; l *= CS; z *= CS; return { x: cx0 + fx * a + lx * l, y: cy0 + fy * a + ly * l, z: z }; }
      var faces = [];

      function add(pts, col, opt) {
        opt = opt || {};
        var wp = pts.map(function (q) { return toW(q[0], q[1], q[2]); });
        var ux = wp[1].x - wp[0].x, uy = wp[1].y - wp[0].y, uz = wp[1].z - wp[0].z;
        var vx = wp[2].x - wp[0].x, vy = wp[2].y - wp[0].y, vz = wp[2].z - wp[0].z;
        var nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        var nl = Math.hypot(nx, ny, nz) || 1; nx /= nl; ny /= nl; nz /= nl;
        var cx = 0, cy = 0, cz = 0;
        for (var i = 0; i < wp.length; i++) { cx += wp[i].x; cy += wp[i].y; cz += wp[i].z; }
        cx /= wp.length; cy /= wp.length; cz /= wp.length;
        var ex = cam.ex - cx, ey = cam.ey - cy, ez = cam.ez - cz;
        var el = Math.hypot(ex, ey, ez) || 1; ex /= el; ey /= el; ez /= el;
        var faceDot = nx * ex + ny * ey + nz * ez;
        if (opt.ds) { if (faceDot < 0) { nx = -nx; ny = -ny; nz = -nz; } }
        else if (faceDot <= 0.001) return;
        var lit = 0.78 + 0.34 * Math.max(0, nx * LIGHT[0] + ny * LIGHT[1] + nz * LIGHT[2]);
        if (opt.glow) lit = 1;
        var sp = [], zsum = 0, ok = true;
        for (var j = 0; j < wp.length; j++) {
          var q = proj(wp[j].x, wp[j].y, wp[j].z);
          if (!q) { ok = false; break; }
          sp.push(q); zsum += q.z;
        }
        if (!ok) return;
        var r = Math.min(255, Math.round(col[0] * lit)), g = Math.min(255, Math.round(col[1] * lit)), b = Math.min(255, Math.round(col[2] * lit));
        faces.push({ sp: sp, depth: zsum / sp.length - (opt.bias || 0), fill: 'rgb(' + r + ',' + g + ',' + b + ')', alpha: opt.alpha || 1 });
      }

      function box(a0, a1, l0, l1, z0, z1, col, opt) {
        opt = opt || {};
        var s = opt.sides || {};
        add([[a0, l1, z0], [a0, l1, z1], [a1, l1, z1], [a1, l1, z0]], s.left || col);
        add([[a0, l0, z0], [a1, l0, z0], [a1, l0, z1], [a0, l0, z1]], s.right || col);
        add([[a1, l0, z0], [a1, l1, z0], [a1, l1, z1], [a1, l0, z1]], s.front || col);
        add([[a0, l1, z0], [a0, l0, z0], [a0, l0, z1], [a0, l1, z1]], s.rear || col);
        add([[a0, l0, z1], [a1, l0, z1], [a1, l1, z1], [a0, l1, z1]], s.top || col);
        if (!opt.noBottom) add([[a0, l1, z0], [a1, l1, z0], [a1, l0, z0], [a0, l0, z0]], s.bottom || col);
      }

      function wheel(ax, side, r, halfW, zc) {
        var cy = side * 0.68, l0 = cy - halfW, l1 = cy + halfW, seg = 12, ring = [];
        for (var i = 0; i < seg; i++) {
          var th = Math.PI * 2 * i / seg;
          ring.push([ax + r * Math.cos(th), zc + r * Math.sin(th)]);
        }
        for (var k = 0; k < seg; k++) {
          var P = ring[k], Q = ring[(k + 1) % seg];
          add([[P[0], l0, P[1]], [P[0], l1, P[1]], [Q[0], l1, Q[1]], [Q[0], l0, Q[1]]], CAR_COL.dark);
        }
        var outer = side > 0 ? l1 : l0, disc = [], hub = [], cap = [];
        for (var m = 0; m < seg; m++) {
          var a = Math.PI * 2 * m / seg, ca = Math.cos(a), sa = Math.sin(a);
          disc.push([ax + r * 0.96 * ca, outer + side * 0.004, zc + r * 0.96 * sa]);
          hub.push([ax + r * 0.56 * ca, outer + side * 0.010, zc + r * 0.56 * sa]);
          cap.push([ax + r * 0.20 * ca, outer + side * 0.016, zc + r * 0.20 * sa]);
        }
        add(disc, [26, 29, 32], { ds: true });
        add(hub, CAR_COL.hub, { ds: true, bias: 0.02 });
        add(cap, CAR_COL.dark, { ds: true, bias: 0.04 });
      }

      /* 地面阴影（先画） */
      var c0 = proj(cx0, cy0, 0), sl = proj(cx0 + lx * 1.05, cy0 + ly * 1.05, 0), sr = proj(cx0 - lx * 1.05, cy0 - ly * 1.05, 0),
        sf = proj(cx0 + fx * 1.95, cy0 + fy * 1.95, 0), sb = proj(cx0 - fx * 1.95, cy0 - fy * 1.95, 0);
      if (c0 && sl && sr && sf && sb) {
        var rx = Math.abs(sl.x - sr.x) / 2, ry = Math.abs(sb.y - sf.y) / 2;
        ctx.fillStyle = 'rgba(22,34,52,.30)';
        ctx.beginPath(); ctx.ellipse(c0.x, (sf.y + sb.y) / 2, Math.max(rx * 1.18, 8), Math.max(ry * 0.95, 10), 0, 0, Math.PI * 2); ctx.fill();
      }

      /* 车轮（后轴 -1.02 / 前轴 +1.02，轮径 0.66 m） */
      wheel(-1.02, -1, 0.33, 0.10, 0.33);
      wheel(-1.02, 1, 0.33, 0.10, 0.33);
      wheel(1.02, -1, 0.33, 0.10, 0.33);
      wheel(1.02, 1, 0.33, 0.10, 0.33);

      /* 底盘与橙色车身（橙面 + 黑裙边 + 黑后杠） */
      box(-1.54, 1.46, -0.62, 0.62, 0.22, 0.42, CAR_COL.dark);
      box(-1.60, 1.50, -0.67, 0.67, 0.26, 0.44, CAR_COL.black, { sides: { top: CAR_COL.blackSoft } });
      box(-1.50, 1.42, -0.70, 0.70, 0.42, 0.84, CAR_COL.orange, { sides: { top: CAR_COL.orangeDeep } });
      box(-1.50, -1.22, -0.68, 0.68, 0.84, 0.88, CAR_COL.blackSoft);
      box(0.86, 1.36, -0.62, 0.62, 0.84, 1.02, CAR_COL.orangeHi, { sides: { front: CAR_COL.orange } });
      add([[1.445, 0.52, 0.62], [1.445, 0.34, 0.62], [1.445, 0.34, 0.73], [1.445, 0.52, 0.73]], CAR_COL.lamp, { ds: true, glow: true });
      add([[1.445, -0.52, 0.62], [1.445, -0.34, 0.62], [1.445, -0.34, 0.73], [1.445, -0.52, 0.73]], CAR_COL.lamp, { ds: true, glow: true });
      add([[-1.512, 0.58, 0.62], [-1.512, 0.38, 0.62], [-1.512, 0.38, 0.73], [-1.512, 0.58, 0.73]], CAR_COL.red, { ds: true, glow: true });
      add([[-1.512, -0.38, 0.62], [-1.512, -0.58, 0.62], [-1.512, -0.58, 0.73], [-1.512, -0.38, 0.73]], CAR_COL.red, { ds: true, glow: true });
      add([[-1.514, 0.16, 0.50], [-1.514, -0.16, 0.50], [-1.514, -0.16, 0.585], [-1.514, 0.16, 0.585]], CAR_COL.white, { ds: true });

      /* 黑色轮眉 */
      box(-1.36, -0.66, 0.64, 0.80, 0.50, 0.66, CAR_COL.black, { sides: { top: CAR_COL.blackSoft } });
      box(-1.36, -0.66, -0.80, -0.64, 0.50, 0.66, CAR_COL.black, { sides: { top: CAR_COL.blackSoft } });
      box(0.64, 1.34, 0.64, 0.80, 0.50, 0.66, CAR_COL.black, { sides: { top: CAR_COL.blackSoft } });
      box(0.64, 1.34, -0.80, -0.64, 0.50, 0.66, CAR_COL.black, { sides: { top: CAR_COL.blackSoft } });

      /* 车厢地板与座椅 */
      box(-1.02, 0.84, -0.56, 0.56, 0.84, 0.86, CAR_COL.blackSoft);
      box(-0.04, 0.52, -0.53, 0.53, 0.86, 0.98, CAR_COL.seat, { sides: { top: CAR_COL.seatTop } });
      box(-0.16, -0.05, -0.54, 0.54, 0.98, 1.46, CAR_COL.seat, { sides: { top: CAR_COL.seatTop, rear: CAR_COL.blackSoft } });
      box(-1.00, -0.60, -0.52, 0.52, 0.86, 0.97, CAR_COL.seat, { sides: { top: CAR_COL.seatTop } });
      box(-1.09, -1.00, -0.53, 0.53, 0.97, 1.34, CAR_COL.seat, { sides: { top: CAR_COL.seatTop, rear: CAR_COL.blackSoft } });
      box(0.56, 0.84, -0.55, 0.55, 0.96, 1.10, CAR_COL.blackSoft);
      box(-1.46, -1.08, -0.46, 0.20, 0.90, 1.19, CAR_COL.black, { sides: { top: CAR_COL.blackSoft } });

      /* 挡风玻璃 */
      add([[0.80, 0.56, 0.98], [0.80, -0.56, 0.98], [0.70, -0.56, 1.92], [0.70, 0.56, 1.92]], CAR_COL.glass, { ds: true, alpha: 0.42 });
      box(0.72, 0.80, -0.58, -0.55, 0.98, 1.92, CAR_COL.black);
      box(0.72, 0.80, 0.55, 0.58, 0.98, 1.92, CAR_COL.black);

      /* 车顶棚与四根立柱 */
      box(-1.16, 0.84, -0.66, 0.66, 1.93, 2.02, CAR_COL.black, { sides: { top: [42, 47, 52], front: CAR_COL.blackSoft } });
      box(0.70, 0.77, 0.56, 0.63, 0.90, 1.93, CAR_COL.black);
      box(0.70, 0.77, -0.63, -0.56, 0.90, 1.93, CAR_COL.black);
      box(-1.12, -1.05, 0.55, 0.62, 0.90, 1.93, CAR_COL.black);
      box(-1.12, -1.05, -0.62, -0.55, 0.90, 1.93, CAR_COL.black);
      box(-1.14, -1.08, -0.60, 0.60, 1.38, 1.44, CAR_COL.black, { sides: { top: CAR_COL.blackSoft } });
      box(0.70, 0.78, 0.70, 0.84, 1.26, 1.38, CAR_COL.black);
      box(0.70, 0.78, -0.84, -0.70, 1.26, 1.38, CAR_COL.black);

      faces.sort(function (a, b) { return b.depth - a.depth; });
      for (var i = 0; i < faces.length; i++) {
        var f = faces[i];
        ctx.globalAlpha = f.alpha;
        ctx.beginPath();
        ctx.moveTo(f.sp[0].x, f.sp[0].y);
        for (var j = 1; j < f.sp.length; j++) ctx.lineTo(f.sp[j].x, f.sp[j].y);
        ctx.closePath();
        ctx.fillStyle = f.fill; ctx.fill();
        ctx.globalAlpha = 1;
      }
    }

    /* ---------- 数据与状态 ---------- */
    var visible = false, running = false, raf = 0, lastT = 0;
    var hasRoute = false;          // 是否拿着已规划路线（而不是退回校园环线底图）
    var poseTarget = null;         // 最新收到的有效位姿
    var curPose = null;            // 屏幕显示用的平滑位姿
    var holdS = 0;                 // 无位姿时相机停留的路径里程
    var sCar = 0;
    var info = {
      hasPose: false, hasRoute: false, dir: 'straight', remain: null, total: 0,
      done: 0, ratio: 0, nextDist: null, roadName: '校园环线', action: '等待定位',
      maneuver: ''
    };

    function setData(d) {
      d = d || {};
      var path = (d.path && d.path.length >= 2) ? d.path : null;
      var usePath = !!path;
      var src = usePath ? path : ROUTE;
      var sig;
      if (usePath) {
        var a = path[0], b = path[path.length - 1], m = path[path.length >> 1];
        sig = 'p' + path.length + '|' + a[0].toFixed(1) + ',' + a[1].toFixed(1) + '|' +
          m[0].toFixed(1) + ',' + m[1].toFixed(1) + '|' + b[0].toFixed(1) + ',' + b[1].toFixed(1);
      } else {
        sig = 'r' + ROUTE.length;
      }
      if (sig !== geo.sig) {
        buildGeo(src, sig);
        if (geo.n > 1) holdS = Math.max(0, Math.min(geo.total, holdS));
        if (curPose && geo.n > 1) {
          var nr = nearestS(curPose.x, curPose.y);
          if (nr.dist > 16) curPose = null;     // 换了路线且车不在新线附近：不把车硬拽到线上
        }
      }
      hasRoute = usePath;
      var p = d.pose;
      poseTarget = (p && isFinite(p.x) && isFinite(p.y)) ? { x: +p.x, y: +p.y, yaw: +p.yaw || 0 } : null;
      if (!poseTarget) {
        curPose = null;
      } else if (!curPose) {
        // 第一帧位姿就位后立刻同步，HUD 不必等下一次 rAF
        curPose = { x: poseTarget.x, y: poseTarget.y, yaw: poseTarget.yaw };
        if (geo.n > 1) { sCar = nearestS(curPose.x, curPose.y).s; holdS = sCar; }
      }
      computeInfo();
      return info;
    }

    function computeInfo() {
      var out = info;
      out.hasPose = !!curPose;
      out.hasRoute = hasRoute;
      out.total = geo.total;
      out.remain = null; out.done = 0; out.ratio = 0;
      out.nextDist = null; out.maneuver = '';
      out.dir = 'straight';

      if (geo.n < 2) {
        out.roadName = '校园环线'; out.action = '等待路线规划';
        return out;
      }

      if (!curPose) {
        out.roadName = hasRoute ? '校园接驳路线' : '校园环线';
        out.action = '等待定位';
        return out;
      }

      var s = sCar;
      out.remain = Math.max(0, geo.total - s);
      out.done = Math.min(geo.total, s);
      out.ratio = geo.total > 0 ? out.done / geo.total : 0;

      var delta = angDiff(headingAt(s + 28), headingAt(s + 6));
      out.dir = delta > 0.38 ? 'left' : (delta < -0.38 ? 'right' : 'straight');
      out.maneuver = out.dir === 'left' ? '前方左转' : out.dir === 'right' ? '前方右转' : '继续前行';

      if (hasRoute) {
        out.roadName = '校园接驳路线';
        out.action = out.remain <= 15 ? '即将到达终点' : out.maneuver;
        out.nextDist = out.remain;
      } else {
        // 校园环线底图：大数字显示「距下一途经点」
        var ratio = geo.total > 0 ? (geo.closed ? (s / geo.total) % 1 : out.ratio) : 0;
        var next = null;
        for (var i = 0; i < POIS.length; i++) {
          if (POIS[i].k > ratio + 1e-4) { next = POIS[i]; break; }
        }
        var targetK = next ? next.k : (POIS[0].k + 1);
        out.nextDist = Math.max(0, (targetK - ratio) * geo.total);
        out.roadName = next ? next.name + (next.k >= 1 ? '' : ' 路口') : POIS[0].name + ' 路口';
        out.action = out.dir === 'left' ? '前方左转' : out.dir === 'right' ? '前方右转' : '沿校园环线前行';
      }
      return out;
    }

    function setVisible(v) {
      v = !!v;
      if (v === visible) {
        if (v) { resize(); if (!running) start(); }
        return;
      }
      visible = v;
      if (visible) { resize(); start(); } else stop();
    }

    function start() {
      if (running) return;
      running = true; lastT = 0;
      raf = global.requestAnimationFrame(frame);
    }

    function stop() {
      running = false;
      if (raf) global.cancelAnimationFrame(raf);
      raf = 0;
    }

    function update(dt) {
      if (poseTarget) {
        if (!curPose) {
          curPose = { x: poseTarget.x, y: poseTarget.y, yaw: poseTarget.yaw };
        } else {
          var jump = Math.hypot(poseTarget.x - curPose.x, poseTarget.y - curPose.y);
          if (jump > 9) {
            curPose = { x: poseTarget.x, y: poseTarget.y, yaw: poseTarget.yaw };
          } else {
            var k = Math.min(1, dt * 14);
            curPose.x += (poseTarget.x - curPose.x) * k;
            curPose.y += (poseTarget.y - curPose.y) * k;
            var dy = angDiff(poseTarget.yaw, curPose.yaw);
            curPose.yaw += dy * Math.min(1, dt * 10);
          }
        }
        if (geo.n > 1) {
          sCar = nearestS(curPose.x, curPose.y).s;
          holdS = sCar;
        }
      }
    }

    function draw() {
      if (!geo.n || !W || !H) return;
      var anchor, cx, cy, cyaw;
      if (curPose) {
        cx = curPose.x; cy = curPose.y; cyaw = curPose.yaw; anchor = sCar;
      } else {
        var h = at(holdS);
        if (!h) return;
        cx = h.x; cy = h.y; cyaw = Math.atan2(h.dy, h.dx); anchor = holdS;
      }

      buildCam(cx, cy, cyaw);
      var hz = horizonY();

      drawSky(hz);
      drawWater();

      var g = geo;
      var from = anchor - 10, to = anchor + 95;
      if (!g.closed) { from = Math.max(0, from); to = Math.min(g.total, to); }
      strip(from, to, 6.4, 1.5, 0, '#7b8592');
      offsetLine(5.95, 0.14, from + 2, to - 5, 0.01, 'rgba(245,248,252,.92)', 0, 0);
      offsetLine(-5.95, 0.14, from + 2, to - 5, 0.01, 'rgba(245,248,252,.92)', 0, 0);
      offsetLine(4.55, 0.11, from + 2, to - 5, 0.01, 'rgba(245,248,252,.75)', 4, 5);
      offsetLine(-4.55, 0.11, from + 2, to - 5, 0.01, 'rgba(245,248,252,.75)', 4, 5);

      if (hasRoute) {
        var b0 = anchor - 4, b1 = anchor + 72;
        if (!g.closed) { b0 = Math.max(0, b0); b1 = Math.min(g.total, b1); }
        strip(b0, b1, 2.95, 1.2, 0.02, '#2f8cff');
        for (var d = Math.ceil((anchor + 6) / 14) * 14; d < Math.min(anchor + 68, g.closed ? Infinity : g.total); d += 14) {
          var q = at(d), nx = -q.dy, ny = q.dx;
          var a1 = proj(q.x + nx * 1.3, q.y + ny * 1.3, 0.03), a2 = proj(q.x - nx * 1.3, q.y - ny * 1.3, 0.03),
            a3 = proj(q.x + q.dx * 2.2, q.y + q.dy * 2.2, 0.03);
          if (a1 && a2 && a3) {
            ctx.beginPath(); ctx.moveTo(a1.x, a1.y); ctx.lineTo(a3.x, a3.y); ctx.lineTo(a2.x, a2.y);
            ctx.closePath(); ctx.fillStyle = 'rgba(255,255,255,.55)'; ctx.fill();
          }
        }
      }

      drawBuildings(cx, cy);
      drawTrees(cx, cy);
      if (curPose) drawOwnCar(curPose.x, curPose.y, curPose.yaw);
    }

    function frame(t) {
      if (!running) return;
      if (!lastT) lastT = t;
      var dt = Math.min(0.05, (t - lastT) / 1000); lastT = t;
      update(dt);
      computeInfo();
      draw();
      raf = global.requestAnimationFrame(frame);
    }

    return {
      resize: resize,
      setVisible: setVisible,
      start: start,
      stop: stop,
      setData: setData,
      info: function () { return info; },
      resetView: function () {
        // 回到当前位置视角（仅重置平滑，不改变数据）
        if (poseTarget) curPose = { x: poseTarget.x, y: poseTarget.y, yaw: poseTarget.yaw };
        holdS = curPose && geo.n > 1 ? nearestS(curPose.x, curPose.y).s : 0;
        resize();
      }
    };
  }

  global.Nav3D = { create: create };
})(window);
