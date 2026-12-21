# 协议与拓扑

两条通道并行，**屏幕只读**：

| 通道 | 方向 | 内容 | 状态 |
|---|---|---|---|
| 公网 MQTT | 车上 → 屏幕（订阅） | 电量、车速、充电、模式、规划状态、经纬度 | 字段已确认 |
| 车内局域网 UDP | RK3588 → 车机（50050） | 位姿 20Hz、原点、状态、**分包路径（毫米）** | **协议 v1 已定稿（2026-12-14）** |

页面不直接收 UDP（浏览器与 WebView 都无法监听端口），由车机原生收包后经 `window.OmoPush` / SSE 转给页面。**路径不再走 HTTP**，随 UDP 分片下发。协议原文见 `docs/udp-protocol-v1.md`（车端接入包 `screen-udp-v1/udp_protocol.md`）。

## 一、MQTT（车辆基础状态）

依据：队友提供的《无人车MQTT接口》文档 + 2026-12-07 实测。

### 已确认

| 项目 | 确认结果 |
|---|---|
| Broker | `rk88.foundstech.com:1883`（备用 `botsyun.net:1883`，两者实测均可达） |
| 协议版本 | 文档写 MQTT 5.0；**实测 3.1.1 也能正常连接和订阅**，屏幕端用 3.1.1 |
| 认证 | 用户名 `aisave`，密码私下传递，不进仓库、不写进页面源码 |
| 设备 ID | `OMO_0008`（2026-12-07 现场确认，带下划线） |
| 订阅 Topic | `ugv/OMO_0008/device`（只订阅，不发布） |
| 禁止发布 | `ugv/OMO_0008/platform`（控制模式、移动、自动驾驶指令）、`response` |
| clientId | 屏幕用 `${deviceId}_screen`。**绝不能与车端的 `${deviceId}_mqtt_client` 相同**，否则 broker 会把车端顶下线 |
| 消息格式 | `{header:{messageNo,messageType,timestamp},payload:{...}}`，`messageType=ugvRealtimeInfo` |
| 上报周期 | 文档默认 5 秒，实际配置为 2 秒 |
| `timestamp` | 毫秒，ROS 时钟（不是 GPS/UTC 时间，不能直接当系统时间显示） |
| 车速 `speed` | 单位 m/s，页面按 km/h 显示需换算 |
| 电量 `electiricQuantity` | 百分比读数 0–100，暂未定义无效值 |
| 音量 | 由 Android 车机本机播放和控制，不走 MQTT |

### `payload` 字段（来自接口文档第 3 节）

| 字段 | 类型 | 含义 |
|---|---|---|
| `ugvID` | string | 车辆唯一 ID |
| `mode` | int | 0 锁车、1 APP 控制、2 自动驾驶、3 手动驾驶、4 遥控 |
| `status` | string | 自动驾驶的规划状态，其余为空 |
| `electiricQuantity` | int | 电量百分比 |
| `longitude` / `latitude` / `altitude` | double | 经纬度与海拔 |
| `speed` | double | 当前车速，m/s |
| `isCharging` | int | 1 为充电中 |
| `autoStatus` | int | 1 规划中、2 自动驾驶中、3 中途停车、4 避让停车、5 退出、6 完成 |
| `total_metre` | double | 行驶总里程（米） |
| `odom_metre` | double | 本次自动驾驶已行驶里程（米），页面用它算本次行程距离 |

### 屏幕侧实现

1. 原生用 Paho 客户端直连，`cleanSession=true`、`keepAlive=30s`、自动重连；重连后必须重新订阅。
2. 收到报文后原样交给页面（`ch:"mqtt"`），页面自己取 `header.timestamp` 和 `payload`。
3. **连接状态与数据新鲜度分开显示**：连上 broker 但车没上报，顶栏写「MQTT 已连接 · 无数据」，不写「未连接」——否则现场会误判成账号或网络错误。
4. 超过 6 秒没有新报文，车速与电量回到「—」，不沿用旧读数。

### 待确认

1. 电量达到下限时是继续给真实百分比，还是给 0 或负数。
2. `status` 字段的完整取值集合（目前只知道“规划状态”和空）。

> `deviceId` 拼写已于 2026-12-07 确认为 `OMO_0008`（带下划线），屏幕侧 `clientId` 为 `OMO_0008_screen`。

## 二、局域网 UDP（协议 v1，2026-12-14 定稿）

权威原文：`docs/udp-protocol-v1.md`（车端 screen-udp-v1 接入包）。这里只记屏幕侧的落地要点。

### 连接

| 项目 | 约定 |
|---|---|
| 发送端 | firefly `192.168.1.101`，UDP 源端口由系统分配 |
| 接收端 | 屏幕 `0.0.0.0:50050`（可绑 `0.0.0.0`），**单向只收不回** |
| 车辆编号 | `OMO_0008`（大小写、下划线严格一致，先过滤车辆再更新会话） |
| 编码 / 大小 | 每包一个完整 UTF-8 JSON，**≤1200 字节**，无长度头；单次读取至少 1201 字节 |
| 地图版本 | 目前固定 `unknown`，可画相对原点的轨迹；叠底图前须核实版本、坐标制式与原点 |

### 统一信封

```json
{"v":1,"vehicle":"OMO_0008","session":"<uuid>","type":"pose","seq":55,
 "sent_ms":1797248593959,"sample_ns":"1797248593944145936","origin_id":1,
 "map_version":"unknown","valid":true, ...类型字段}
```

`session` 每次发送进程启动重新生成，`seq` 会话内从 1 递增（所有类型共用）。`valid=false` 立即按该类失效处理，缺失值不可补零。

### 类型

| type | 频率 | 关键字段 |
|---|---|---|
| `origin` | 启动 + 约 2s | `lla:[lat°,lon°,alt]`（WGS84，未做 GCJ-02 偏移） |
| `pose` | 新位姿到达，上限 20Hz | `frame`（仅 `map` 可落图，`motion_odom` 不落图）、`xyz:[东,北,上]` 米、`xyzw` 四元数、`yaw_rad`（东为 0 逆时针正，`[-π,π]`）、`speed_mps`/`yaw_rate_rps` 可选、`quality` |
| `status` | 变化时 + 约 2s | `pose_fresh`、`quality`；**不能延长旧位姿寿命**；无效状态要隐藏定位标记 |
| `global` | 路线变更/清除 + 约 2s 补发 | 分包路径：`frame:"map"`、`part`/`parts`、`path_id:"global"`、`version`、`points_mm:[[东,北,上] 整数毫米]`；非尾片 16 点，尾片 1–16 点，1–1500 片，2–24000 点 |
| `local` | 默认关闭 | 同 `global`，`path_id:"local"`，独立版本流 |
| `gnss` | 默认关闭 | 原始卫星 `lla`、`fix`，仅诊断 |

`quality` 只有 `GNSS`、`MAP_WINDOW`、`MAP_GNSS_WINDOW` 算有效定位；`DEAD_RECKONING`、`DEGRADED_*`、`SOLVER_RECOVERY`、`LOCAL_UNINITIALIZED`、`UNKNOWN` 及其他未知值一律按无效处理，不落图。

### 路径重组规则

1. 按 `(vehicle, session, map_version, origin_id, path_id, version)` 分组；**收到更高版本任意一片立即撤下旧线、清旧分片**；旧版本迟到直接丢弃。
2. 清除包 `valid=false, part=0, parts=0`（省略 `points_mm`）→ 立即清空该流，并记住该版本，拒绝更早版本。
3. 允许乱序、重复片、跨周期补片；重复 `part` 只算一次。收齐 `0..parts-1` 才拼接，**毫米 ÷1000 转米**。
4. 首片起 **3 秒**未收齐 → 丢弃临时组，禁止画残缺路线。

### 超时（接收端单调时钟）

| 超时 | 动作 |
|---|---|
| 500 ms 无新位姿 | 隐藏位姿、速度失效（status 不能续命） |
| 500 ms 无新 `local` | 隐藏局部线 |
| 6 s 无完整 `global` 快照 | 清除全局线 |
| 6 s 无本车有效协议包 | 标记通信离线，清空显示与分片（定位无效的心跳仍算在线） |

新 `session` → 清空旧显示/版本/序号窗口/分片并短期记住已退出会话；`origin_id` 增大或原点失效 → 清空旧坐标数据、拒绝低代号。

## 三、屏幕侧行为约定

| 情况 | 页面表现 |
|---|---|
| MQTT 超过 6 秒无消息 | 电量、速度显示“—”，不沿用旧值，不显示 0% |
| 位姿超过 500 ms 无消息 | 车标停止，标“定位中断”；链路仍在线不显示“未连接” |
| 位姿 `valid=false` / `motion_odom` / 降级质量 | 不落图，标“定位未就绪” |
| 路线清除包 / 6 s 无完整快照 | 清空路线，标“未规划路线” |
| 分包 3 s 未收齐 | 不画，等下一轮补发 |
| 通信离线 6 s | 清空位姿与路线，标“定位未连接” |
| `origin` 给出真实 `lla` | 用 `enuToLatLon()` 把 ENU 转成经纬度；这是校验底图绝对位置的唯一依据 |
| 同时有 MQTT 与 UDP 车速 | 速度显示以 MQTT 为准，位置动画以 UDP 为准 |

## 四、屏幕侧实现（已落地）

| 位置 | 实现 |
|---|---|
| `assets/js/omo-data.js` | v1 接收机：车辆过滤、会话切换、seq 去重、原点换代、分包重组、清除包、500ms/3s/6s 超时；同时保留旧 v0 兼容分支 |
| `android/.../MainActivity.kt` | 原生 bind UDP 50050（2048 字节缓冲），解析 JSON 后以 `{ch:"lan",packet}` 经 `window.OmoPush` 推给页面；解析失败只计数 |
| `android/gecko-probe/.../GeckoProbeActivity.kt` | 同一套 UDP 接收，经应用内 `LocalFeedServer` 的 `/stream` SSE 推给页面（GeckoView 无 `evaluateJS`） |
| `tools/udp-bridge.mjs` | 开发用 UDP→SSE 桥接，**原样转发不改字段** |
| `tools/mock-vehicle.mjs` | 按 v1 发 origin/status/pose/global 分片 + MQTT 替身；`--drop`/`--fail`/`--frag-loss` 测异常 |
| `tools/test-omo-v1.mjs` | 接收机离线自检（`node tools/test-omo-v1.mjs`） |

### 本机自测（不用真车）

```bash
node tools/udp-bridge.mjs            # UDP 50050/9002 → SSE 8091
node tools/mock-vehicle.mjs          # v1 模拟车端
# 浏览器打开 车机屏原型.html?stream=http://127.0.0.1:8091/stream&view=map
# 或 adb emu redir add udp:50050:50050 后直接装 APK 收包
```

## 五、现场联调步骤

1. 屏幕与 firefly 同一网段（`192.168.1.100` / `192.168.1.101`），车机上电。
2. 先在屏幕或同网段电脑跑车端给的 `udp_receiver.py --source 192.168.1.101 --raw` 看有没有包（注意它和 APK 争用 50050，测完退出）。
3. 装 APK（系统 WebView 正常用主包；崩过用 gecko-probe 包），看顶栏：定位 Hz、路线点数、MQTT 状态。
4. 第一包有效 `origin` 到手后记录 `lla` —— 用它校验 `park-scene-data.js` 的绝对位置（此前 OSM 坐标落在内蒙古，差约 1000 km）。

## 六、仍待确认

1. `map_version` 何时从 `unknown` 切到正式版本号（叠合规底图前必须定）。
2. 车端是否启用 `local` 流（默认关闭，屏幕已支持）。
3. `gps_origin` 的真实值（等车端上电第一包 `origin`）。

## 七、安全

- 屏幕只订阅 MQTT、只收 UDP，绝不发布控制 Topic、不回任何 UDP 报文。
- Broker 账号密码不进仓库、不写进页面源码；协议本身无认证与加密，只在受信局域网使用。
