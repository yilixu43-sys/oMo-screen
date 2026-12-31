# 变更记录
## 1.0.7-board1 — 2026-12-31
- 屏幕端 UI 推翻重做为「明亮大字导览版」（设计稿 `_proto/ui-v4.html`、说明 `docs/UI设计-明亮大字版-2026-12-31.md`）：面向老年乘客，全中文、无英文小字、最小 26px / 主数字 100px、白底蓝边大圆角卡片、蓝底白字转向大卡、橙绿状态色块；**无深色背景**，背景为真实场景图片 `assets/ui-bg-campus.jpg`（381 KB）。
- 尺寸适配：1920×1200 设计基准，按 `--k = min(屏宽/1920, 屏高/1200)` 等比缩放居中，不同比例时两侧由同一张背景图 `cover` 铺满；已验证 1920×1080 / 1280×720 / 1600×1200。
- 交互连续：状态机「上车 → 行程中 → 结算 → 上车」，三屏统一步骤条，底栏不能随意跳转，结束行程需二次确认；费用/里程/时长按同一份行程数据实时累加并按项目规则计算，结算页与导航页同源。
- 保留三个功能并做成「音响」面板：暂时停车（停车期间照常计费、顶栏同步）、连接蓝牙、播放讲解。
- 3D 场景：保留蓝色车道引导带与流动白色箭头；移除 `nav3d.js` / `_proto/nav3d.html` 的 `drawFog()` 与 `drawSky()` 地平线 `hzG` 白雾渐变（实机是一条突兀白色横杠）。
- `车机屏原型.html` 以新设计重写并接回 `omo-data.js`（UDP v1 位姿/路径/车速）与 `omo-trip.js`（订单计费接口，5s 轮询 + 幂等 end）；无配置/无数据时自动回退演示画面；通知 `OmoNative.pageReady()`。
- 构建：`preparePassengerAssets` / `prepareGeckoAssets` 改为先清空再复制，避免已删除资源残留在 APK 内；主包 1.0.7-board1 / versionCode 8，探针包 0.6-gecko / versionCode 6。
- 新增 `tools/test-ui-flow.mjs`：真实浏览器点击自检（设计稿与正式主页面各 16 项全通过）。
- 清理历史残余：32 个 Edge 临时配置目录、`.miora` 占位文件、首轮交付 patch 与 board1-source.bundle。

## 1.0.6-board1 — 2026-12-29
- 页面视觉改版为「Spatial Cockpit · 昼间强光通透空间座舱」：玻璃拟态卡片、冷色通透底色、橙色强调、统一 HUD 与底部悬浮 Dock；3D 导航、订单/计费、迎宾与媒体等交互逻辑全部保留。
- 重建主包（1.0.6-board1 / versionCode 7，6.7 MB）与 GeckoView 探针包（0.5-gecko / versionCode 5，96 MB），包内 `assets/index.html` 与源文件哈希一致，演示地图与费用页无 JS 报错。

## 1.0.5-board1 — 2026-12-28
- 新增 `assets/js/omo-trip.js`：订单/计费接口客户端，按契约实现 `GET /api/trip/current`、`GET /api/trip/{id}/bill`、`POST /api/trip/{id}/end`（幂等）、`POST /api/trip/verify`；统一返回 `{ok,status,data,error}`，网络错误/超时也 resolve，由页面降级。
- 三种传输：浏览器 `fetch`（`?api=&token=` 调试）；主 APK 原生桥 `OmoNative.httpJson`（页面跑在 `https://appassets.androidplatform.net`，直连 http 会被 `MIXED_CONTENT_NEVER_ALLOW` 拦，且绕开 CORS）；Gecko 探针包本机 `/api-proxy`。
- 主页面 `车机屏原型.html` 接入 API 模式：
  - 每 5 秒轮询 `current`：`running/parked` 自动进行程页并同步 `/bill`；`settling/closed` 自动切结算页（小程序结束也能感知）；`none` 且此前是后端行程则回迎宾页；轮询失败不改页面状态。
  - 订单编号 / 路线 / 乘客手机 / 核载 / 预估费用 / 计费规则按订单字段回填，`fareRule` 不再写死（默认 0.5/10/1.5/5 仅作兜底）；账单页显示后端账单或本地预估的来源说明。
  - `end` 失败不改变状态：按钮恢复、提示「结算失败，请重试」；成功用结算单渲染预付/应退/closedBy。
  - 无接口配置时行为与 1.0.4 一致（本地流程、3D 地图、`?demo=1`）。
- 原生：`MainActivity` 增加 `getConfig()`（apiBase/apiToken/vehicleId/screenIp）与 `httpJson()`；`LocalFeedServer` 增加 `/api-config` 与 `/api-proxy`（转发 Authorization，支持 GET/POST）；两包从 `local.properties` 读取 `omo.api.base` / `omo.api.token`（默认空）。
- 启动时若本机 IP 不是 `192.168.1.100`，toast 提示一次（车端固定发往该地址）。
- 新增 `tools/mock-api.mjs`（契约 mock + `/api/dev/start`、`/api/dev/close`）与 `tools/test-omo-trip.mjs`（22 项通过）。
- 重新构建主包（1.0.5-board1 / versionCode 6，6.7 MB）与探针包（0.4-gecko / versionCode 4，96 MB）；新增 `docs/装车前检查清单-2026-12-28.md`；截图 `_shots/api-trip-running.png`、`_shots/api-settle-live.png`、`_shots/api-settle-closed.png`。

## 1.0.4-board1 — 2026-12-23
- 3D 导航场景细节打磨（`assets/js/nav3d.js`，原型 `_proto/nav3d.html` 同步）：
  - 行道树不再是单个绿色圆球：改为 384×480 精灵缓存（3 个变体：深绿阔叶 / 偏黄绿 / 高窄冠），含渐细树干、树皮纹、主枝、后/中/前 + 边缘叶团簇树冠与叶片点彩，地面投影独立绘制，按点位哈希选变体并做缩放抖动。
  - 建筑加窗格（按朝向与随机明暗/反光）、墙脚压暗、檐口提亮、屋顶女儿墙与屋面设备块、建筑落地阴影。
  - 道路加人行道、路缘石、路肩暗边与车轮磨痕；蓝色引导带改为深蓝描边 + 浅蓝高光，前进箭头改为流动雪佛龙。
  - 沿路线每 27 m 交替布置路灯（灯杆 + 弯臂 + 灯头柔光，近景自动剔除）。
  - 天空加太阳柔光、云层、远山天际线；水面加渐变、岸线与波光，补湖心岛；地平线附近加雾带。
  - 建筑 / 树 / 路灯统一按相机深度排序绘制，修正互相遮挡；精灵与渐变缓存避免每帧重建。
- 重新构建主 APK（1.0.4-board1，versionCode 5）与 GeckoView 探针包（0.3-gecko，versionCode 3）；更新截图 `_shots/nav3d-page-demo.png`、`_shots/nav3d-page-live.png`、`_shots/nav3d-proto.png`。

## 1.0.3-board1 — 2026-12-23
- 新增 `assets/js/nav3d.js`：3D 跟随视角导航渲染器（Canvas 2D，无第三方库），车辆按实车（`assets/car.png` 橙黑敞篷接驳车）建模：橙色车身 + 黑裙边轮眉 + 黑顶棚四立柱 + 挡风玻璃 + 前后座椅 + 尾部货箱 + 四轮 + 尾灯/尾牌。
- 主页面 `#v-map` 从平面矢量地图升级为 3D 导航：左上引导卡（方向箭头 / 大数字 / 动作 / 路段 / 剩余距离 / ETA / 进度）、速度圈、右上数据源与链路 pill；`park-map.js` 不再被页面加载（保留备查）。
- 接入 `omo-data.js`：位姿用 v1 `pose`（20Hz，失效即不画车、不沿用旧值）；路径用 `global` 分片重组结果（`pathState==='ready'` 才画蓝色引导带，否则退回校园环线底图）；车速用 MQTT；剩余距离与 ETA 和渲染同源。
- 降级：无位姿显示「等待定位」、车不出现、相机停在最后位置；无规划路线显示「未规划路线」且不画引导带；无数据不编造读数。
- 重新构建主 APK（1.0.3-board1，versionCode 4）与 GeckoView 探针包（0.2-gecko，versionCode 2）。
- 新增 `docs/3D导航方案-2026-12-23.md`（方向、数据接入、降级规则、实车模型、验证与后续）；截图 `_shots/nav3d-page-demo.png`、`_shots/nav3d-page-live.png`、`_shots/nav3d-car-zoom.png`；`_proto/nav3d.html` 保留为独立视觉原型。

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
