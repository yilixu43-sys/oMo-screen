package com.omo.passenger

import android.content.pm.ApplicationInfo
import android.os.Bundle
import android.util.Log
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.webkit.WebViewAssetLoader
import org.json.JSONObject
import java.io.ByteArrayInputStream
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.HttpURLConnection
import java.net.Inet4Address
import java.net.InetSocketAddress
import java.net.NetworkInterface
import java.net.SocketTimeoutException
import java.net.URL
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

/**
 * 乘客屏外壳：只负责把车端数据搬到页面，不下发任何控制指令。
 *
 * 数据入口两条，都汇到页面的 window.OmoPush：
 *   1) UDP 50050 —— RK3588 主动推的位姿、原点、路线状态（20Hz）
 *   2) httpGet    —— route.path_url 指向的完整路径点
 *
 * 路径为什么由原生拉：页面跑在 https://appassets.androidplatform.net 下，
 * 直接 fetch http://车端/path 会被 mixedContentMode 拦掉。
 */
class MainActivity : AppCompatActivity() {
    companion object {
        private const val TAG = "OmoPassenger"
        private const val UDP_PORT = 50050
        private const val MAX_PACKET = 2048
        private const val HTTP_TIMEOUT_MS = 6000
    }

    private lateinit var web: WebView

    private var udpSocket: DatagramSocket? = null
    private var udpThread: Thread? = null
    private val udpRunning = AtomicBoolean(false)
    private val rxCount = AtomicLong(0)
    private val badCount = AtomicLong(0)
    private var lastRxAt = 0L

    @Volatile private var udpError = ""
    @Volatile private var pageReady = false

    private var mqtt: MqttFeed? = null

    private val debuggable: Boolean
        get() = (applicationInfo.flags and ApplicationInfo.FLAG_DEBUGGABLE) != 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        WindowCompat.setDecorFitsSystemWindows(window, false)
        web = WebView(this)
        setContentView(web)
        web.settings.apply {
            javaScriptEnabled = true
            useWideViewPort = true
            loadWithOverviewMode = false
            allowFileAccess = false
            allowContentAccess = false
            mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        }
        web.addJavascriptInterface(Bridge(), "OmoNative")

        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this)).build()
        web.webViewClient = object : WebViewClient() {
            override fun onPageFinished(view: WebView, url: String) {
                // 页面脚本执行完才会调 Bridge.pageReady()，这里只是兜底
                pageReady = true
                view.postDelayed({
                    android.util.Log.i("Viewport", "native=" + view.width + "x" + view.height + " density=" + resources.displayMetrics.density + " padding=" + view.paddingLeft + "," + view.paddingTop)
                    view.evaluateJavascript("(function(){var r=document.getElementById('device').getBoundingClientRect(),v=visualViewport;return JSON.stringify({inner:[innerWidth,innerHeight],dpr:devicePixelRatio,visual:[v.width,v.height,v.scale],rect:[r.x,r.y,r.width,r.height]})})()") { android.util.Log.i("Viewport", it) }
                }, 1000)
            }
            override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) = true
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse {
                return loader.shouldInterceptRequest(request.url)
                    ?: WebResourceResponse("text/plain", "UTF-8", 403, "Blocked", emptyMap(), ByteArrayInputStream(byteArrayOf()))
            }
        }
        web.loadUrl("https://appassets.androidplatform.net/assets/index.html")
    }

    /* ---------- 页面侧的 JS 接口 ---------- */
    private inner class Bridge {
        @JavascriptInterface
        fun isDebuggable(): Boolean = debuggable

        /** 页面脚本就绪后才开始往页面推包，避免白跑一遍 evaluateJavascript */
        @JavascriptInterface
        fun pageReady() {
            pageReady = true
            Log.i(TAG, "page ready")
            // 页面就绪时把当前链路状态补推一次：MQTT 常常比页面先连上，
            // 那一次状态推送会打在页面还没监听的时候，不补推页面就一直显示"未连接"
            mqtt?.let { feed ->
                val msg = JSONObject().put("ch", "sys").put("mqtt", feed.state).toString()
                callJs("window.OmoPush && window.OmoPush($msg)")
            }
        }

        /** 自检用：端口是否在收、收了多少、错在哪 */
        @JavascriptInterface
        fun info(): String = JSONObject().apply {
            put("debuggable", debuggable)
            put("udpPort", UDP_PORT)
            put("udpRunning", udpRunning.get())
            put("rx", rxCount.get())
            put("bad", badCount.get())
            put("ageMs", if (lastRxAt == 0L) -1 else System.currentTimeMillis() - lastRxAt)
            put("error", udpError)
            put("mqtt", JSONObject(mqtt?.info() ?: "{}"))
        }.toString()

        /** 异步拉 HTTP，结果通过 window.__omoHttpDone 回给页面 */
        @JavascriptInterface
        fun httpGet(url: String, id: String) {
            Thread({ doHttpGet(url, id) }, "omo-http").apply { isDaemon = true; start() }
        }

        /** 订单/计费接口用：支持方法、请求头与 JSON 体，结果同样走 window.__omoHttpDone */
        @JavascriptInterface
        fun httpJson(method: String, url: String, headersJson: String, body: String, id: String) {
            Thread({ doHttpJson(method, url, headersJson, body, id) }, "omo-http").apply { isDaemon = true; start() }
        }

        /**
         * 页面启动时读取运行配置：
         *   apiBase / apiToken / vehicleId —— 订单计费后端（local.properties 的 omo.api.*）
         *   screenIp —— 本机局域网 IPv4，用于提示「车端固定发往 192.168.1.100，本机不是这个地址就收不到位姿」
         */
        @JavascriptInterface
        fun getConfig(): String = JSONObject().apply {
            put("apiBase", BuildConfig.API_BASE)
            put("apiToken", BuildConfig.API_TOKEN)
            put("vehicleId", BuildConfig.MQTT_DEVICE_ID)
            put("screenIp", localIpv4())
        }.toString()

        @JavascriptInterface
        fun log(msg: String) {
            Log.i(TAG, msg)
        }
    }

    private fun doHttpGet(url: String, id: String) {
        var conn: HttpURLConnection? = null
        var status = 0
        var body = ""
        try {
            conn = (URL(url).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = HTTP_TIMEOUT_MS
                readTimeout = HTTP_TIMEOUT_MS
                useCaches = false
                setRequestProperty("Accept", "application/json")
            }
            status = conn.responseCode
            if (status in 200..299) {
                body = conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            }
        } catch (e: Exception) {
            status = 0
            body = e.message ?: e.javaClass.simpleName
            Log.w(TAG, "httpGet $url -> $body")
        } finally {
            conn?.disconnect()
        }
        callJs(
            "window.__omoHttpDone && window.__omoHttpDone(" +
                JSONObject.quote(id) + "," + status + "," + JSONObject.quote(body) + ")"
        )
    }

    private fun doHttpJson(method: String, url: String, headersJson: String, body: String, id: String) {
        var conn: HttpURLConnection? = null
        var status = 0
        var resp = ""
        try {
            val m = method.uppercase()
            conn = (URL(url).openConnection() as HttpURLConnection).apply {
                requestMethod = m
                connectTimeout = HTTP_TIMEOUT_MS
                readTimeout = HTTP_TIMEOUT_MS
                useCaches = false
                instanceFollowRedirects = false
                setRequestProperty("Accept", "application/json")
            }
            if (headersJson.isNotBlank()) {
                val h = JSONObject(headersJson)
                h.keys().forEach { k -> conn!!.setRequestProperty(k, h.optString(k)) }
            }
            if (body.isNotEmpty() && m != "GET") {
                conn!!.doOutput = true
                conn!!.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            }
            status = conn!!.responseCode
            val stream = if (status in 200..299) conn!!.inputStream else conn!!.errorStream
            resp = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
        } catch (e: Exception) {
            status = 0
            resp = e.message ?: e.javaClass.simpleName
            Log.w(TAG, "httpJson $method $url -> $resp")
        } finally {
            conn?.disconnect()
        }
        callJs(
            "window.__omoHttpDone && window.__omoHttpDone(" +
                JSONObject.quote(id) + "," + status + "," + JSONObject.quote(resp) + ")"
        )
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

    /* ---------- UDP 50050：车端主动推，屏幕只收不回 ---------- */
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

                // 车端发来的必须是 JSON 对象；解析不了的直接计数丢弃，不让页面去容错
                val packet = try {
                    JSONObject(text)
                } catch (e: Exception) {
                    badCount.incrementAndGet()
                    continue
                }
                rxCount.incrementAndGet()
                lastRxAt = System.currentTimeMillis()

                if (!pageReady) continue
                val wrapped = JSONObject()
                    .put("ch", "lan")
                    .put("rx", lastRxAt)
                    .put("packet", packet)
                    .toString()
                // wrapped 是合法 JSON，同时就是合法 JS 对象字面量
                callJs("window.OmoPush && window.OmoPush($wrapped)")
            }
            Log.i(TAG, "udp thread exit")
        }, "omo-udp").apply {
            isDaemon = true
            start()
        }
        Log.i(TAG, "UDP listening on $UDP_PORT")
    }

    private fun stopUdp() {
        udpRunning.set(false)
        try { udpSocket?.close() } catch (e: Exception) { /* 已关闭 */ }
        udpSocket = null
        udpThread = null
    }

    /* ---------- 公网 MQTT：只订阅车辆基础状态 ---------- */
    private fun startMqtt() {
        if (mqtt != null) return
        val feed = MqttFeed(
            host = BuildConfig.MQTT_HOST,
            port = BuildConfig.MQTT_PORT,
            user = BuildConfig.MQTT_USER,
            pass = BuildConfig.MQTT_PASS,
            deviceId = BuildConfig.MQTT_DEVICE_ID,
            onState = { s ->
                // 链路状态单独一条通道，页面据此区分"没连上"和"连上了但车没上报"
                val msg = JSONObject().put("ch", "sys").put("mqtt", s).toString()
                callJs("window.OmoPush && window.OmoPush($msg)")
            }
        ) { packet ->
            // 已经连着但页面还没就绪就先丢，2 秒后就有下一帧，不做缓存
            if (pageReady) {
                val wrapped = JSONObject()
                    .put("ch", "mqtt")
                    .put("rx", System.currentTimeMillis())
                    .put("packet", packet)
                    .toString()
                // wrapped 是合法 JSON，同时就是合法 JS 对象字面量
                callJs("window.OmoPush && window.OmoPush($wrapped)")
            }
        }
        mqtt = feed
        feed.start()
    }

    private fun stopMqtt() {
        mqtt?.stop()
        mqtt = null
    }

    private fun callJs(script: String) {
        web.post {
            try {
                web.evaluateJavascript(script, null)
            } catch (e: Exception) {
                Log.w(TAG, "evaluateJavascript: ${e.message}")
            }
        }
    }

    override fun onWindowFocusChanged(hasFocus: Boolean) {
        super.onWindowFocusChanged(hasFocus)
        if (hasFocus) WindowInsetsControllerCompat(window, window.decorView).apply {
            hide(WindowInsetsCompat.Type.systemBars())
            systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        }
    }

    override fun onResume() {
        super.onResume()
        // 回到前台立刻恢复收包；车端每 5/10 秒重发原点和路线，不必补缓存
        startUdp()
        // MQTT 也在这里重连：从后台回来时 socket 可能已被系统回收
        startMqtt()
    }

    override fun onDestroy() {
        stopUdp()
        stopMqtt()
        web.destroy()
        super.onDestroy()
    }
}
