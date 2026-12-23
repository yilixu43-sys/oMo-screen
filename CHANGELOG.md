# 变更记录
## 未发布（3D 导航原型）— 2026-12-23
- 新增 `_proto/nav3d.html`：3D 跟随视角导航原型（Canvas 2D 透视相机，复用环线与校园场景数据），HUD 转向卡片 / 剩余距离 / 速度圈。
- 车辆模型按实车（`assets/car.png` 橙黑敞篷接驳车）重建：橙色车身 + 黑裙边轮眉 + 黑顶棚四立柱 + 挡风玻璃 + 前后座椅 + 尾部货箱 + 四轮 + 尾灯/尾牌，背面剔除 + 光照 + 深度排序。
- 明确边界：车道级分岔、行人/他车、限速路名等因无数据不做，画成单车道引导带并保留无数据降级。
- 新增 `docs/3D导航方案-2026-12-23.md`（方向、边界、实车模型、接入计划、待补数据），README 增加入口；截图 `_shots/nav3d-proto.png`、`_shots/nav3d-car-zoom.png`。原型尚未接入主页面与 APK。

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
