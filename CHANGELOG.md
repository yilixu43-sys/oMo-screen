# 变更记录
## 1.0.2-board1 — 2026-12-16
- 数据层接入真实通道：MQTT（`ugv/OMO_0008/device`）车辆状态 + 局域网 UDP v1（位姿 20Hz、origin、global/local 分包路径、seq 去重、会话切换、500ms/3s/6s 超时）。
- 地图页重做为 Canvas 矢量校园图：环线 142 点 / 527 m（实跑轨迹），水面/建筑/跑道/树为示意几何；动态剩余里程与 ETA。
- 订单页双态：行程中看实时费用明细 + 计费规则，结束后才进结算；预付固定 200；结束行程幂等（双端可触发）。
- 新增 `:gecko-probe` 探针包（GeckoView 145 + 应用内 LocalFeedServer SSE），应对系统 WebView 缺 `libmonochrome_64.so` 的屏幕。
- 新增预览/联调工具：`preview-server.mjs`、`udp-bridge.mjs`、`mock-vehicle.mjs`（v1）、`test-omo-v1.mjs`、`通道自检.html`、`webview-doctor.sh`。
- 新增 `deploy/` 服务器部署包与订单计费接口契约文档。

## 1.0.1-board1 — 2026-11-13
- 沿用 WebView 本地资源构建及 visualViewport 等比居中修复。
- 所有弹窗和 Toast 增加未连接车辆/后台说明；保留界面流程。
- 补全设备交接、协议待确认、安装和验收资料。
- 内部 debug 测试；实际板未验收，UDP/MQTT/支付/车辆控制未实现。
