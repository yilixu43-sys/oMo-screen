# 打包 APK（一步到位版）

> 页面（`车机屏原型.html` + `assets/`）是打进 APK 的，所以**改任何页面都要重建**，否则车上还是老界面。

---

## 一、最快的一条命令

**Git Bash**（`./gradlew` 是 sh 脚本）：

```bash
cd D:/dev/my-website/android
export JAVA_HOME="C:/Users/Xuyili/.gradle/jdks/jdk-25.0.5.1+2"   # 必须是 JDK 25
./gradlew :app:assembleDebug --no-configuration-cache
```

**PowerShell**（最常用，注意三处：`cd` 不能带 `/d`、环境变量用 `$env:`、执行当前目录程序要 `.\`）：

```powershell
cd D:\dev\my-website\android
$env:JAVA_HOME = "C:\Users\Xuyili\.gradle\jdks\jdk-25.0.5.1+2"
.\gradlew.bat :app:assembleDebug --no-configuration-cache
```

**CMD**：

```bat
cd /d D:\dev\my-website\android
set JAVA_HOME=C:\Users\Xuyili\.gradle\jdks\jdk-25.0.5.1+2
gradlew.bat :app:assembleDebug --no-configuration-cache
```

产物：

```
android/app/build/outputs/apk/debug/app-debug.apk
```

耗时约 50 秒（增量）。

### PowerShell 里最容易踩的三个坑

| 写法 | 报错 | 正确 |
|---|---|---|
| `cd /d D:\xxx` | `找不到接受实际参数"/d"的位置形式参数` | `cd D:\xxx`（`/d` 只有 CMD 有） |
| `export JAVA_HOME=...` | `export 不是可识别的 cmdlet` | `$env:JAVA_HOME = "..."` |
| `gradlew.bat ...` | `无法将"gradlew.bat"项识别为 cmdlet` | `.\gradlew.bat ...`（PS 不搜当前目录） |

另外 PS 5.1 **不支持 `&&`**，一屏写多条命令用 `;` 连接。

---

## 二、两个必须记住的点

**1. JDK 必须是 25，不是系统默认的 11**

工程用 AGP 9.5.1 / Gradle 9.6，要求 JDK 25。命令行 `java -version` 默认是 11，所以必须显式设 `JAVA_HOME`，否则报 `Unsupported class file major version` 或 AGP 版本错误。

JDK 位置：`C:\Users\Xuyili\.gradle\jdks\jdk-25.0.5.1+2`

**2. 永远带 `--no-configuration-cache`**

`local.properties` 里的 MQTT 参数是通过 BuildConfig 注入的，配置缓存会让改动**不生效**，表现为"明明改了 Broker 还是连旧的"。加这个参数最稳。

订单/计费接口的地址与令牌也走同一份 `local.properties`（两个包共用），留空就是不接后端：

```properties
omo.api.base=http://106.52.77.123:8080
omo.api.token=<后端下发的设备令牌>
```

填完必须带 `--no-configuration-cache` 重建，包内 `BuildConfig.API_BASE` / `API_TOKEN` 才会更新。

---

## 三、确认新页面真的进去了

打包成功不代表页面是新的，用这条命令验证（`assets/index.html` 就是打包后的页面）：

```bash
cd D:/dev/my-website/android/app/build/outputs/apk/debug
unzip -p app-debug.apk assets/index.html | grep -c 音响                     # 应为 1（新明亮大字版界面）
unzip -p app-debug.apk assets/assets/js/nav3d.js | grep -c makeTreeSprite   # 应为 2（3D 场景新代码）
unzip -p app-debug.apk assets/assets/js/nav3d.js | grep -c drawFog          # 应为 0（白雾带已移除）
unzip -p app-debug.apk assets/assets/js/omo-trip.js | grep -c fromEnvironment # 应为 3（订单接口客户端）
```

- 依次返回 **1 / 2 / 0 / 3** → 是新页面、新 3D 场景（白雾带已移除）、订单接口都在

也可以直接比对大小与哈希（2026-12-31，1.0.7-board1）：

```bash
unzip -p app-debug.apk assets/index.html | wc -c            # 应为 39055
unzip -p app-debug.apk assets/assets/js/nav3d.js | wc -c     # 应为 48404
unzip -p app-debug.apk assets/assets/js/omo-trip.js | wc -c  # 应为 9645
unzip -p app-debug.apk assets/index.html | sha256sum          # 应与 车机屏原型.html 一致
ls -la D:/dev/my-website/车机屏原型.html                      # 两边应一致
ls -la D:/dev/my-website/assets/js/nav3d.js                  # 两边应一致
```

> `preparePassengerAssets` / `prepareGeckoAssets` 会先清空生成目录再复制根目录 `assets/`，删掉的资源不会残留在 APK 里。

---

## 四、装到屏上

```bash
adb connect <屏幕IP>:5555          # 若走网络调试
adb install -r app-debug.apk
adb shell am force-stop com.omo.passenger
adb shell am start -n com.omo.passenger/.MainActivity
```

> `-r` 覆盖安装，数据保留。版本号没变也能装（同 versionCode 替换）。

---

## 五、要不要改版本号

`android/app/build.gradle.kts`：

```kotlin
versionCode = 7
versionName = "1.0.6-board1"
```

现场经常要区分"装的是哪一版"，建议每次给外部发版就 +1：

```kotlin
versionCode = 7
versionName = "1.0.6-board1"
```

改完必须重新打包（第 1 步）。安装后可在屏上「设置 → 应用信息」核对版本。

---

## 六、常见报错

| 报错 | 原因 / 处理 |
|---|---|
| `Unsupported class file major version 69` | `JAVA_HOME` 指到 JDK 11 了，改回 JDK 25 |
| AGP 提示需要 Java 25 | 同上 |
| `local.properties` 里的 Broker 不生效 | 少了 `--no-configuration-cache` |
| `SDK location not found` | `local.properties` 的 `sdk.dir` 丢了，重新指到 `C:\Users\Xuyili\AppData\Local\Android\Sdk` |
| 装上去界面没变 | 页面没进包，按第三节验证；或装完没 `force-stop` |
| 屏上白屏/闪退 | 先看是不是 WebView 系统组件缺失，见 `deliverables/WebView闪退处置/README.md` |
