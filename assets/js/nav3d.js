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
      buildLamps();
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

    /* 场景元素 */
    var lamps = [];

    function buildLamps() {
      lamps = [];
      if (geo.n < 2) return;
      var s1 = geo.total;
      var i = 0;
      for (var d = 5; d < s1 - 3; d += 27, i++) {
        var p = at(d);
        if (!p) continue;
        var nx = -p.dy, ny = p.dx, side = (i % 2) ? 1 : -1;
        lamps.push({
          x: p.x + nx * side * 7.55, y: p.y + ny * side * 7.55,
          ix: -nx * side, iy: -ny * side
        });
      }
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
    var BLD = (SCENE.buildings || []).map(function (b, bi) {
      var r = b.rect;
      return {
        x0: r[0], y0: r[1], x1: r[2], y1: r[3],
        floors: Math.max(1, Math.round(b.floors || 2)),
        h: (b.floors || 2) * 3.3 + 1.2,
        cx: (r[0] + r[2]) / 2, cy: (r[1] + r[3]) / 2,
        tone: TONE[b.tone] || TONE.plain,
        seed: bi * 17 + 3
      };
    });

    /* ---------- 精灵缓存（树 / 树影 / 云），避免每帧创建渐变 ---------- */
    var sprites = null, shadowSpr = null, cloudSpr = null;
    var TREE_PAL = [
      { dark: [44, 82, 50], mid: [[63, 111, 68], [74, 124, 76], [54, 100, 61]], light: [[122, 170, 104], [146, 190, 118], [176, 206, 142]] },
      { dark: [52, 82, 42], mid: [[82, 121, 61], [98, 138, 71], [70, 108, 52]], light: [[150, 185, 106], [177, 205, 128], [201, 220, 152]] },
      { dark: [40, 76, 48], mid: [[57, 101, 62], [68, 116, 69], [49, 91, 56]], light: [[112, 160, 96], [136, 180, 111], [164, 197, 133]] }
    ];

    function rng(seed) {
      var s = (seed >>> 0) || 1;
      return function () { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
    }
    function mixc(a, b, t) {
      return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t];
    }
    function rgba(c, a) {
      return 'rgba(' + Math.round(c[0]) + ',' + Math.round(c[1]) + ',' + Math.round(c[2]) + ',' + (a == null ? 1 : a) + ')';
    }

    /* 树：384×480 精灵。树干（渐细 + 树皮纹 + 分枝） + 三层团簇树冠 + 叶片点彩，
       不是单圆球；3 个变体（深绿阔叶 / 偏黄绿 / 高窄冠）配合点位抖动避免克隆感。 */
    function makeTreeSprite(v) {
      var SW = 384, SH = 480;
      var c = document.createElement('canvas'); c.width = SW; c.height = SH;
      var x = c.getContext('2d');
      var rand = rng(101 + v * 733);
      var pal = TREE_PAL[v];
      var GY = 472, cx = SW / 2;
      var ppm = SW / (3.4 * 2.32);          // 3.4 m 树冠映射到 2.32R 宽
      var RB = 3.4 * ppm;
      var rx = RB * (v === 2 ? 0.84 : (v === 1 ? 1.02 : 0.99));
      var ry = RB * (v === 2 ? 1.08 : (v === 1 ? 0.90 : 1.0));
      var cyC = v === 2 ? 190 : (v === 1 ? 204 : 198);
      var lean = v === 1 ? -5 : (v === 2 ? 3 : 0);

      // 树干
      var baseHalf = 0.30 * ppm, topHalf = 0.16 * ppm;
      var trunkTop = cyC + ry * 0.42;
      var midX = cx + lean * 0.35;
      x.beginPath();
      x.moveTo(cx - baseHalf, GY);
      x.quadraticCurveTo(midX - baseHalf * 0.72, (GY + trunkTop) * 0.55, cx - topHalf + lean, trunkTop);
      x.lineTo(cx + topHalf + lean, trunkTop);
      x.quadraticCurveTo(midX + baseHalf * 0.72, (GY + trunkTop) * 0.55, cx + baseHalf, GY);
      x.closePath();
      var tg = x.createLinearGradient(cx - baseHalf, 0, cx + baseHalf, 0);
      tg.addColorStop(0, '#8a6d4d'); tg.addColorStop(0.4, '#6f573d'); tg.addColorStop(1, '#453427');
      x.fillStyle = tg; x.fill();
      x.fillStyle = 'rgba(52,40,29,.55)';
      x.beginPath(); x.ellipse(cx, GY, baseHalf * 1.25, 4, 0, 0, 6.2832); x.fill();
      x.strokeStyle = 'rgba(48,36,26,.35)'; x.lineWidth = 1.4;
      for (var k = 0; k < 5; k++) {
        var sx = cx - baseHalf * 0.7 + rand() * baseHalf * 1.4;
        x.beginPath(); x.moveTo(sx, GY - 8 - rand() * 20);
        x.lineTo(sx + (rand() - 0.5) * 5, GY - 70 - rand() * 80); x.stroke();
      }

      function limb(x0, y0, x1, y1, w0, w1) {
        var dx = x1 - x0, dy = y1 - y0, L = Math.hypot(dx, dy) || 1, nx = -dy / L, ny = dx / L;
        x.beginPath();
        x.moveTo(x0 + nx * w0, y0 + ny * w0); x.lineTo(x1 + nx * w1, y1 + ny * w1);
        x.lineTo(x1 - nx * w1, y1 - ny * w1); x.lineTo(x0 - nx * w0, y0 - ny * w0);
        x.closePath(); x.fillStyle = '#5a4631'; x.fill();
      }
      var by0 = GY - 96;
      limb(cx + lean * 0.2 - 4, by0, cx - rx * 0.52, by0 - ry * 0.5, 6, 2);
      limb(cx + lean * 0.2 + 4, by0 - 6, cx + rx * 0.5, by0 - ry * 0.46, 5.5, 2);
      limb(cx + lean * 0.2, by0 - 4, cx + rx * 0.08, by0 - ry * 0.62, 5, 1.6);

      function mkRing(n, rad, kr, bx, by, phase) {
        var arr = [];
        for (var i = 0; i < n; i++) {
          var ang = phase + (i / n) * 6.2832 + (rand() - 0.5) * 0.55;
          var dd = rad * (0.86 + rand() * 0.28);
          arr.push({ u: Math.cos(ang) * dd + bx, v: Math.sin(ang) * dd * 0.94 + by, k: kr * (0.86 + rand() * 0.28) });
        }
        return arr;
      }
      var backB = mkRing(7, 0.46, 0.50, 0.02, 0.06, 0.4);
      var edgeB = mkRing(9, 0.62, 0.24, 0.0, 0.02, 0.9);
      var midB = mkRing(8, 0.36, 0.45, 0.0, 0.0, 0.1);
      var frontB = mkRing(5, 0.31, 0.34, -0.17, -0.19, 0.6);

      function blob(x0, y0, r, c1, c2, c3) {
        var g = x.createRadialGradient(x0 - r * 0.34, y0 - r * 0.38, r * 0.06, x0, y0, r);
        g.addColorStop(0, c1); g.addColorStop(0.52, c2); g.addColorStop(1, c3);
        x.fillStyle = g; x.beginPath(); x.arc(x0, y0, r, 0, 6.2832); x.fill();
      }
      var i2, b, br, bx, by, m, mr, mx, my, mc, f, fr, fx2, fy2, fc, lc;
      for (i2 = 0; i2 < backB.length; i2++) {
        b = backB[i2]; br = b.k * RB; bx = cx + b.u * rx; by = cyC + b.v * ry;
        blob(bx, by, br, rgba(mixc(pal.dark, pal.mid[0], .35)), rgba(mixc(pal.dark, pal.mid[0], .12)), rgba(pal.dark, .98));
      }
      for (i2 = 0; i2 < 4; i2++) {
        var ang2 = 1.2 + i2 * 1.45;
        blob(cx + Math.cos(ang2) * rx * 0.3, cyC + 0.14 * ry + Math.sin(ang2) * ry * 0.28, RB * 0.4,
          rgba(pal.dark), rgba(pal.dark), rgba(mixc(pal.dark, [0, 0, 0], .15)));
      }
      for (i2 = 0; i2 < edgeB.length; i2++) {
        var eb = edgeB[i2], er = eb.k * RB, exb = cx + eb.u * rx, eyb = cyC + eb.v * ry;
        var ec = i2 % 2 ? pal.dark : mixc(pal.dark, pal.mid[1], .45);
        blob(exb, eyb, er, rgba(mixc(ec, pal.mid[1], .35)), rgba(ec), rgba(mixc(ec, [0, 0, 0], .12), .96));
      }
      for (i2 = 0; i2 < midB.length; i2++) {
        m = midB[i2]; mr = m.k * RB; mx = cx + m.u * rx; my = cyC + m.v * ry;
        mc = pal.mid[i2 % pal.mid.length];
        blob(mx, my, mr, rgba(mixc(mc, pal.light[0], .55)), rgba(mc), rgba(mixc(mc, pal.dark, .55)));
      }
      for (i2 = 0; i2 < frontB.length; i2++) {
        f = frontB[i2]; fr = f.k * RB; fx2 = cx + f.u * rx; fy2 = cyC + f.v * ry;
        fc = pal.mid[(i2 + 1) % pal.mid.length]; lc = pal.light[i2 % pal.light.length];
        blob(fx2, fy2, fr, rgba(lc, .95), rgba(mixc(fc, lc, .55)), rgba(mixc(fc, pal.dark, .35), .9));
      }
      // 叶片点彩，破掉「光滑球」感
      var allB = midB.concat(frontB);
      for (var t = 0; t < 170; t++) {
        var bb = allB[Math.floor(rand() * allB.length)];
        var ta = rand() * 6.2832, td = Math.sqrt(rand()) * bb.k * RB * 0.92;
        var px = cx + bb.u * rx + Math.cos(ta) * td, py = cyC + bb.v * ry + Math.sin(ta) * td * 0.95;
        var lightDot = rand() < 0.62;
        var dc = lightDot ? pal.light[Math.floor(rand() * pal.light.length)] : pal.dark;
        x.fillStyle = rgba(dc, lightDot ? 0.16 + rand() * 0.2 : 0.12 + rand() * 0.16);
        x.beginPath(); x.arc(px, py, 1.3 + rand() * 2.7, 0, 6.2832); x.fill();
      }
      return c;
    }

    function makeShadowSprite() {
      var c = document.createElement('canvas'); c.width = 160; c.height = 80;
      var x = c.getContext('2d'), g = x.createRadialGradient(0, 0, 2, 0, 0, 74);
      g.addColorStop(0, 'rgba(20,36,26,.46)'); g.addColorStop(0.55, 'rgba(20,36,26,.28)'); g.addColorStop(1, 'rgba(20,36,26,0)');
      x.save(); x.translate(80, 40); x.scale(1, 0.46); x.fillStyle = g;
      x.beginPath(); x.arc(0, 0, 74, 0, 6.2832); x.fill(); x.restore();
      return c;
    }

    function makeCloudSprite() {
      var c = document.createElement('canvas'); c.width = 320; c.height = 120;
      var x = c.getContext('2d'), rand = rng(77);
      for (var i = 0; i < 9; i++) {
        var px = 50 + rand() * 220, py = 54 + (rand() - 0.5) * 30, r = 26 + rand() * 34;
        var g = x.createRadialGradient(px - r * 0.2, py - r * 0.3, 2, px, py, r);
        g.addColorStop(0, 'rgba(255,255,255,.85)'); g.addColorStop(0.55, 'rgba(248,252,255,.55)'); g.addColorStop(1, 'rgba(240,247,255,0)');
        x.fillStyle = g; x.beginPath(); x.arc(px, py, r, 0, 6.2832); x.fill();
      }
      return c;
    }

    function ensureSprites() {
      if (sprites || typeof document === 'undefined') return;
      sprites = [makeTreeSprite(0), makeTreeSprite(1), makeTreeSprite(2)];
      shadowSpr = makeShadowSprite();
      cloudSpr = makeCloudSprite();
    }

    /* ---------- 天空 / 远景 ---------- */
    function drawRidge(hz, cyaw) {
      function pass(color, seed, amp, base) {
        var sh = cyaw * 260 + seed * 131;
        ctx.fillStyle = color;
        ctx.beginPath();
        ctx.moveTo(-20, hz + 8);
        for (var x = -20; x <= W + 20; x += 12) {
          var u = x + sh;
          var h = base + amp * (0.5 + 0.5 * Math.sin(u * 0.0085 + seed)) +
            amp * 0.45 * (0.5 + 0.5 * Math.sin(u * 0.021 + seed * 2.3)) +
            amp * 0.16 * Math.sin(u * 0.052 + seed);
          ctx.lineTo(x, hz - h);
        }
        ctx.lineTo(W + 20, hz + 8);
        ctx.closePath(); ctx.fill();
      }
      pass('rgba(178,199,206,.5)', 2.1, 16, 4);
      pass('rgba(154,180,174,.5)', 5.7, 10, 2);
    }

    function drawSky(hz, cyaw) {
      hz = Math.max(40, hz);
      var g = ctx.createLinearGradient(0, 0, 0, hz);
      g.addColorStop(0, '#9dc1e6'); g.addColorStop(0.5, '#c9dff3'); g.addColorStop(1, '#eef5fa');
      ctx.fillStyle = g; ctx.fillRect(0, 0, W, hz + 2);
      // 太阳柔光（左上）
      var sg = ctx.createRadialGradient(W * 0.16, hz * 0.28, 10, W * 0.16, hz * 0.28, Math.max(W * 0.45, 260));
      sg.addColorStop(0, 'rgba(255,252,240,.55)'); sg.addColorStop(0.45, 'rgba(255,250,235,.18)'); sg.addColorStop(1, 'rgba(255,250,235,0)');
      ctx.fillStyle = sg; ctx.fillRect(0, 0, W, hz);
      ensureSprites();
      if (cloudSpr) {
        var shift = -cyaw * 110;
        var cw = Math.min(360, Math.max(200, W * 0.28)), ch = cw * 0.375;
        var spots = [[0.12, 0.22, .8], [0.55, 0.12, .62], [0.86, 0.3, .7], [0.34, 0.42, .45]];
        for (var i = 0; i < spots.length; i++) {
          var x = ((spots[i][0] * W + shift * (0.6 + i * 0.12)) % (W + cw) + (W + cw)) % (W + cw) - cw;
          ctx.globalAlpha = spots[i][2] * 0.75;
          ctx.drawImage(cloudSpr, x, hz * spots[i][1] - ch * 0.5, cw * spots[i][2] * 1.4, ch * spots[i][2] * 1.4);
        }
        ctx.globalAlpha = 1;
      }
      drawRidge(hz, cyaw);
      var g2 = ctx.createLinearGradient(0, hz, 0, H);
      g2.addColorStop(0, '#eef2ec'); g2.addColorStop(0.14, '#dfe8dc'); g2.addColorStop(0.55, '#c6d5c5'); g2.addColorStop(1, '#aebfae');
      ctx.fillStyle = g2; ctx.fillRect(0, hz, W, H - hz);
      var hzG = ctx.createLinearGradient(0, hz - 6, 0, hz + 46);
      hzG.addColorStop(0, 'rgba(238,244,246,.9)'); hzG.addColorStop(1, 'rgba(238,244,246,0)');
      ctx.fillStyle = hzG; ctx.fillRect(0, hz - 6, W, 52);
    }

    function drawWater() {
      (SCENE.water || []).forEach(function (w) {
        var sp = [], ok = true, minY = 1e9, maxY = -1e9;
        for (var i = 0; i < w.pts.length; i++) {
          var q = proj(w.pts[i][0], w.pts[i][1], 0.02);
          if (!q) { ok = false; break; }
          sp.push(q); if (q.y < minY) minY = q.y; if (q.y > maxY) maxY = q.y;
        }
        if (!ok || sp.length < 3) return;
        ctx.beginPath(); ctx.moveTo(sp[0].x, sp[0].y);
        for (var j = 1; j < sp.length; j++) ctx.lineTo(sp[j].x, sp[j].y);
        ctx.closePath();
        var g = ctx.createLinearGradient(0, minY, 0, maxY);
        g.addColorStop(0, '#b9d8ee'); g.addColorStop(0.5, '#9ec6e2'); g.addColorStop(1, '#88b6d6');
        ctx.fillStyle = g; ctx.fill();
        ctx.strokeStyle = 'rgba(240,248,252,.75)'; ctx.lineWidth = 1.6; ctx.stroke();
        ctx.save(); ctx.clip();
        for (var r = 0; r < 10; r++) {
          var yy = minY + (maxY - minY) * (r + 0.5) / 10;
          var xx = ((r * 173.3 + animT * 6) % (W + 160)) - 80;
          ctx.fillStyle = 'rgba(255,255,255,' + (0.10 + 0.06 * Math.sin(r * 1.7 + animT)).toFixed(3) + ')';
          ctx.beginPath(); ctx.ellipse(xx, yy, 26 + (r % 3) * 10, 2.2, 0, 0, 6.2832); ctx.fill();
        }
        ctx.restore();
      });
      (SCENE.islands || []).forEach(function (o) {
        var q = proj(o.cx, o.cy, 0.03);
        if (!q) return;
        var rx = F * o.rx / q.z, ry = Math.max(2, rx * 0.2);
        ctx.fillStyle = '#7fa36f'; ctx.beginPath(); ctx.ellipse(q.x, q.y, rx, ry, 0, 0, 6.2832); ctx.fill();
        ctx.strokeStyle = 'rgba(230,240,225,.6)'; ctx.lineWidth = 1.2; ctx.stroke();
        ctx.fillStyle = 'rgba(60,92,58,.35)';
        ctx.beginPath(); ctx.ellipse(q.x - rx * 0.2, q.y - ry * 0.25, rx * 0.34, ry * 0.5, 0, 0, 6.2832); ctx.fill();
      });
    }

    /* ---------- 建筑：墙面明暗、窗格、墙脚/檐口、屋顶女儿墙与设备 ---------- */
    function drawBuilding(b) {
      var h = b.h;
      // 建筑落地阴影（贴地向外扩一点，先画在墙下）
      var gs = 1.3;
      quad(proj(b.x0 - gs, b.y0 - gs, 0.003), proj(b.x1 + gs, b.y0 - gs, 0.003),
        proj(b.x1 + gs, b.y1 + gs, 0.003), proj(b.x0 - gs, b.y1 + gs, 0.003), 'rgba(28,44,36,.18)');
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
        { n: [0, -1, 0], p: [P[0], P[1], P[5], P[4]], ox: b.x0, oy: b.y0, tx: 1, ty: 0, L: b.x1 - b.x0 },
        { n: [0, 1, 0], p: [P[2], P[3], P[7], P[6]], ox: b.x1, oy: b.y1, tx: -1, ty: 0, L: b.x1 - b.x0 },
        { n: [1, 0, 0], p: [P[1], P[2], P[6], P[5]], ox: b.x1, oy: b.y0, tx: 0, ty: 1, L: b.y1 - b.y0 },
        { n: [-1, 0, 0], p: [P[3], P[0], P[4], P[7]], ox: b.x0, oy: b.y1, tx: 0, ty: -1, L: b.y1 - b.y0 }
      ];
      function wpt(wl, u, z) { return proj(wl.ox + wl.tx * u, wl.oy + wl.ty * u, z); }
      function wpath(wl, u0, u1, z0, z1) {
        var a = wpt(wl, u0, z1), c2 = wpt(wl, u1, z1), d = wpt(wl, u1, z0), e = wpt(wl, u0, z0);
        if (!a || !c2 || !d || !e) return false;
        ctx.beginPath(); ctx.moveTo(a.x, a.y); ctx.lineTo(c2.x, c2.y); ctx.lineTo(d.x, d.y); ctx.lineTo(e.x, e.y); ctx.closePath();
        return true;
      }
      for (var w = 0; w < 4; w++) {
        var wall = walls[w];
        var dot = wall.n[0] * toEye[0] + wall.n[1] * toEye[1];
        if (dot <= 0) continue;
        quad(wall.p[0], wall.p[1], wall.p[2], wall.p[3], shade(b.tone, 0.74 + 0.26 * dot));
        if (wpath(wall, 0, wall.L, 0, 0.85)) { ctx.fillStyle = 'rgba(32,44,60,.10)'; ctx.fill(); }
        if (wpath(wall, 0, wall.L, h - 0.5, h)) { ctx.fillStyle = 'rgba(255,255,255,.22)'; ctx.fill(); }
        var p0 = wall.p[0], p1 = wall.p[1], p3 = wall.p[3];
        if (!p0 || !p1 || !p3) continue;
        var wpx = Math.hypot(p1.x - p0.x, p1.y - p0.y);
        var hpx = Math.hypot(p3.x - p0.x, p3.y - p0.y);
        if (wpx < 42 || hpx < 24) continue;
        var cols = Math.max(1, Math.min(14, Math.round(wall.L / 3.3)));
        var margin = Math.min(1.1, wall.L * 0.1);
        var cell = (wall.L - margin * 2) / cols;
        var ww = cell * 0.5;
        for (var r = 0; r < b.floors; r++) {
          var z0 = 1.25 + r * 3.3, z1 = z0 + 1.7;
          if (z1 > h - 0.75) break;
          for (var cc = 0; cc < cols; cc++) {
            var u0 = margin + cc * cell + (cell - ww) / 2;
            if (!wpath(wall, u0, u0 + ww, z0, z1)) continue;
            var hs = Math.sin(b.seed * 12.9898 + w * 78.233 + r * 7.7 + cc * 3.13) * 43758.5453;
            var rv = hs - Math.floor(hs);
            ctx.fillStyle = rv > 0.74 ? 'rgba(208,229,244,.66)' : (rv > 0.3 ? 'rgba(88,120,148,.58)' : 'rgba(66,94,120,.62)');
            ctx.fill();
          }
        }
      }
      // 屋顶
      quad(P[4], P[5], P[6], P[7], shade(b.tone, 1.12));
      var ins = 0.5;
      var r0 = proj(b.x0 + ins, b.y0 + ins, h + 0.01), r1 = proj(b.x1 - ins, b.y0 + ins, h + 0.01),
        r2 = proj(b.x1 - ins, b.y1 - ins, h + 0.01), r3 = proj(b.x0 + ins, b.y1 - ins, h + 0.01);
      if (r0 && r1 && r2 && r3) {
        ctx.beginPath(); ctx.moveTo(r0.x, r0.y); ctx.lineTo(r1.x, r1.y); ctx.lineTo(r2.x, r2.y); ctx.lineTo(r3.x, r3.y); ctx.closePath();
        ctx.fillStyle = 'rgba(255,255,255,.10)'; ctx.fill();
        ctx.strokeStyle = 'rgba(40,60,85,.18)'; ctx.lineWidth = 1.1; ctx.stroke();
      }
      if ((b.x1 - b.x0) * (b.y1 - b.y0) > 90) {
        var ux0 = b.x0 + (b.x1 - b.x0) * 0.2, uy0 = b.y0 + (b.y1 - b.y0) * 0.24;
        var ux1 = ux0 + 2.4, uy1 = uy0 + 1.8;
        quad(proj(ux0, uy0, h + 0.02), proj(ux1, uy0, h + 0.02), proj(ux1, uy1, h + 0.02), proj(ux0, uy1, h + 0.02), 'rgba(120,135,150,.55)');
      }
      ctx.strokeStyle = 'rgba(255,255,255,.55)'; ctx.lineWidth = 1.2;
      if (P[4] && P[5] && P[6] && P[7]) {
        ctx.beginPath(); ctx.moveTo(P[4].x, P[4].y); ctx.lineTo(P[5].x, P[5].y);
        ctx.lineTo(P[6].x, P[6].y); ctx.lineTo(P[7].x, P[7].y); ctx.closePath(); ctx.stroke();
      }
    }

    /* ---------- 树 / 路灯 ---------- */
    function drawTreeAt(t) {
      if (!sprites) return;
      var base = proj(t.x, t.y, 0);
      if (!base) return;
      var pm = F / base.z, R = t.R * t.scale;
      if (shadowSpr) {
        var sc = proj(t.x + 0.48 * R, t.y - 0.58 * R, 0.01);
        if (sc) {
          var sw = R * 2.9 * pm, sh = sw * 0.5;
          ctx.drawImage(shadowSpr, sc.x - sw / 2, sc.y - sh / 2, sw, sh);
        }
      }
      var width = R * 2.32 * pm, height = width * (480 / 384);
      ctx.drawImage(t.spr, base.x - width / 2, base.y - height * (472 / 480), width, height);
    }

    function drawLamp(L) {
      var base = proj(L.x, L.y, 0), top = proj(L.x, L.y, 4.9);
      if (!base || !top || base.z < 12) return;
      var sc = F / base.z;
      var pw = Math.max(1, Math.min(5, 0.14 * sc));
      ctx.strokeStyle = '#59636d'; ctx.lineWidth = pw; ctx.lineCap = 'round';
      ctx.beginPath(); ctx.moveTo(base.x, base.y); ctx.lineTo(top.x, top.y); ctx.stroke();
      var tip = proj(L.x + L.ix * 1.55, L.y + L.iy * 1.55, 4.86);
      var mid = proj(L.x + L.ix * 0.75, L.y + L.iy * 0.75, 5.02);
      if (!tip || !mid) { ctx.lineCap = 'butt'; return; }
      ctx.strokeStyle = '#4e5862'; ctx.lineWidth = Math.max(1, pw * 0.65);
      ctx.beginPath(); ctx.moveTo(top.x, top.y); ctx.quadraticCurveTo(mid.x, mid.y, tip.x, tip.y); ctx.stroke();
      var h1 = proj(L.x + L.ix * 1.25, L.y + L.iy * 1.25, 4.84), h2 = proj(L.x + L.ix * 1.95, L.y + L.iy * 1.95, 4.84);
      if (h1 && h2) {
        ctx.strokeStyle = '#2f3841'; ctx.lineWidth = Math.max(2, 0.22 * sc);
        ctx.beginPath(); ctx.moveTo(h1.x, h1.y); ctx.lineTo(h2.x, h2.y); ctx.stroke();
        var gr = Math.max(2, 0.5 * sc);
        var g = ctx.createRadialGradient(tip.x, tip.y, 0, tip.x, tip.y, gr * 2.2);
        g.addColorStop(0, 'rgba(255,247,214,.42)'); g.addColorStop(1, 'rgba(255,247,214,0)');
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(tip.x, tip.y, gr * 2.2, 0, 6.2832); ctx.fill();
      }
      ctx.lineCap = 'butt';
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
    var visible = false, running = false, raf = 0, lastT = 0, animT = 0;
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
      animT += dt;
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

    /* ---------- 道路：人行道 / 路缘石 / 沥青 / 标线 / 引导带 ---------- */
    function drawRoad(anchor) {
      var g = geo;
      var from = anchor - 12, to = anchor + 95;
      if (!g.closed) { from = Math.max(0, from); to = Math.min(g.total, to); }
      if (to <= from) return;
      // 人行道 + 外沿
      offsetLine(7.25, 0.72, from, to, 0.004, '#c9cec8', 0, 0);
      offsetLine(-7.25, 0.72, from, to, 0.004, '#c9cec8', 0, 0);
      offsetLine(8.02, 0.05, from, to, 0.005, 'rgba(85,100,88,.35)', 0, 0);
      offsetLine(-8.02, 0.05, from, to, 0.005, 'rgba(85,100,88,.35)', 0, 0);
      // 路缘石
      offsetLine(6.58, 0.09, from, to, 0.012, '#eef0eb', 0, 0);
      offsetLine(-6.58, 0.09, from, to, 0.012, '#eef0eb', 0, 0);
      // 沥青路面
      strip(from, to, 6.5, 1.5, 0, '#7b8592');
      offsetLine(6.35, 0.07, from, to, 0.008, 'rgba(52,62,74,.35)', 0, 0);
      offsetLine(-6.35, 0.07, from, to, 0.008, 'rgba(52,62,74,.35)', 0, 0);
      // 车轮磨痕
      offsetLine(2.4, 0.55, from, to, 0.006, 'rgba(50,60,72,.10)', 0, 0);
      offsetLine(-2.4, 0.55, from, to, 0.006, 'rgba(50,60,72,.10)', 0, 0);
      // 标线
      offsetLine(5.95, 0.14, from + 2, to - 5, 0.01, 'rgba(245,248,252,.92)', 0, 0);
      offsetLine(-5.95, 0.14, from + 2, to - 5, 0.01, 'rgba(245,248,252,.92)', 0, 0);
      offsetLine(4.55, 0.11, from + 2, to - 5, 0.01, 'rgba(245,248,252,.75)', 4, 5);
      offsetLine(-4.55, 0.11, from + 2, to - 5, 0.01, 'rgba(245,248,252,.75)', 4, 5);

      if (hasRoute) {
        var b0 = anchor - 4, b1 = anchor + 72;
        if (!g.closed) { b0 = Math.max(0, b0); b1 = Math.min(g.total, b1); }
        strip(b0, b1, 3.18, 1.2, 0.02, '#1d6fd2');
        strip(b0, b1, 2.95, 1.2, 0.022, '#2f8cff');
        strip(b0, b1, 1.55, 1.2, 0.024, 'rgba(133,196,255,.35)');
        // 前进雪佛龙，随时间向远处流动
        var phase = (animT * 7.5) % 14;
        var endD = Math.min(anchor + 68, g.closed ? anchor + 68 : g.total);
        for (var d = Math.floor((anchor + 6 - phase) / 14) * 14 + phase; d < endD; d += 14) {
          if (d < anchor + 3) continue;
          var q = at(d), nx = -q.dy, ny = q.dx;
          var tip = proj(q.x + q.dx * 2.5, q.y + q.dy * 2.5, 0.032);
          var wr = proj(q.x + q.dx * 0.25 - nx * 1.55, q.y + q.dy * 0.25 - ny * 1.55, 0.032);
          var mid = proj(q.x + q.dx * 1.15, q.y + q.dy * 1.15, 0.032);
          var wl = proj(q.x + q.dx * 0.25 + nx * 1.55, q.y + q.dy * 0.25 + ny * 1.55, 0.032);
          if (tip && wr && mid && wl) {
            ctx.beginPath(); ctx.moveTo(tip.x, tip.y); ctx.lineTo(wr.x, wr.y); ctx.lineTo(mid.x, mid.y); ctx.lineTo(wl.x, wl.y);
            ctx.closePath(); ctx.fillStyle = 'rgba(255,255,255,.72)'; ctx.fill();
          }
        }
      }
    }

    /* ---------- 物体统一按相机深度排序（建筑 / 树 / 路灯），修正互相遮挡 ---------- */
    function drawObjects(cx, cy) {
      ensureSprites();
      var items = [], i;
      for (i = 0; i < BLD.length; i++) {
        var b = BLD[i];
        if (Math.hypot(b.cx - cx, b.cy - cy) > 155) continue;
        items.push({ k: 1, d: Math.hypot(b.cx - cam.ex, b.cy - cam.ey), b: b });
      }
      var trees = SCENE.trees || [];
      for (i = 0; i < trees.length; i++) {
        var t = trees[i], dd = Math.hypot(t[0] - cx, t[1] - cy);
        if (dd <= 4 || dd > 118) continue;
        var hs = Math.sin(t[0] * 12.9898 + t[1] * 78.233) * 43758.5453, rv = hs - Math.floor(hs);
        var v = Math.floor(rv * 3 + 1e-6) % 3;
        items.push({
          k: 2, d: Math.hypot(t[0] - cam.ex, t[1] - cam.ey),
          t: { x: t[0], y: t[1], R: t[2], spr: sprites ? (sprites[v] || sprites[0]) : null, scale: 0.93 + ((rv * 7.13) % 1) * 0.15 }
        });
      }
      for (i = 0; i < lamps.length; i++) {
        var lm = lamps[i];
        if (Math.hypot(lm.x - cx, lm.y - cy) > 110) continue;
        items.push({ k: 3, d: Math.hypot(lm.x - cam.ex, lm.y - cam.ey), lm: lm });
      }
      items.sort(function (a, b2) { return b2.d - a.d; });
      for (i = 0; i < items.length; i++) {
        var it = items[i];
        if (it.k === 1) drawBuilding(it.b);
        else if (it.k === 2) drawTreeAt(it.t);
        else drawLamp(it.lm);
      }
    }

    function drawFog(hz) {
      var y0 = Math.max(0, hz - 8), y1 = Math.min(H, hz + 74);
      if (y1 <= y0) return;
      var g = ctx.createLinearGradient(0, y0, 0, y1);
      g.addColorStop(0, 'rgba(233,241,245,.62)'); g.addColorStop(0.5, 'rgba(230,239,240,.22)'); g.addColorStop(1, 'rgba(230,239,240,0)');
      ctx.fillStyle = g; ctx.fillRect(0, y0, W, y1 - y0);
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

      drawSky(hz, cyaw);
      drawWater();
      drawRoad(anchor);
      drawObjects(cx, cy);
      drawFog(hz);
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
