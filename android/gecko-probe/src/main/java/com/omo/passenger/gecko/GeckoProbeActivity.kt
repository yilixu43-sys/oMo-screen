package com.omo.passenger.gecko

import android.content.pm.ApplicationInfo
import android.os.Bundle
import android.util.Log
import android.view.Gravity
import android.view.WindowManager
import android.widget.ScrollView
import android.widget.TextView
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject
import org.mozilla.geckoview.GeckoRuntime
import org.mozilla.geckoview.GeckoSession
import org.mozilla.geckoview.GeckoView
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.SocketTimeoutException
import java.net.URLEncoder
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * 自带渲染引擎的探针版：页面跑在 GeckoView（Firefox 内核，随 APK 打包）里，
 * 完全不碰车机的系统 WebView，用来验证「开不了是系统 WebView 的锅，还是我们页面的锅」。
 *
 * 与正式包的区别只有渲染引擎；数据通路一致：
 *   UDP 50050 → 原生 → 本地 SSE → 页面（页面本来就支持 ?stream=）
 *   MQTT      → 原生 → 本地 SSE → 页面
 *   路径      → 车端 HTTP → 本地代理 → 页面（顺带解决 CORS）
 */
class GeckoProbeActivity : AppCompatActivity() {

    companion object {
        private const val TAG = "OmoGecko"
        private const val UDP_PORT = 50050
        private const val MAX_PACKET = 2048
        private const val LOCAL_PORT = 18999
    }

    private var geckoView: GeckoView? = null
    private var session: GeckoSession? = null
    private var runtime: GeckoRuntime? = null
    private var feed: LocalFeedServer? = null
    private var localPort = 0

    private var udpSocket: DatagramSocket? = null
    private var udpThread: Thread? = null
    private val udpRunning = AtomicBoolean(false)
    private val rxCount = AtomicLong(0)
    private val badCount = AtomicLong(0)
    private var lastRxAt = 0L

    @Volatile private var udpError = ""
    private var mqtt: MqttFeed? = null

    private val debuggable: Boolean
        get() = (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        WindowCompat.setDecorFitsSystemWindows(window, false)

        // 1) 本地服务先起：页面要靠它拿资源、事件流和路径代理
        val server = LocalFeedServer(
            assets,
            apiBase = BuildConfig.API_BASE,
            apiToken = BuildConfig.API_TOKEN,
            vehicleId = BuildConfig.MQTT_DEVICE_ID,
            screenIp = localIpv4()
        )
        localPort = server.start(LOCAL_PORT)
        if (localPort == 0) {
            showFatal(RuntimeException("本地端口被占用，无法启动页面服务"))
            return
        }
        feed = server
        // 页面连上事件流后补推一次链路状态，否则顶栏会一直停在「未连接」
        server.onClientConnected = { pushLinkState() }

        // 2) 自带引擎
        try {
            val rt = GeckoRuntime.create(this)
            runtime = rt

            val view = GeckoView(this)
            geckoView = view
            val s = GeckoSession()
            session = s
            s.open(rt)

            s.progressDelegate = object : GeckoSession.ProgressDelegate {
                override fun onPageStart(session: GeckoSession, url: String) {
                    Log.i(TAG, "loading $url")
                }

                override fun onPageStop(session: GeckoSession, success: Boolean) {
                    Log.i(TAG, "page stop success=$success")
                }
            }

            view.setSession(s)
            setContentView(view)

            s.loadUri(pageUrl())
            Log.i(TAG, "loadUri ${pageUrl()}  debuggable=$debuggable")
        } catch (t: Throwable) {
            showFatal(t)
            return
        }
    }

    /**
     * 页面地址：走自己的本地服务，同源，页面里的 fetch 和 SSE 都不用处理跨域。
     *
     * 注意页面的优先级是 stream > demo（omo-data 之外在页面初始化里判定），
     * 两个参数同时给会走真实数据流、演示数据被跳过，所以这里二选一。
     */
    private fun pageUrl(): String {
        val demo = intent.getBooleanExtra("demo", false)
        val view = intent.getStringExtra("view")
        val q = StringBuilder(if (demo) "?demo=1" else "?stream=http%3A%2F%2F127.0.0.1%3A$localPort%2Fstream")
        if (!view.isNullOrEmpty()) q.append("&view=").append(view)
        return "http://127.0.0.1:$localPort/index.html$q"
    }

    /** 引擎都起不来时把原因留在屏幕上，别再让人猜 */
    private fun showFatal(t: Throwable) {
        val sb = StringBuilder()
        sb.append("自带引擎启动失败\n\n")
        sb.append(t.javaClass.name).append("\n")
        sb.append(t.message ?: "").append("\n\n")
        var c: Throwable? = t.cause
        var i = 0
        while (c != null && i < 6) {
            sb.append("caused by ").append(c.javaClass.name).append(": ")
                .append(c.message ?: "").append("\n")
            c = c.cause
            i++
        }
        Log.e(TAG, "gecko init failed", t)
        val tv = TextView(this).apply {
            text = sb.toString()
            setTextIsSelectable(true)
            setPadding(48, 48, 48, 48)
            gravity = Gravity.TOP or Gravity.START
            textSize = 15f
            setTextColor(0xFFFFFFFF.toInt())
            setBackgroundColor(0xFF1B1F22.toInt())
        }
        setContentView(ScrollView(this).apply { addView(tv) })
    }

    /** 链路状态单独一条通道，页面据此区分「没连上」和「连上了但车没上报」 */
    private fun pushLinkState() {
        val state = mqtt?.state ?: "idle"
        feed?.broadcast(JSONObject().put("ch", "sys").put("mqtt", state).toString())
    }

    /* ---------- UDP 50050 ---------- */

    private fun startUdp() {
        if (udpRunning.get()) return
        udpError = ""
        try {
            val socket = DatagramSocket(null)
            socket.reuseAddress = true
            socket.bind(InetSocketAddress(UDP_PORT))
            socket.soTimeout = 1000
            udpSocket = socket
        } catch (e: Exception) {
            udpError = "UDP $UDP_PORT 绑定失败：" + (e.message ?: e.javaClass.simpleName)
            Log.e(TAG, udpError)
            return
        }
        udpRunning.set(true)
        udpThread = Thread({
            val socket = udpSocket ?: return@Thread
            val buf = ByteArray(MAX_PACKET)
            while (udpRunning.get()) {
                val pkt = DatagramPacket(buf, buf.size)
                try {
                    socket.receive(pkt)
                } catch (e: SocketTimeoutException) {
                    continue
                } catch (e: Exception) {
                    if (udpRunning.get()) Log.w(TAG, "udp receive: ${e.message}")
                    break
                }
                val text = String(pkt.data, 0, pkt.length, Charsets.UTF_8).trim()
                if (text.isEmpty()) continue
                val packet = try {
                    JSONObject(text)
                } catch (e: Exception) {
                    badCount.incrementAndGet()
                    continue
                }
                rxCount.incrementAndGet()
                lastRxAt = System.currentTimeMillis()

                val wrapped = JSONObject()
                    .put("ch", "lan")
                    .put("rx", lastRxAt)
                    .put("packet", rewriteRoute(packet))
                    .toString()
                feed?.broadcast(wrapped)
            }
            Log.i(TAG, "udp thread exit")
        }, "omo-udp-gecko").apply {
            isDaemon = true
            start()
        }
        Log.i(TAG, "UDP listening on $UDP_PORT")
    }

    /**
     * 车端给的 path_url 是 http://192.168.1.101:8081/...，
     * 页面从 127.0.0.1 访问它是跨域；改成本地代理地址，由原生去拉。
     */
    private fun rewriteRoute(packet: JSONObject): JSONObject {
        if (packet.optString("t") != "route") return packet
        val url = packet.optString("path_url")
        if (url.isEmpty()) return packet
        val proxied = "http://127.0.0.1:$localPort/path?u=" + URLEncoder.encode(url, "UTF-8")
        packet.put("path_url", proxied)
        return packet
    }

    private fun stopUdp() {
        udpRunning.set(false)
        try { udpSocket?.close() } catch (e: Exception) { }
        udpSocket = null
        udpThread = null
    }

    /* ---------- MQTT ---------- */

    private fun startMqtt() {
        if (mqtt != null) return
        val m = MqttFeed(
            host = BuildConfig.MQTT_HOST,
            port = BuildConfig.MQTT_PORT,
            user = BuildConfig.MQTT_USER,
            pass = BuildConfig.MQTT_PASS,
            deviceId = BuildConfig.MQTT_DEVICE_ID,
            onState = { s ->
                feed?.broadcast(JSONObject().put("ch", "sys").put("mqtt", s).toString())
            }
        ) { packet ->
            feed?.broadcast(
                JSONObject()
                    .put("ch", "mqtt")
                    .put("rx", System.currentTimeMillis())
                    .put("packet", packet)
                    .toString()
            )
        }
        mqtt = m
        m.start()
    }

    private fun stopMqtt() {
        mqtt?.stop()
        mqtt = null
    }

    /** 本机局域网 IPv4（排除回环与 169.254 链路本地地址）；取不到返回空串 */
    private fun localIpv4(): String {
        try {
            val ifaces = NetworkInterface.getNetworkInterfaces() ?: return ""
            for (ni in java.util.Collections.list(ifaces)) {
                if (!ni.isUp || ni.isLoopback) continue
                for (addr in java.util.Collections.list(ni.inetAddresses)) {
                    if (addr is Inet4Address && !addr.isLoopbackAddress) {
                        val s = addr.hostAddress ?: continue
                        if (s.startsWith("169.254.")) continue
                        return s
                    }
                }
            }
        } catch (e: Exception) {
            Log.w(TAG, "localIpv4: ${e.message}")
        }
        return ""
    }

    /* ---------- 生命周期 ---------- */

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) WindowInsetsControllerCompat(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
    }

    override fun onResume() {
        super.onResume()
        startUdp()
        startMqtt()
    }

    override fun onDestroy() {
        stopUdp()
        stopMqtt()
        feed?.stop()
        feed = null
        try { session?.close() } catch (e: Exception) { }
        session = null
        super.onDestroy()
    }
}
