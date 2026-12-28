package com.streamcast.app.tv

import android.os.Handler
import android.os.Looper
import com.streamcast.app.prefs.AppPrefs
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit

/**
 * Android TV ↔ スマホリモコン WebSocket 接続クライアント (/video/ws)
 * 6桁PIN発行・オンライン維持・cast_play/seek/dpad/skip_op等のリアルタイム受信を行う
 */
class TvRemoteSocketClient(
    private val prefs: AppPrefs,
    private val onPinUpdated: (connected: Boolean, pin: String) -> Unit,
    private val onCommandReceived: (action: String, value: Any?, payload: JSONObject?) -> Unit
) {
    private val client = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()
    private val handler = Handler(Looper.getMainLooper())
    private var ws: WebSocket? = null
    private var active = false
    private var lastPin = "------"

    private val pingRunnable = object : Runnable {
        override fun run() {
            if (!active) return
            sendJson(JSONObject().apply {
                put("type", "device_ping")
                put("deviceId", prefs.getOrCreateDeviceId("tv"))
                if (prefs.authToken.isNotBlank()) put("token", prefs.authToken)
            })
            handler.postDelayed(this, 20000L)
        }
    }

    fun connect() {
        active = true
        openSocket()
    }

    fun disconnect() {
        active = false
        handler.removeCallbacksAndMessages(null)
        sendJson(JSONObject().apply {
            put("type", "device_unregister")
            put("deviceId", prefs.getOrCreateDeviceId("tv"))
            if (prefs.authToken.isNotBlank()) put("token", prefs.authToken)
        })
        ws?.close(1000, "bye")
        ws = null
    }

    fun publishState(screen: String, videoId: String = "", title: String = "", playing: Boolean = false, curSec: Double = 0.0, durSec: Double = 0.0) {
        sendJson(JSONObject().apply {
            put("type", "device_state")
            put("deviceId", prefs.getOrCreateDeviceId("tv"))
            if (prefs.authToken.isNotBlank()) put("token", prefs.authToken)
            put("state", JSONObject().apply {
                put("screen", screen)
                put("videoId", videoId)
                put("title", title)
                put("playing", playing)
                put("currentTime", curSec)
                put("duration", durSec)
            })
        })
    }

    private fun openSocket() {
        if (!active) return
        val wsUrl = prefs.serverUrl
            .replaceFirst("https://", "wss://")
            .replaceFirst("http://", "ws://") + "/video/ws"

        val req = Request.Builder().url(wsUrl).build()
        ws = client.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                sendJson(JSONObject().apply {
                    put("type", "device_register")
                    put("deviceId", prefs.getOrCreateDeviceId("tv"))
                    put("name", "StreamCast Android TV")
                    put("deviceType", "android_tv")
                    put("platform", "android_tv")
                    if (prefs.authToken.isNotBlank()) put("token", prefs.authToken)
                })
                handler.removeCallbacks(pingRunnable)
                handler.postDelayed(pingRunnable, 20000L)
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                try {
                    val m = JSONObject(text)
                    when (m.optString("type")) {
                        "device_registered" -> {
                            val pin = m.optJSONObject("device")?.optString("pairingPin", "------") ?: "------"
                            lastPin = pin
                            handler.post { onPinUpdated(true, pin) }
                        }
                        "device_pong" -> {
                            val pin = m.optString("pairingPin", "").ifBlank { lastPin }
                            lastPin = pin
                            handler.post { onPinUpdated(true, pin) }
                        }
                        "tv_command" -> {
                            val action = m.optString("action", "")
                            val value = m.opt("value")
                            val payload = m.optJSONObject("payload")
                            handler.post { onCommandReceived(action, value, payload) }
                        }
                    }
                } catch (_: Exception) {}
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                scheduleReconnect()
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                scheduleReconnect()
            }
        })
    }

    private fun scheduleReconnect() {
        if (!active) return
        handler.post { onPinUpdated(false, lastPin) }
        handler.postDelayed({ openSocket() }, 4000L)
    }

    private fun sendJson(obj: JSONObject) {
        try { ws?.send(obj.toString()) } catch (_: Exception) {}
    }
}
