/**
 * UDP -> HTTP(SSE) 桥接服务（仅开发与联调用）
 *
 * 浏览器和 WebView 都无法监听 UDP 端口，所以页面不能直接收车上的 UDP。
 * 这个服务把 UDP 报文原样转成页面能消费的 HTTP 事件流，字段不做任何改写。
 * 上车后由车机侧的桥接实现提供同样的 /stream 与 /health，页面代码不用改。
 *
 * 用法：
 *   node tools/udp-bridge.mjs                       # 默认监听 UDP 50050（RK3588 推送）、9002（MQTT 模拟）、HTTP 8091
 *   node tools/udp-bridge.mjs --udp 50051 --port 8092
 *
 * 端点：
 *   GET /stream   SSE 事件流，每条 data 是一个 JSON：{"ch":"lan|mqtt","packet":{...},"rx":时间戳}
 *   GET /health   统计信息，用于确认有没有报文进来
 *
 * 注意：路径不走这里。车端在 route 报文里给 path_url，页面自己去拉 HTTP。
 */

import http from 'node:http';
import dgram from 'node:dgram';

const argv = process.argv.slice(2);
const arg = (name, fallback) => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : fallback;
};

const LAN_PORT = Number(arg('udp', 50050));
const MQTT_PORT = Number(arg('mqtt-udp', 9002));
const HTTP_PORT = Number(arg('port', 8091));

const stats = {
  started: new Date().toISOString(),
  clients: 0,
  lan: { count: 0, bytes: 0, lastAt: 0 },
  mqtt: { count: 0, bytes: 0, lastAt: 0 },
  dropped: 0,
};

const clients = new Set();

function broadcast(payload) {
  const frame = 'data: ' + JSON.stringify(payload) + '\n\n';
  for (const res of clients) {
    try {
      res.write(frame);
    } catch {
      clients.delete(res);
    }
  }
}

function handlePacket(channel, buf, rinfo) {
  const text = buf.toString('utf8');
  let packet;
  try {
    packet = JSON.parse(text);
  } catch {
    stats.dropped++;
    console.warn('[drop] ' + channel + ' 非 JSON，来自 ' + rinfo.address + ':' + rinfo.port + ' 长度 ' + buf.length);
    return;
  }
  const s = stats[channel];
  s.count++;
  s.bytes += buf.length;
  s.lastAt = Date.now();
  broadcast({ ch: channel, packet, rx: s.lastAt, from: rinfo.address + ':' + rinfo.port, size: buf.length });
}

function listenUdp(port, channel) {
  const sock = dgram.createSocket('udp4');
  sock.on('message', (buf, rinfo) => handlePacket(channel, buf, rinfo));
  sock.on('error', (err) => {
    console.error('[udp:' + port + '] ' + err.message);
    process.exit(1);
  });
  sock.bind(port, '0.0.0.0', () => {
    console.log('[udp] ' + channel + ' 监听 0.0.0.0:' + port);
  });
}

listenUdp(LAN_PORT, 'lan');
listenUdp(MQTT_PORT, 'mqtt');

const server = http.createServer((req, res) => {
  const url = new URL(req.url, 'http://localhost');
  res.setHeader('Access-Control-Allow-Origin', '*');

  if (url.pathname === '/health') {
    const now = Date.now();
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({
      ...stats,
      lanAgeMs: stats.lan.lastAt ? now - stats.lan.lastAt : null,
      mqttAgeMs: stats.mqtt.lastAt ? now - stats.mqtt.lastAt : null,
    }, null, 2));
    return;
  }

  if (url.pathname === '/stream') {
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 2000\n\n');
    clients.add(res);
    stats.clients = clients.size;
    const timer = setInterval(() => {
      try {
        res.write(': keepalive\n\n');
      } catch {
        clearInterval(timer);
        clients.delete(res);
      }
    }, 15000);
    req.on('close', () => {
      clearInterval(timer);
      clients.delete(res);
      stats.clients = clients.size;
    });
    return;
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('只用 /stream 和 /health');
});

server.listen(HTTP_PORT, '127.0.0.1', () => {
  console.log('[http] http://127.0.0.1:' + HTTP_PORT + '/stream');
  console.log('[http] http://127.0.0.1:' + HTTP_PORT + '/health');
});
