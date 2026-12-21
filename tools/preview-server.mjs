/**
 * 本地预览服务器（只在开发机上用，不参与 APK 构建）
 *
 * 用途：不开 Android Studio、不连真机、不装 APK，直接在浏览器里看页面。
 *
 *   node tools/preview-server.mjs              # http://127.0.0.1:8095/ 自动进模拟模式
 *   node tools/preview-server.mjs --port 8096
 *   node tools/preview-server.mjs --live       # 打开后等真实数据，不自动进模拟
 *
 * 打开根路径会 302 到 车机屏原型.html（默认带 ?demo=1）。
 * 页面里也能自己切：右上角「演示数据」按钮。
 */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const PORT = Number(arg('port', 8095));
const LIVE = argv.includes('--live');
const PAGE = '车机屏原型.html';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
};

const server = http.createServer((req, res) => {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(req.url, 'http://x').pathname);
  } catch {
    res.writeHead(400).end('bad url');
    return;
  }

  if (pathname === '/' || pathname === '/index.html') {
    res.writeHead(302, { Location: '/' + encodeURIComponent(PAGE) + (LIVE ? '' : '?demo=1') });
    res.end();
    return;
  }

  // 防目录穿越
  const filePath = path.join(ROOT, pathname);
  if (!filePath.startsWith(ROOT)) {
    res.writeHead(403).end('forbidden');
    return;
  }

  fs.readFile(filePath, (err, data) => {
    if (err) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('not found: ' + pathname);
      return;
    }
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(filePath).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-store',
    });
    res.end(data);
  });
});

server.listen(PORT, '127.0.0.1', () => {
  const url = `http://127.0.0.1:${PORT}/`;
  console.log('');
  console.log('  预览已启动  ' + url);
  console.log('  ' + (LIVE ? '模式：等真实数据（页面显示「—」属正常）' : '模式：本地模拟（车会动、有路线，纯前端造的）'));
  console.log('  按 Ctrl+C 停止');
  console.log('');
});
