package com.streamcast.app.network

import android.content.Context
import android.os.Build
import android.os.Handler
import android.os.Looper
import com.streamcast.app.prefs.AppPrefs
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.TimeUnit

data class WpInviteItem(
    val inviteId: String,
    val roomId: String,
    val videoId: String,
    val videoTitle: String,
    val fromUserId: Int,
    val fromName: String
)

data class WpAutoJoinItem(
    val roomId: String,
    val videoId: String,
    val videoTitle: String,
    val fromDeviceName: String,
    val hostName: String
)

/**
 * アプリ全体でオンライン状態 (Presence) を維持し、
 * 同一アカウント他端末からの Watch Party 即時開始 (wp_auto_join) や
 * フレンドからの承認制 Watch Party 招待 (wp_invite_received) をリアルタイム受信するマネージャ。
 */
object PresenceSessionManager {

    interface Listener {
        fun onWpAutoJoin(item: WpAutoJoinItem) {}
        fun onWpInviteReceived(item: WpInviteItem) {}
        fun onWpInviteResolved(inviteId: String) {}
        fun onWpInviteResult(accepted: Boolean, responderName: String) {}
        fun onFriendNotification(message: String) {}
    }

    private val handler = Handler(Looper.getMainLooper())
    private val listeners = CopyOnWriteArraySet<Listener>()
    private val client = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()

    @Volatile private var appContext: Context? = null
    @Volatile private var ws: WebSocket? = null
    @Volatile private var wantActive: Boolean = false
    @Volatile private var activityType: String = "idle"
    @Volatile private var activityVideoId: String = ""
    @Volatile private var activityVideoTitle: String = ""

    private var reconnectRunnable: Runnable? = null
    private var hbRunnable: Runnable? = null

    fun init(context: Context) {
        appContext = context.applicationContext
        ensureConnected()
    }

    fun addListener(l: Listener) {
        listeners.add(l)
    }

    fun removeListener(l: Listener) {
        listeners.remove(l)
    }

    fun getDeviceId(prefs: AppPrefs): String {
        return prefs.getOrCreateDeviceId(if (prefs.isTvDevice()) "tv" else "and")
    }

    fun getDeviceName(prefs: AppPrefs): String {
        val model = (Build.MODEL ?: "Android").trim().take(32)
        return if (prefs.isTvDevice()) "$model (Android TV)" else "$model (Android)"
    }

    fun updateActivity(type: String, videoId: String = "", videoTitle: String = "") {
        activityType = type
        activityVideoId = videoId
        activityVideoTitle = videoTitle
        sendPresence("presence_update")
    }

    fun ensureConnected() {
        val ctx = appContext ?: return
        val prefs = AppPrefs(ctx)
        val token = prefs.authToken
        if (token.isBlank()) {
            disconnect()
            return
        }
        wantActive = true
        if (ws != null) {
            sendPresence("presence_update")
            return
        }
        openSocket(prefs, token)
    }

    fun disconnect() {
        wantActive = false
        reconnectRunnable?.let { handler.removeCallbacks(it) }
        hbRunnable?.let { handler.removeCallbacks(it) }
        val old = ws
        ws = null
        try { old?.close(1000, "disconnect") } catch (_: Exception) {}
    }

    private fun openSocket(prefs: AppPrefs, token: String) {
        reconnectRunnable?.let { handler.removeCallbacks(it) }
        val base = prefs.serverUrl.trimEnd('/')
        val wsProto = if (base.startsWith("https://", ignoreCase = true)) "wss://" else "ws://"
        val hostPart = base.removePrefix("https://").removePrefix("http://")
        val url = "$wsProto$hostPart/video/ws"

        val req = Request.Builder()
            .url(url)
            .header("Authorization", "Bearer $token")
            .header("Cookie", "sc_auth=$token")
            .header("User-Agent", StreamCastApi.ANDROID_UA)
            .build()

        ws = client.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                sendPresence("presence_hello")
                startHeartbeat()
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                handleMessage(text)
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (ws === webSocket) ws = null
                scheduleReconnect()
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (ws === webSocket) ws = null
                scheduleReconnect()
            }
        })
    }

    private fun startHeartbeat() {
        hbRunnable?.let { handler.removeCallbacks(it) }
        val r = object : Runnable {
            override fun run() {
                if (ws != null && wantActive) {
                    sendPresence("presence_update")
                    handler.postDelayed(this, 25_000L)
                }
            }
        }
        hbRunnable = r
        handler.postDelayed(r, 25_000L)
    }

    private fun scheduleReconnect() {
        hbRunnable?.let { handler.removeCallbacks(it) }
        if (!wantActive) return
        reconnectRunnable?.let { handler.removeCallbacks(it) }
        val r = Runnable {
            val ctx = appContext ?: return@Runnable
            val prefs = AppPrefs(ctx)
            val tok = prefs.authToken
            if (wantActive && tok.isNotBlank() && ws == null) {
                openSocket(prefs, tok)
            }
        }
        reconnectRunnable = r
        handler.postDelayed(r, 6000L)
    }

    private fun sendPresence(type: String) {
        val ctx = appContext ?: return
        val socket = ws ?: return
        val prefs = AppPrefs(ctx)
        val payload = JSONObject()
            .put("type", type)
            .put("deviceId", getDeviceId(prefs))
            .put("deviceName", getDeviceName(prefs))
            .put("platform", if (prefs.isTvDevice()) "android_tv" else "android")
            .put(
                "activity",
                JSONObject()
                    .put("type", activityType)
                    .put("videoId", activityVideoId)
                    .put("videoTitle", activityVideoTitle)
            )
        try { socket.send(payload.toString()) } catch (_: Exception) {}
    }

    private fun parseInvite(o: JSONObject?): WpInviteItem? {
        if (o == null) return null
        val id = o.optString("inviteId", "")
        val rid = o.optString("roomId", "")
        val vid = o.optString("videoId", "")
        if (id.isBlank() || rid.isBlank() || vid.isBlank()) return null
        return WpInviteItem(
            inviteId = id,
            roomId = rid,
            videoId = vid,
            videoTitle = o.optString("videoTitle", "動画"),
            fromUserId = o.optInt("fromUserId", 0),
            fromName = o.optString("fromName", "フレンド")
        )
    }

    private fun parseAutoJoin(o: JSONObject?): WpAutoJoinItem? {
        if (o == null) return null
        val rid = o.optString("roomId", "")
        val vid = o.optString("videoId", "")
        if (rid.isBlank() || vid.isBlank()) return null
        return WpAutoJoinItem(
            roomId = rid,
            videoId = vid,
            videoTitle = o.optString("videoTitle", "動画"),
            fromDeviceName = o.optString("fromDeviceName", "別端末"),
            hostName = o.optString("hostName", "ホスト")
        )
    }

    private fun handleMessage(raw: String) {
        try {
            val d = JSONObject(raw)
            when (d.optString("type")) {
                "presence_ack" -> {
                    val autoArr = d.optJSONArray("pendingAutoJoins")
                    if (autoArr != null && autoArr.length() > 0) {
                        parseAutoJoin(autoArr.optJSONObject(autoArr.length() - 1))?.let { item ->
                            handler.post { listeners.forEach { it.onWpAutoJoin(item) } }
                        }
                    } else {
                        val invArr = d.optJSONArray("pendingInvites")
                        if (invArr != null && invArr.length() > 0) {
                            parseInvite(invArr.optJSONObject(0))?.let { item ->
                                handler.post { listeners.forEach { it.onWpInviteReceived(item) } }
                            }
                        }
                    }
                }
                "wp_auto_join" -> {
                    parseAutoJoin(d)?.let { item ->
                        handler.post { listeners.forEach { it.onWpAutoJoin(item) } }
                    }
                }
                "wp_invite_received" -> {
                    parseInvite(d.optJSONObject("invite"))?.let { item ->
                        handler.post { listeners.forEach { it.onWpInviteReceived(item) } }
                    }
                }
                "wp_invite_resolved" -> {
                    val iid = d.optString("inviteId", "")
                    handler.post { listeners.forEach { it.onWpInviteResolved(iid) } }
                }
                "wp_invite_result" -> {
                    val acc = d.optBoolean("accepted", false)
                    val name = d.optString("responderName", "フレンド")
                    handler.post { listeners.forEach { it.onWpInviteResult(acc, name) } }
                }
                "friend_request_received" -> {
                    val name = d.optString("fromName", "ユーザー")
                    handler.post { listeners.forEach { it.onFriendNotification("${name} さんからフレンド申請が届きました") } }
                }
                "friend_accepted" -> {
                    val name = d.optString("byName", "ユーザー")
                    handler.post { listeners.forEach { it.onFriendNotification("${name} さんとフレンドになりました！") } }
                }
            }
        } catch (_: Exception) {}
    }
}
