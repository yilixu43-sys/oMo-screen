# 鸥眸共享乘客屏

湖南大学校园接驳车车机屏：Android 外壳（WebView / GeckoView）+ 单页 HTML 原型。
车端数据来自 MQTT（车辆状态）与车内局域网 UDP v1（位姿 20Hz、原点、路径分片），未知值一律显示「—」，绝不显示 0。

## 文档入口

| 文档 | 内容 |
|---|---|
| [docs/protocol.md](docs/protocol.md) | 双通道总说明：MQTT 字段、UDP v1 收发、超时、屏幕侧行为 |
| [docs/udp-protocol-v1.md](docs/udp-protocol-v1.md) | 算法同学定稿的 UDP v1 协议原文 |
| [docs/下一步-接入v1-2026-12-16.md](docs/下一步-接入v1-2026-12-16.md) | v1 接入进度、现场联调步骤、真实 origin 待取 |
| [docs/3D导航方案-2026-12-23.md](docs/3D导航方案-2026-12-23.md) | 3D 跟随视角导航：数据接入、降级规则、实车模型、验证与后续 |
| [docs/接口契约-订单与计费-2026-12-09.md](docs/接口契约-订单与计费-2026-12-09.md) | 订单/计费 5 个 HTTP 接口与已确认决策（预付 200、停车计费、双端结束） |
| [docs/打包APK.md](docs/打包APK.md) | 重建 APK 的一条命令与常见报错 |
| [docs/UI设计-明亮大字版-2026-12-31.md](docs/UI设计-明亮大字版-2026-12-31.md) | 当前屏幕端 UI 设计规则、流程约束、多尺寸适配与移植要点 |
| [docs/装车前检查清单-2026-12-28.md](docs/装车前检查清单-2026-12-28.md) | 装车前的已完成项、待确认项、启用后端步骤与汇报边界 |
| [deploy/README.md](deploy/README.md) · [deploy/账号与权限.md](deploy/账号与权限.md) | 服务器部署（nginx / systemd / UFW）与子用户权限 |
| [docs/development-setup.md](docs/development-setup.md) | 开发环境与构建 |
| [docs/handover/START_HERE.md](docs/handover/START_HERE.md) | 板端交接 |

## 页面与数据层

- `车机屏原型.html` 是唯一维护源，构建时拷进 APK 的 `assets/index.html`
- `assets/js/omo-data.js`：数据适配层。v1 接收机（车辆过滤、会话切换、seq 去重、分包重组、清除包、500ms/3s/6s 超时、quality 过滤）与旧 v0 兼容分支
- `assets/js/omo-trip.js`：订单/计费接口客户端（契约 4 接口：`current` / `bill` / `end` 幂等 / `verify`），三种传输：浏览器 fetch、主包 `OmoNative.httpJson`、探针 `/api-proxy`；配置来自 `?api=&token=`、`local.properties` 的 `omo.api.base/token` 或探针 `/api-config`，未配置时页面保持本地流程
- `assets/js/nav3d.js`：3D 跟随视角导航渲染器（Canvas 2D，无第三方库），新主页面全屏视窗由它绘制；接 `omo-data.js` 的 `pose` / `path` / `speedKmh`，无位姿时回退沿校园环线演示行进；传入 `path` + `pathState:'ready'` 才会绘制蓝色车道引导带与流动白色箭头；车辆按实车橙黑敞篷接驳车建模；场景含精灵缓存的团簇行道树（树干/枝条/叶团/投影，3 变体）、带窗格与女儿墙的建筑、人行道路缘石与路灯、云层远山（**已移除地平线白雾带**，截图 `_shots/ui-v4-nav.png`）
- `assets/js/park-route-data.js` + `park-scene-data.js`：环线 142 点 / 527 m（实跑轨迹）与场景示意几何（建筑/水面/树，视觉示意非实测）；`assets/js/park-map.js` 为旧平面矢量地图渲染器（保留备查，页面已改用 nav3d）
- MQTT 由原生 `MqttFeed.kt` 收包后经 `window.OmoPush` 推给页面（GeckoView 探针走应用内 SSE）

数据源：UDP v1 位姿/路径/车速由 `omo-data.js` 提供，订单账单由 `omo-trip.js` 提供；没有真实数据或没有配置后端时自动回退到演示画面与本地计费流程。
交互流程固定为「上车 → 行程中 → 结算」，不允许随意跳转；设计评审可用 `?demo=riding` / `?demo=settle` / `?demo=func` 直接查看对应屏（`_proto/ui-v4.html` 与正式主页面均支持）。

## 本机预览与联调

```bash
node tools/preview-server.mjs            # 静态预览 8095（或双击 preview.bat）
node tools/udp-bridge.mjs                # UDP 50050 → SSE 8091
node tools/mock-vehicle.mjs              # v1 模拟车端（--fail 清除包 / --frag-loss 丢片 / --drop 断流）
node tools/test-omo-v1.mjs               # 接收机离线自检
node tools/mock-api.mjs                  # 订单/计费 mock 后端 8099（--auto 自带 running 行程；/api/dev/start、/api/dev/close）
node tools/test-omo-trip.mjs             # 订单接口客户端自检（22 项）
node tools/test-ui-flow.mjs              # 屏幕端流程自检（真实浏览器点击，16 项）
node tools/test-ui-flow.mjs 车机屏原型.html  # 同一套自检跑正式主页面
```

浏览器直接打开 `车机屏原型.html`（默认上车页），或加 `?demo=riding` / `?demo=func` / `?demo=settle` 看对应屏；`?api=&token=` 可临时接订单后端联调（先 `node tools/mock-api.mjs --auto`）。通道自检页：`tools/通道自检.html`。
新页面自检：`node tools/test-ui-flow.mjs`（需先启动 `tools/preview-server.mjs`）。

接订单后端联调：先 `node tools/mock-api.mjs --auto`，再打开 `车机屏原型.html?api=http://127.0.0.1:8099&token=dev-token`。

## Android

两个模块共用仓库根目录的页面与 `assets/`，`android/local.properties`（已忽略）注入 MQTT 参数：

- `:app` 主包 `com.omo.passenger`，系统 WebView，11.8 MB（1.0.7-board1 / versionCode 8）
- `:gecko-probe` 探针包 `com.omo.passenger.gecko`，自带 GeckoView 145，供系统 WebView 损坏（缺 `libmonochrome_64.so`）的屏幕使用，约 96 MB（0.6-gecko / versionCode 6）；应用内 `LocalFeedServer` 提供静态资源 + `/stream` SSE + `/path` 代理 + `/api-config` 与 `/api-proxy`（订单接口代理）

`android/local.properties` 里的 `omo.api.base` / `omo.api.token` 留空表示不接订单后端（页面走本地流程）；填好服务器地址（如 `http://106.52.77.123:8080`）与设备令牌后重建，APK 即自动启用订单接口。

```bash
cd android
export JAVA_HOME="C:/Users/Xuyili/.gradle/jdks/jdk-25.0.5.1+2"   # 必须 JDK 25
./gradlew :app:assembleDebug :gecko-probe:assembleDebug --no-configuration-cache
```

产物在 `android/*/build/outputs/apk/debug/`；本地 APK 与联调包统一放被忽略的 `deliverables/`，不上传仓库。
两包都含 MQTT 账号（BuildConfig 注入），只限内部传输。

## 仓库内不提交的内容

- `src/`：算法同学的车端代码包，含明文账号密码
- `android/local.properties`、`/deliverables/`、`*.apk`、`*.zip`
- `my-website/`（历史嵌套副本）、`.workbuddy/`
