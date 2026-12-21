#!/usr/bin/env bash
# 车机 WebView 闪退体检：定位 libmonochrome_64.so not found 的确切原因
#
# 用法：bash tools/webview-doctor.sh
# 前提：已装 adb，屏幕用 USB 或网络调试连上（adb devices 能看到设备）
#
# 输出最后会给出结论和对应的修法，把整段输出贴回群里即可。

set -u
ADB=${ADB:-adb}

if ! command -v "$ADB" >/dev/null 2>&1; then
  echo "找不到 adb。请把 platform-tools 加进 PATH，或用 ADB=/path/to/adb bash tools/webview-doctor.sh"
  exit 1
fi

DEV=$("$ADB" devices | awk 'NR>1 && $2=="device" {print $1; exit}')
if [ -z "${DEV:-}" ]; then
  echo "没有连上的设备。先 adb devices 看一下，必要时 adb connect <ip>:5555"
  exit 1
fi

sh() { "$ADB" -s "$DEV" shell "$@" 2>/dev/null | tr -d '\r'; }

echo "=============================================================="
echo " 车机 WebView 体检  $(date '+%Y-%m-%d %H:%M:%S')"
echo " 设备：$DEV"
echo "=============================================================="

echo
echo "--- 1. 系统与架构 ---"
MODEL=$(sh getprop ro.product.model)
ANDROID=$(sh getprop ro.build.version.release)
SDK=$(sh getprop ro.build.version.sdk)
ABI=$(sh getprop ro.product.cpu.abi)
ABILIST=$(sh getprop ro.product.cpu.abilist)
ABI64=$(sh getprop ro.product.cpu.abilist64)
ZYGOTE=$(sh getprop ro.zygote)
echo "型号        : $MODEL"
echo "Android     : $ANDROID (API $SDK)"
echo "主 ABI      : $ABI"
echo "abilist     : $ABILIST"
echo "abilist64   : ${ABI64:-<空>}"
echo "zygote      : $ZYGOTE"

echo
echo "--- 2. WebView 提供者 ---"
sh dumpsys webviewupdate | grep -iE "Current WebView package|Version name|Version code|Valid package|Fallback|Multi-process|Shared WebView" | sed 's/^[[:space:]]*//'
PKGS=$(sh pm list packages | sed 's/^package://')
echo
echo "相关包："
echo "$PKGS" | grep -iE "webview|trichrome|chrome" | sed 's/^/  /' || echo "  （一个都没有）"

echo
echo "--- 3. 提供者的 native 库 ---"
for p in $(echo "$PKGS" | grep -iE "webview|trichrome"); do
  echo "### $p"
  DUMP=$(sh pm dump "$p")
  echo "$DUMP" | grep -iE "primaryCpuAbi|codePath=|nativeLibraryDir=|versionName=|versionCode=" | head -6 | sed 's/^[[:space:]]*//'
  LIBDIR=$(echo "$DUMP" | grep -i "nativeLibraryDir=" | head -1 | sed 's/.*nativeLibraryDir=//' | tr -d ' ')
  if [ -n "${LIBDIR:-}" ]; then
    echo "  lib 目录内容："
    sh ls -l "$LIBDIR" | sed 's/^/    /' | head -20
    if sh ls "$LIBDIR" | grep -q "libmonochrome_64.so"; then
      echo "  → libmonochrome_64.so 存在"
    else
      echo "  → 缺 libmonochrome_64.so"
    fi
  else
    echo "  （拿不到 nativeLibraryDir，可能需要 root）"
  fi
  echo
done

echo "--- 4. 存储与权限 ---"
sh df -h /data | sed 's/^/  /'
echo "SELinux: $(sh getenforce)"

echo
echo "--- 5. 主 APK 当前状态 ---"
sh pm dump com.omo.passenger 2>/dev/null | grep -iE "versionName|primaryCpuAbi|codePath=" | head -3 | sed 's/^[[:space:]]*//' || echo "  com.omo.passenger 未安装"
echo "已装的鸥眸相关包："
echo "$PKGS" | grep -i "omo.passenger" | sed 's/^/  /' || echo "  （无）"

echo
echo "=============================================================="
echo " 结论"
echo "=============================================================="

HAS_TRI_LIB=$(echo "$PKGS" | grep -ci "trichromelibrary")
HAS_WV=$(echo "$PKGS" | grep -c "com.google.android.webview")
HAS_CHROME=$(echo "$PKGS" | grep -c "com.android.chrome")

if [ "$HAS_TRI_LIB" -gt 0 ] && [ "$HAS_WV" -gt 0 ]; then
  echo "• 系统用的是 Trichrome 方案：WebView 的 .so 在单独的 trichromelibrary 包里。"
  echo "  两个包都在，说明是包内 64 位库本身缺失或损坏 → 走修法 A：重装匹配版本的 TrichromeLibrary。"
elif [ "$HAS_TRI_LIB" -eq 0 ] && [ "$HAS_WV" -gt 0 ]; then
  echo "• 有 WebView 但没有 trichromelibrary —— 这正是 libmonochrome_64.so not found 的典型原因。"
  echo "  → 修法 A：装上与日志里一致的 599308033 版本 TrichromeLibrary，装完清一次 WebView 数据即可。"
elif [ "$HAS_WV" -eq 0 ]; then
  echo "• 设备上根本没有 com.google.android.webview —— 系统 WebView 已被裁掉。"
  echo "  → 修法 A：装一个与系统架构匹配的独立 WebView APK；或直接用修法 C（自带引擎 APK）。"
else
  echo "• 情况不典型，请把上面 1~3 段完整输出发出来。"
fi

if [ -z "${ABI64:-}" ]; then
  echo "• 注意：这台设备没有 64 位 ABI（纯 32 位系统），但崩溃信息里请求的是 libmonochrome_64.so，"
  echo "  说明系统 64/32 位配置不一致，属于厂商 ROM 问题，不建议在应用侧绕，直接用修法 C。"
else
  echo "• 设备支持 64 位（$ABI64），应用进程按 64 位跑，所以它要 libmonochrome_64.so。"
fi

cat <<'EOF'

可选修法（按代价从低到高）：

  A. 修系统 WebView（最快，5 分钟，成功率取决于能否拿到对应版本安装包）
     adb install -r -d TrichromeLibrary-599308033.apk
     adb shell pm clear com.google.android.webview
     adb shell am force-stop com.omo.passenger
     装完再跑一次本脚本，确认 libmonochrome_64.so 出现。

  B. 让应用跑 32 位（仅当系统里 32 位库是好的）
     需要重新出一个 use32bitAbi 的包，且系统存在 32 位 WebView 库才有意义。

  C. 用自带引擎的探针 APK（不依赖系统 WebView）
     android/gecko-probe → 包名 com.omo.passenger.gecko，可与主 APK 共存。
     装上直接点开即可，闪退说明是 ROM 的图形/内存限制，与 WebView 无关。
EOF
