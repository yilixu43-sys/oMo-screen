package com.omo.passenger.gecko

import android.util.Log
import org.eclipse.paho.client.mqttv3.IMqttActionListener
import org.eclipse.paho.client.mqttv3.IMqttDeliveryToken
import org.eclipse.paho.client.mqttv3.IMqttToken
import org.eclipse.paho.client.mqttv3.MqttAsyncClient
import org.eclipse.paho.client.mqttv3.MqttCallbackExtended
import org.eclipse.paho.client.mqttv3.MqttConnectOptions
import org.eclipse.paho.client.mqttv3.MqttMessage
import org.eclipse.paho.client.mqttv3.persist.MemoryPersistence
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicLong

/**
 * 车辆基础状态：公网 MQTT，只订阅，不发布。
 *
 * 页面跑在 WebView 里连不了 MQTT（TCP 协议，浏览器没有 API），
 * 所以由原生连、解析、再通过 window.OmoPush({ch:"mqtt"}) 交给页面。
 *
 * 安全边界：只订阅 `ugv/{deviceId}/device`。
 * `ugv/{deviceId}/platform` 是控制车辆的话题，乘客屏永远不碰。
 */
class MqttFeed(
    private val host: String,
    private val port: Int,
    private val user: String,
    private val pass: String,
    private val deviceId: String,
    private val onState: (String) -> Unit,
    private val onPacket: (JSONObject) -> Unit
) {
    companion object {
        private const val TAG = "OmoMqtt"
        private const val QOS = 1
        private const val MAX_BAD_LOG = 5
    }

    val topic = "ugv/$deviceId/device"

    // 必须和车端的 ${deviceId}_mqtt_client 不同：
    // 同一个 clientId 再连一次，broker 会把前一个顶掉，等于把车端踢下线
    private val clientId = "${deviceId}_screen"

    private var client: MqttAsyncClient? = null
    private val rx = AtomicLong(0)
    private val bad = AtomicLong(0)
    private var badLogged = 0

    @Volatile
    var state: String = "idle"
        private set

    @Volatile
    var lastError: String = ""
        private set

    private fun setState(value: String) {
        state = value
        try {
            onState(value)
        } catch (e: Exception) {
            Log.w(TAG, "onState 回调异常: ${e.message}")
        }
    }

    fun info(): String = JSONObject().apply {
        put("state", state)
        put("host", if (host.isEmpty()) "" else "$host:$port")
        put("topic", topic)
        put("clientId", clientId)
        put("rx", rx.get())
        put("bad", bad.get())
        put("error", lastError)
    }.toString()

    fun start() {
        if (host.isEmpty()) {
            Log.i(TAG, "未配置 omo.mqtt.host，跳过 MQTT（页面仍显示未连接）")
            setState("unconfigured")
            return
        }
        if (client != null) return

        val c = try {
            MqttAsyncClient("tcp://$host:$port", clientId, MemoryPersistence())
        } catch (e: Exception) {
            lastError = e.message ?: e.javaClass.simpleName
            Log.w(TAG, "创建客户端失败: $lastError")
            setState("error")
            return
        }

        c.setCallback(object : MqttCallbackExtended {
            override fun connectComplete(reconnect: Boolean, serverURI: String?) {
                lastError = ""
                Log.i(TAG, "已连接 ${serverURI ?: host}（重连=$reconnect），订阅 $topic")
                try {
                    // 自动重连后 broker 不保留订阅关系（cleanSession=true），必须重订
                    c.subscribe(topic, QOS)
                } catch (e: Exception) {
                    Log.w(TAG, "订阅失败: ${e.message}")
                }
                setState("connected")
            }

            override fun connectionLost(cause: Throwable?) {
                lastError = cause?.message ?: "connection lost"
                Log.w(TAG, "连接断开: $lastError")
                setState("lost")
            }

            override fun messageArrived(topic: String?, message: MqttMessage?) {
                if (message == null) return
                val text = String(message.payload, Charsets.UTF_8).trim()
                if (text.isEmpty()) return
                val obj = try {
                    JSONObject(text)
                } catch (e: Exception) {
                    bad.incrementAndGet()
                    if (badLogged < MAX_BAD_LOG) {
                        badLogged++
                        Log.w(TAG, "非 JSON 报文，已丢弃: ${text.take(80)}")
                    }
                    return
                }
                rx.incrementAndGet()
                onPacket(obj)
            }

            override fun deliveryComplete(token: IMqttDeliveryToken?) {
                // 只订阅不发布，不会走到这里
            }
        })

        val opts = MqttConnectOptions().apply {
            isCleanSession = true
            keepAliveInterval = 30
            connectionTimeout = 10
            isAutomaticReconnect = true
            maxInflight = 20
            if (user.isNotEmpty()) {
                userName = user
                password = pass.toCharArray()
            }
        }

        client = c
        Log.i(TAG, "正在连接 tcp://$host:$port（clientId=$clientId）")
        setState("connecting")
        try {
            c.connect(opts, null, object : IMqttActionListener {
                override fun onSuccess(token: IMqttToken?) {
                    // 订阅在 connectComplete 里做，这里不重复
                }

                override fun onFailure(token: IMqttToken?, e: Throwable?) {
                    lastError = e?.message ?: "connect failed"
                    Log.w(TAG, "连接失败: $lastError")
                    setState("error")
                }
            })
        } catch (e: Exception) {
            lastError = e.message ?: e.javaClass.simpleName
            Log.w(TAG, "连接异常: $lastError")
            setState("error")
        }
    }

    fun stop() {
        val c = client ?: return
        client = null
        try {
            c.disconnect()
        } catch (e: Exception) {
            // 已经断了，忽略
        }
        try {
            c.close()
        } catch (e: Exception) {
            // 同上
        }
        setState("closed")
    }
}
