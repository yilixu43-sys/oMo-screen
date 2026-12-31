/**
 * 屏幕端 UI 状态机自检（设计稿 _proto/ui-v4.html）
 *
 * 用真实 Edge 无头浏览器按乘客操作顺序点击，验证：
 *  上车 → 行程中 → 结算 → 上车，且行程中不能随意跳到首页/订单。
 *
 *   node tools/test-ui-flow.mjs                 # 测设计稿 _proto/ui-v4.html
 *   node tools/test-ui-flow.mjs 车机屏原型.html   # 测正式主页面
 */
import { spawn } from 'node:child_process';

const EDGE = 'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe';
const PORT = 9231;
const PAGE = process.argv[2] || '_proto/ui-v4.html';
const URL = 'http://127.0.0.1:8095/' + PAGE;
const PROFILE = 'D:/dev/my-website/.edgeprofile-flow';

const edge = spawn(EDGE, [
  '--headless=new', '--disable-gpu', '--no-first-run', '--no-default-browser-check',
  `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
  '--window-size=1920,1200', URL
], { stdio: 'ignore' });

const sleep = ms => new Promise(r => setTimeout(r, ms));

async function target() {
  for (let i = 0; i < 40; i++) {
    try {
      const r = await fetch(`http://127.0.0.1:${PORT}/json`);
      if (r.ok) {
        const list = await r.json();
        const t = list.find(x => x.type === 'page' && decodeURIComponent(x.url).includes(PAGE));
        if (t) return t;
      }
    } catch { /* 端口尚未就绪 */ }
    await sleep(250);
  }
  throw new Error('Edge 调试端口未就绪');
}

let ws, seq = 0;
const waiting = new Map();
function cmd(method, params = {}) {
  return new Promise(resolve => {
    const id = ++seq;
    waiting.set(id, resolve);
    ws.send(JSON.stringify({ id, method, params }));
  });
}
async function ev(expr) {
  const r = await cmd('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.text);
  return r.result?.result?.value;
}
const snap = () => ev(`(() => {
  const on = id => document.getElementById(id).classList.contains('on');
  const step = [...document.querySelectorAll('.gstep')].find(e => e.classList.contains('on'));
  return { welcome: on('welcome'), settle: on('settle'), mask: on('endMask'), funcMask: on('funcMask'),
    step: step ? step.dataset.step : '', fare: document.getElementById('fare').textContent,
    total: document.getElementById('sumTotal').textContent,
    refund: document.getElementById('sumRefund').textContent,
    toast: document.getElementById('toast').textContent,
    tb: document.getElementById('tbState').textContent.trim(),
    park: document.getElementById('parkState').textContent,
    bt: document.getElementById('btState').textContent,
    guide: document.getElementById('guideState').textContent };
})()`);

let pass = 0, fail = 0;
function check(name, cond, extra = '') {
  if (cond) { pass++; console.log('  PASS  ' + name); }
  else { fail++; console.log('  FAIL  ' + name + (extra ? '  ' + extra : '')); }
}

try {
  const t = await target();
  ws = new WebSocket(t.webSocketDebuggerUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
  ws.onmessage = e => {
    const m = JSON.parse(e.data);
    if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
  };
  await cmd('Runtime.enable');
  await sleep(900);

  let s = await snap();
  check('初始停在上车页', s.welcome && !s.settle && s.step === 'welcome', JSON.stringify(s));

  await ev(`document.querySelector('#welcome .btn.primary').click()`);
  s = await snap();
  check('点开始行程 → 进入行程中', !s.welcome && s.step === 'riding', JSON.stringify(s));

  check('底栏音响按钮文案正确', (await ev(`document.getElementById('funcBtn').textContent.trim()`)) === '音响');
  await ev(`document.getElementById('funcBtn').click()`);
  s = await snap();
  check('点音响 → 功能面板可打开', s.funcMask, JSON.stringify(s));
  await ev(`document.getElementById('parkBtn').click()`);
  s = await snap();
  check('暂时停车：状态已启用且顶栏同步', s.park === '已启用' && s.tb.includes('暂时停车中'), JSON.stringify(s));
  await ev(`document.getElementById('btBtn').click()`);
  s = await snap();
  check('连接蓝牙：状态已连接', s.bt === '已连接', JSON.stringify(s));
  await ev(`document.getElementById('guideBtn').click()`);
  s = await snap();
  check('播放讲解：状态播放中', s.guide === '播放中', JSON.stringify(s));
  await ev(`document.getElementById('parkBtn').click(); App.closeFunc()`);
  s = await snap();
  check('关闭功能面板后仍在行程中', !s.funcMask && s.step === 'riding' && s.tb.includes('自动驾驶中'), JSON.stringify(s));

  await ev(`[...document.querySelectorAll('.tab')].find(b=>b.dataset.s==='welcome').click()`);
  s = await snap();
  check('行程中点首页 → 不跳转', !s.welcome && s.step === 'riding' && s.toast.includes('不能返回首页'), JSON.stringify(s));

  await ev(`[...document.querySelectorAll('.tab')].find(b=>b.dataset.s==='settle').click()`);
  s = await snap();
  check('行程中点订单 → 不跳转', !s.settle && s.step === 'riding' && s.toast.includes('行程结束后'), JSON.stringify(s));

  await ev(`document.getElementById('endBtn').click()`);
  s = await snap();
  check('点结束行程 → 先出确认弹窗', s.mask && s.step === 'riding', JSON.stringify(s));

  await ev(`App.cancelEnd()`);
  s = await snap();
  check('点继续乘坐 → 关弹窗且留在行程中', !s.mask && s.step === 'riding', JSON.stringify(s));

  await ev(`document.getElementById('endBtn').click(); App.confirmEnd()`);
  s = await snap();
  check('确认结束 → 进入结算页', s.settle && !s.mask && s.step === 'settle', JSON.stringify(s));
  check('结算金额与行程中显示一致', s.total === s.fare, `结算 ${s.total} / 行程中 ${s.fare}`);
  check('应退金额 = 200 − 应付', Math.abs((200 - Number(s.total)) - Number(s.refund.replace('¥',''))) < 0.11,
    `应付 ${s.total} 应退 ${s.refund}`);

  await ev(`App.home()`);
  s = await snap();
  check('点返回首页 → 回到上车页', s.welcome && !s.settle && s.step === 'welcome', JSON.stringify(s));

  console.log(`\n结果：${pass} 通过 / ${fail} 失败`);
} catch (e) {
  console.error('自检异常：', e.message);
  fail++;
} finally {
  try { ws && ws.close(); } catch {}
  edge.kill();
  process.exit(fail ? 1 : 0);
}
