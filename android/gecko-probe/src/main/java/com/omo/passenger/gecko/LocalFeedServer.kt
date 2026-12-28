package com.omo.passenger.gecko

import android.content.res.AssetManager
import android.util.Log
import org.json.JSONObject
import java.io.BufferedInputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.InetAddress
import java.net.ServerSocket
import java.net.Socket
import java.net.URL
import java.net.URLDecoder
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicLong

/**
 * 只监听 127.0.0.1 的极小 HTTP 服务，替自带引擎（GeckoView）补几件事：
 *
 *   GET /index.html ...   把 APK 里的 assets 当静态站点发出去（同源，省掉一切跨域问题）
 *   GET /stream           SSE，把 UDP / MQTT 数据推给页面，格式与 tools/udp-bridge.mjs 一致
 *   GET /path?u=<url>     代理车端的路径接口：绕过 CORS，也绕开车端没配响应头的情况
 *   GET /api-config       订单/计费后端配置 {base, token, vehicleId}（为空表示未接后端）
 *   *   /api-proxy?u=<url> 代理订单/计费接口（GET/POST），转发 Authorization，绕开 CORS
 *
 * GeckoView 从 1xx 版本起移除了 evaluateJS，原生没法直接调用页面函数；
 * 走「页面自己连本地事件流」这条既有通道反而更稳，而且和网页端调试用同一套协议。
 */
class LocalFeedServer(
    private val assets: AssetManager,
    private val apiBase: String = "",
    private val apiToken: String = "",
    private val vehicleId: String = "",
    private val screenIp: String = ""
) {

    companion object {
        private const val TAG = "OmoFeedServer"
        private const val KEEPALIVE_MS = 15000L
        private const val HTTP_TIMEOUT_MS = 6000
    }

    private class Client(val out: OutputStream, val queue: LinkedBlockingQueue<String>)

    private val clients = CopyOnWriteArrayList<Client>()
    private var server: ServerSocket? = null
    private var acceptThread: Thread? = null
    private var port = 0

    /**
     * 有新页面连上事件流时回调。
     * MQTT 常常比页面先连上，那一次状态帧打在没人听的时候，
     * 不补推页面就一直显示「未连接」—— WebView 版踩过同样的坑。
     */
    var onClientConnected: (() -> Unit)? = null

    val rxFrames = AtomicLong(0)
    val pathRequests = AtomicLong(0)
    val pathErrors = AtomicLong(0)

    /** 起服务；给定端口被占就往后试几个 */
    fun start(preferred: Int = 18999): Int {
        for (p in preferred until preferred + 8) {
            try {
                val s = ServerSocket(p, 4, InetAddress.getByName("127.0.0.1"))
                server = s
                port = s.localPort
                break
            } catch (e: Exception) {
                Log.w(TAG, "端口 $p 不可用：${e.message}")
            }
        }
        if (server == null) {
            Log.e(TAG, "没有可用端口，本地服务未启动")
            return 0
        }
        acceptThread = Thread({
            while (true) {
                val sock = try {
                    server?.accept() ?: break
                } catch (e: Exception) {
                    break
                }
                Thread({ handle(sock) }, "omo-http-conn").apply { isDaemon = true; start() }
            }
        }, "omo-http-accept").apply {
            isDaemon = true
            start()
        }
        Log.i(TAG, "本地服务 http://127.0.0.1:$port/")
        return port
    }

    fun stop() {
        clients.forEach { try { it.out.close() } catch (e: Exception) { } }
        clients.clear()
        try { server?.close() } catch (e: Exception) { }
        server = null
        acceptThread = null
    }

    /** 推给所有已连上的页面 */
    fun broadcast(json: String) {
        val frame = "data: $json\n\n"
        rxFrames.incrementAndGet()
        clients.forEach { c ->
            if (!c.queue.offer(frame)) {
                // 页面卡住时丢掉旧帧，不能让队列无限长
                c.queue.poll()
                c.queue.offer(frame)
            }
        }
    }

    private fun handle(sock: Socket) {
        try {
            sock.soTimeout = 30000
            val input = BufferedInputStream(sock.getInputStream())
            val head = readHead(input) ?: run { sock.close(); return }
            val lines = head.lineSequence().toList()
            val requestLine = lines.firstOrNull() ?: ""
            val parts = requestLine.split(' ')
            if (parts.size < 2) { sock.close(); return }
            val method = parts[0].uppercase()
            val path = parts[1]
            val headers = HashMap<String, String>()
            for (ln in lines.drop(1)) {
                val k = ln.indexOf(':')
                if (k > 0) headers[ln.substring(0, k).trim().lowercase()] = ln.substring(k + 1).trim()
            }

            when {
                path.startsWith("/stream") -> sse(sock)
                path.startsWith("/path") -> proxy(sock, path)
                path.startsWith("/api-config") -> {
                    val body = JSONObject()
                        .put("base", apiBase)
                        .put("token", apiToken)
                        .put("vehicleId", vehicleId)
                        .put("screenIp", screenIp)
                        .toString()
                    respond(sock, 200, "application/json; charset=utf-8", body.toByteArray())
                }
                path.startsWith("/api-proxy") -> proxyApi(sock, method, path, headers, input)
                path.startsWith("/health") -> {
                    val body = "{\"ok\":true,\"port\":$port,\"clients\":${clients.size}," +
                        "\"frames\":${rxFrames.get()},\"path\":${pathRequests.get()},\"pathErr\":${pathErrors.get()}}"
                    respond(sock, 200, "application/json; charset=utf-8", body.toByteArray())
                }
                else -> asset(sock, path)
            }
        } catch (e: Exception) {
            Log.w(TAG, "连接处理失败：${e.message}")
            try { sock.close() } catch (x: Exception) { }
        }
    }

    /* ---------- SSE ---------- */

    private fun sse(sock: Socket) {
        val out = sock.getOutputStream()
        val header = "HTTP/1.1 200 OK\r\n" +
            "Content-Type: text/event-stream; charset=utf-8\r\n" +
            "Cache-Control: no-cache, no-store\r\n" +
            "Connection: keep-alive\r\n" +
            "Access-Control-Allow-Origin: *\r\n\r\n"
        out.write(header.toByteArray())
        out.write("retry: 2000\n\n".toByteArray())
        out.flush()

        val client = Client(out, LinkedBlockingQueue())
        clients.add(client)
        Log.i(TAG, "页面已连上事件流，当前 ${clients.size} 个")
        try { onClientConnected?.invoke() } catch (e: Exception) { Log.w(TAG, "onClientConnected: ${e.message}") }

        // 这个线程只负责写；读方向不需要，客户端断开时写会抛异常
        try {
            while (true) {
                val frame = client.queue.poll(KEEPALIVE_MS, TimeUnit.MILLISECONDS)
                if (frame == null) {
                    out.write(": keepalive\n\n".toByteArray())
                } else {
                    out.write(frame.toByteArray())
                }
                out.flush()
            }
        } catch (e: Exception) {
            // 页面关闭或重连
        } finally {
            clients.remove(client)
            try { sock.close() } catch (e: Exception) { }
            Log.i(TAG, "事件流断开，剩余 ${clients.size} 个")
        }
    }

    /* ---------- 路径代理 ---------- */

    private fun proxy(sock: Socket, path: String) {
        pathRequests.incrementAndGet()
        val query = path.substringAfter('?', "")
        val target = query.split('&')
            .firstOrNull { it.startsWith("u=") }
            ?.substring(2)
            ?.let { URLDecoder.decode(it, "UTF-8") }

        if (target.isNullOrEmpty()) {
            respond(sock, 400, "application/json; charset=utf-8", "{\"error\":\"missing u\"}".toByteArray())
            return
        }

        var status = 502
        var body = "{\"error\":\"proxy failed\"}"
        var conn: HttpURLConnection? = null
        try {
            conn = (URL(target).openConnection() as HttpURLConnection).apply {
                requestMethod = "GET"
                connectTimeout = HTTP_TIMEOUT_MS
                readTimeout = HTTP_TIMEOUT_MS
                useCaches = false
                setRequestProperty("Accept", "application/json")
            }
            status = conn.responseCode
            body = if (status in 200..299) {
                conn.inputStream.bufferedReader(Charsets.UTF_8).use { it.readText() }
            } else {
                "{\"error\":\"upstream $status\"}"
            }
        } catch (e: Exception) {
            pathErrors.incrementAndGet()
            body = "{\"error\":\"" + (e.message ?: e.javaClass.simpleName).replace("\"", "'") + "\"}"
            Log.w(TAG, "代理 $target 失败：${e.message}")
        } finally {
            conn?.disconnect()
        }
        respond(sock, status, "application/json; charset=utf-8", body.toByteArray())
    }

    /* ---------- 订单/计费接口代理（GET/POST，转发 Authorization） ---------- */

    private fun proxyApi(sock: Socket, method: String, path: String, headers: Map<String, String>, input: BufferedInputStream) {
        pathRequests.incrementAndGet()
        val query = path.substringAfter('?', "")
        val target = query.split('&')
            .firstOrNull { it.startsWith("u=") }
            ?.substring(2)
            ?.let { URLDecoder.decode(it, "UTF-8") }
        if (target.isNullOrEmpty()) {
            respond(sock, 400, "application/json; charset=utf-8", "{\"error\":\"missing u\"}".toByteArray())
            return
        }
        // POST 请求体按 Content-Length 读出（接口约定都是小 JSON）
        val len = headers["content-length"]?.toIntOrNull() ?: 0
        val body = if (method != "GET" && method != "HEAD" && len in 1..65536) {
            val b = ByteArray(len)
            var off = 0
            while (off < len) {
                val r = input.read(b, off, len - off)
                if (r < 0) break
                off += r
            }
            String(b, 0, off, Charsets.UTF_8)
        } else null

        var status = 502
        var respBody = "{\"error\":\"proxy failed\"}"
        var conn: HttpURLConnection? = null
        try {
            conn = (URL(target).openConnection() as HttpURLConnection).apply {
                requestMethod = method
                connectTimeout = HTTP_TIMEOUT_MS
                readTimeout = HTTP_TIMEOUT_MS
                useCaches = false
                instanceFollowRedirects = false
                setRequestProperty("Accept", "application/json")
            }
            headers["authorization"]?.let { conn.setRequestProperty("Authorization", it) }
            if (body != null) {
                conn.doOutput = true
                conn.setRequestProperty("Content-Type", headers["content-type"] ?: "application/json")
                conn.outputStream.use { it.write(body.toByteArray(Charsets.UTF_8)) }
            }
            status = conn.responseCode
            val stream = if (status in 200..299) conn.inputStream else conn.errorStream
            respBody = stream?.bufferedReader(Charsets.UTF_8)?.use { it.readText() } ?: ""
        } catch (e: Exception) {
            pathErrors.incrementAndGet()
            respBody = "{\"error\":\"" + (e.message ?: e.javaClass.simpleName).replace("\"", "'") + "\"}"
            Log.w(TAG, "代理 $method $target 失败：${e.message}")
        } finally {
            conn?.disconnect()
        }
        respond(sock, status, "application/json; charset=utf-8", respBody.toByteArray())
    }

    /* ---------- 静态资源 ---------- */

    private fun asset(sock: Socket, path: String) {
        val clean = path.substringBefore('?').removePrefix("/")
        val name = if (clean.isEmpty()) "index.html" else clean
        val bytes = try {
            assets.open(name).use { it.readBytes() }
        } catch (e: Exception) {
            respond(sock, 404, "text/plain; charset=utf-8", "not found: $name".toByteArray())
            return
        }
        respond(sock, 200, mimeOf(name), bytes)
    }

    private fun mimeOf(name: String): String = when {
        name.endsWith(".html") -> "text/html; charset=utf-8"
        name.endsWith(".js") -> "application/javascript; charset=utf-8"
        name.endsWith(".css") -> "text/css; charset=utf-8"
        name.endsWith(".json") -> "application/json; charset=utf-8"
        name.endsWith(".png") -> "image/png"
        name.endsWith(".jpg") || name.endsWith(".jpeg") -> "image/jpeg"
        name.endsWith(".svg") -> "image/svg+xml"
        name.endsWith(".woff2") -> "font/woff2"
        else -> "application/octet-stream"
    }

    private fun respond(sock: Socket, status: Int, type: String, body: ByteArray) {
        val reason = when (status) {
            200 -> "OK"
            400 -> "Bad Request"
            404 -> "Not Found"
            502 -> "Bad Gateway"
            else -> "OK"
        }
        val head = "HTTP/1.1 $status $reason\r\n" +
            "Content-Type: $type\r\n" +
            "Content-Length: ${body.size}\r\n" +
            "Cache-Control: no-store\r\n" +
            "Access-Control-Allow-Origin: *\r\n" +
            "Connection: close\r\n\r\n"
        val out = sock.getOutputStream()
        out.write(head.toByteArray())
        out.write(body)
        out.flush()
        try { sock.close() } catch (e: Exception) { }
    }

    private fun readHead(input: BufferedInputStream): String? {
        val sb = StringBuilder()
        var last4 = 0
        while (true) {
            val b = input.read()
            if (b < 0) return if (sb.isEmpty()) null else sb.toString()
            sb.append(b.toChar())
            last4 = (last4 shl 8) or b
            if (last4 == 0x0D0A0D0A) return sb.toString()   // \r\n\r\n
            if (sb.length > 8192) return sb.toString()
        }
    }
}
