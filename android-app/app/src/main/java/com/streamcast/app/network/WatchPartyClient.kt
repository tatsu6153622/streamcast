package com.streamcast.app.network

import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import com.streamcast.app.prefs.AppPrefs
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import org.json.JSONObject
import java.util.concurrent.TimeUnit

data class WatchPartySyncState(
    val videoId: String,
    val playing: Boolean,
    val currentTime: Double,
    val anchorPosSec: Double,
    val anchorServerMs: Long,
    val playbackRate: Float,
    val seq: Long,
    val serverNowMs: Long,
    val reason: String,
    val trackingSource: String,
    val force: Boolean,
    val from: String
)

data class WatchPartyMemberInfo(
    val memberId: String,
    val name: String,
    val isHost: Boolean,
    val driftMs: Int? = null,
    val appliedRate: Float? = null,
    val rttMs: Int = 0
)

data class WatchPartyMemberSummary(
    val count: Int,
    val names: List<String>,
    val hostName: String,
    val members: List<WatchPartyMemberInfo> = emptyList()
)

/**
 * サーバー主導クロック + HLSセグメント配信トラッキング対応のリアルタイム・ウォッチパーティー双方向クライアント。
 * Android TV (TvPlayerActivity) およびスマホ/タブレット (WatchActivity) の両方で利用可能。
 */
class WatchPartyClient(
    private val prefs: AppPrefs,
    private val deviceLabel: String,
    private val onJoined: (roomId: String, isHost: Boolean, initialSync: WatchPartySyncState) -> Unit,
    private val onSyncReceived: (state: WatchPartySyncState) -> Unit,
    private val onMembersUpdated: (summary: WatchPartyMemberSummary) -> Unit,
    private val onRoleChanged: (isHost: Boolean) -> Unit,
    private val onChatReceived: (name: String, message: String) -> Unit
) {
    private val client = OkHttpClient.Builder()
        .pingInterval(20, TimeUnit.SECONDS)
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .build()
    private val handler = Handler(Looper.getMainLooper())

    private var ws: WebSocket? = null
    private var active: Boolean = false
    var roomId: String = ""
        private set
    var isHost: Boolean = false
        private set
    var memberCount: Int = 0
        private set
    var myMemberId: String = ""
        private set

    private var hostToken: String = ""
    private var currentVideoId: String = ""
    private var currentStreamSid: String = ""
    private var lastPlaying: Boolean = false
    private var lastTimeSec: Double = 0.0
    private var lastRate: Float = 1.0f

    // NTP風クロックオフセット推定 (serverNowMs - localWallMs)
    private data class ClockSample(val rttMs: Long, val offsetMs: Long)
    private val clockSamples = ArrayDeque<ClockSample>()
    @Volatile
    var serverClockOffsetMs: Long = 0L
        private set
    @Volatile
    var lastRttMs: Long = 0L
        private set
    private var hasClockSample: Boolean = false
    @Volatile
    var latestSyncState: WatchPartySyncState? = null
        private set

    private var reconnectAttempts: Int = 0
    private var reconnectRunnable: Runnable? = null
    private var pingRunnable: Runnable? = null
    private var lastSendSyncElapsedMs: Long = 0L

    private val deviceId: String by lazy {
        PresenceSessionManager.getDeviceId(prefs)
    }
    private val clientId: String by lazy { "c_$deviceId" }

    private fun resolveDisplayName(): String {
        val raw = prefs.cachedUserJson
        if (raw.isNotBlank()) {
            try {
                val u = JSONObject(raw)
                val dn = u.optString("display_name", "").ifBlank { u.optString("username", "") }
                if (dn.isNotBlank()) return "$dn ($deviceLabel)"
            } catch (_: Exception) {}
        }
        return deviceLabel
    }

    /**
     * サーバー基準時刻 + RTTオフセット補正を用いて「今この瞬間の正確な再生秒数」を算出する。
     */
    fun computeAuthoritativeTimeSec(sync: WatchPartySyncState): Double {
        val basePos = if (sync.anchorPosSec >= 0.0) sync.anchorPosSec else sync.currentTime
        if (!sync.playing) return basePos.coerceAtLeast(0.0)
        val rate = sync.playbackRate.coerceIn(0.25f, 4.0f).toDouble()
        val estServerNowMs = System.currentTimeMillis() + (if (hasClockSample) serverClockOffsetMs else 0L)
        val refMs = when {
            sync.anchorServerMs > 0L -> sync.anchorServerMs
            sync.serverNowMs > 0L -> sync.serverNowMs
            else -> estServerNowMs
        }
        val elapsedSec = ((estServerNowMs - refMs).coerceIn(0L, 120_000L) / 1000.0) * rate
        return (basePos + elapsedSec).coerceAtLeast(0.0)
    }

    fun bindStreamSid(streamSid: String, videoId: String = currentVideoId) {
        val sid = streamSid.trim()
        if (sid.isBlank()) return
        currentStreamSid = sid
        if (videoId.isNotBlank()) currentVideoId = videoId
        if (!active || ws == null) return
        sendJson(JSONObject().apply {
            put("type", "party_stream_bind")
            put("streamSid", sid)
            put("videoId", currentVideoId)
            put("deviceId", deviceId)
        })
    }

    fun join(
        roomId: String,
        videoId: String,
        playing: Boolean,
        currentTimeSec: Double,
        playbackRate: Float = 1.0f,
        streamSid: String = ""
    ) {
        val rid = roomId.trim()
        if (rid.isBlank()) return
        if (streamSid.isNotBlank()) this.currentStreamSid = streamSid.trim()

        if (active && this.roomId == rid && ws != null) {
            val switched = videoId.isNotBlank() && videoId != this.currentVideoId
            this.currentVideoId = videoId
            this.lastPlaying = playing
            this.lastTimeSec = currentTimeSec
            this.lastRate = playbackRate
            if (currentStreamSid.isNotBlank()) bindStreamSid(currentStreamSid, videoId)
            if (isHost && switched) {
                sendSync(videoId, playing, currentTimeSec, playbackRate, reason = "video_change", force = true)
            }
            return
        }
        leave()
        this.roomId = rid
        this.currentVideoId = videoId
        if (streamSid.isNotBlank()) this.currentStreamSid = streamSid.trim()
        this.lastPlaying = playing
        this.lastTimeSec = currentTimeSec
        this.lastRate = playbackRate
        this.active = true
        this.memberCount = 1
        this.reconnectAttempts = 0
        this.clockSamples.clear()
        this.hasClockSample = false
        openSocket()
    }

    fun sendPlaybackMode(mode: String) {
        if (!active || ws == null) return
        sendJson(JSONObject().apply {
            put("type", "party_mode")
            put("playbackMode", mode)
        })
    }

    fun sendSync(
        videoId: String,
        playing: Boolean,
        currentTimeSec: Double,
        playbackRate: Float = 1.0f,
        reason: String = "event",
        force: Boolean = false,
        playbackMode: String = "video"
    ) {
        this.currentVideoId = videoId
        this.lastPlaying = playing
        this.lastTimeSec = currentTimeSec
        this.lastRate = playbackRate
        if (!active || !isHost) return
        val nowEl = SystemClock.elapsedRealtime()
        // 非強制イベントの短時間連打を抑制
        if (!force && reason == "heartbeat" && (nowEl - lastSendSyncElapsedMs) < 3000L) return
        lastSendSyncElapsedMs = nowEl
        sendJson(JSONObject().apply {
            put("type", "party_sync")
            put("videoId", videoId)
            put("playing", playing)
            put("currentTime", currentTimeSec.coerceAtLeast(0.0))
            put("playbackRate", playbackRate.toDouble())
            put("playbackMode", playbackMode)
            put("reason", reason)
            put("force", force)
        })
    }

    fun sendChat(message: String) {
        val m = message.trim()
        if (!active || m.isBlank()) return
        sendJson(JSONObject().apply {
            put("type", "party_chat")
            put("message", m)
        })
    }

    fun sendDriftReport(driftMs: Int, appliedRate: Float, playing: Boolean = true, buffering: Boolean = false) {
        if (!active || isHost || ws == null) return
        sendJson(JSONObject().apply {
            put("type", "party_drift_report")
            put("driftMs", driftMs)
            put("appliedRate", appliedRate.toDouble())
            put("rttMs", lastRttMs)
            put("playing", playing)
            put("buffering", buffering)
        })
    }

    fun requestSync() {
        if (!active) return
        sendJson(JSONObject().put("type", "party_request_sync"))
    }

    fun transferHost(targetMemberId: String) {
        val tid = targetMemberId.trim()
        if (!active || !isHost || tid.isBlank()) return
        sendJson(JSONObject().apply {
            put("type", "party_transfer_host")
            put("targetMemberId", tid)
        })
    }

    fun leave() {
        active = false
        cancelTimers()
        val old = ws
        ws = null
        if (old != null) {
            try { old.send(JSONObject().put("type", "party_leave").toString()) } catch (_: Exception) {}
            try { old.close(1000, "leave") } catch (_: Exception) {}
        }
        roomId = ""
        isHost = false
        hostToken = ""
        currentStreamSid = ""
        memberCount = 0
        reconnectAttempts = 0
    }

    fun isJoined(): Boolean = active && roomId.isNotBlank()

    private fun cancelTimers() {
        reconnectRunnable?.let { handler.removeCallbacks(it) }
        reconnectRunnable = null
        pingRunnable?.let { handler.removeCallbacks(it) }
        pingRunnable = null
        handler.removeCallbacksAndMessages(null)
    }

    private fun sendPing() {
        if (!active || ws == null) return
        sendJson(JSONObject().apply {
            put("type", "party_ping")
            put("clientTs", System.currentTimeMillis())
            if (lastRttMs > 0L) put("lastRttMs", lastRttMs)
        })
    }

    private fun startClockPingLoop() {
        pingRunnable?.let { handler.removeCallbacks(it) }
        sendPing()
        handler.postDelayed({ if (active) sendPing() }, 300L)
        handler.postDelayed({ if (active) sendPing() }, 750L)
        val r = object : Runnable {
            override fun run() {
                if (!active || ws == null) return
                sendPing()
                handler.postDelayed(this, 5_000L)
            }
        }
        pingRunnable = r
        handler.postDelayed(r, 5_000L)
    }

    private fun scheduleReconnect() {
        if (!active || roomId.isBlank()) return
        if (reconnectRunnable != null) return
        reconnectAttempts++
        val delayMs = (1500L * (1 shl (reconnectAttempts - 1).coerceAtMost(3))).coerceAtMost(8000L)
        val r = Runnable {
            reconnectRunnable = null
            if (active && roomId.isNotBlank() && ws == null) {
                openSocket()
            }
        }
        reconnectRunnable = r
        handler.postDelayed(r, delayMs)
    }

    private fun openSocket() {
        if (!active || roomId.isBlank()) return
        reconnectRunnable?.let { handler.removeCallbacks(it) }
        reconnectRunnable = null
        pingRunnable?.let { handler.removeCallbacks(it) }
        pingRunnable = null

        val prev = ws
        ws = null
        if (prev != null) {
            try { prev.close(1000, "reconnect") } catch (_: Exception) {}
        }

        val wsUrl = prefs.serverUrl
            .replaceFirst("https://", "wss://")
            .replaceFirst("http://", "ws://") + "/video/ws"

        val req = Request.Builder()
            .url(wsUrl)
            .header("User-Agent", StreamCastApi.ANDROID_UA)
            .apply {
                if (prefs.authToken.isNotBlank()) {
                    header("Authorization", "Bearer ${prefs.authToken}")
                    header("Cookie", "sc_auth=${prefs.authToken}")
                }
            }
            .build()

        val createdWs = client.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                if (webSocket !== ws || !active) {
                    try { webSocket.close(1000, "stale") } catch (_: Exception) {}
                    return
                }
                reconnectAttempts = 0
                handler.post { startClockPingLoop() }
                sendJson(JSONObject().apply {
                    put("type", "party_join")
                    put("roomId", roomId)
                    put("videoId", currentVideoId)
                    put("clientId", clientId)
                    put("deviceId", deviceId)
                    if (currentStreamSid.isNotBlank()) put("streamSid", currentStreamSid)
                    put("displayName", resolveDisplayName())
                    if (prefs.authToken.isNotBlank()) put("token", prefs.authToken)
                    if (hostToken.isNotBlank()) put("hostToken", hostToken)
                    put("playing", lastPlaying)
                    put("currentTime", lastTimeSec)
                    put("playbackRate", lastRate.toDouble())
                    put("browsing", false)
                })
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                if (webSocket !== ws || !active) return
                try {
                    val m = JSONObject(text)
                    when (m.optString("type")) {
                        "party_pong" -> {
                            val now = System.currentTimeMillis()
                            val clientTs = m.optLong("clientTs", now)
                            val srvNow = m.optLong("serverNowMs", now)
                            val rtt = (now - clientTs).coerceAtLeast(0L)
                            val sampleOffset = srvNow - (now - rtt / 2L)
                            synchronized(clockSamples) {
                                clockSamples.addLast(ClockSample(rtt, sampleOffset))
                                while (clockSamples.size > 8) clockSamples.removeFirst()
                                val sortedByRtt = clockSamples.sortedBy { it.rttMs }
                                val bestSlice = sortedByRtt.take(minOf(3, sortedByRtt.size))
                                val offsets = bestSlice.map { it.offsetMs }.sorted()
                                if (offsets.isNotEmpty()) {
                                    serverClockOffsetMs = offsets[offsets.size / 2]
                                    lastRttMs = bestSlice.first().rttMs
                                    hasClockSample = true
                                }
                            }
                            if (!isHost && m.has("anchorPosSec") && m.optLong("anchorServerMs", 0L) > 0L) {
                                val prev = latestSyncState
                                if (prev != null) {
                                    latestSyncState = prev.copy(
                                        playing = m.optBoolean("playing", prev.playing),
                                        currentTime = m.optDouble("currentTime", prev.currentTime),
                                        anchorPosSec = m.optDouble("anchorPosSec", prev.anchorPosSec),
                                        anchorServerMs = m.optLong("anchorServerMs", prev.anchorServerMs),
                                        playbackRate = m.optDouble("playbackRate", prev.playbackRate.toDouble()).toFloat(),
                                        serverNowMs = srvNow
                                    )
                                }
                            }
                        }
                        "party_welcome" -> {
                            isHost = m.optBoolean("isHost", false)
                            val mid = m.optString("memberId", "")
                            if (mid.isNotBlank()) myMemberId = mid
                            val ht = m.optString("hostToken", "")
                            if (ht.isNotBlank()) hostToken = ht
                            val srvNow = m.optLong("serverNowMs", System.currentTimeMillis())
                            val curT = m.optDouble("currentTime", lastTimeSec)
                            val sync = WatchPartySyncState(
                                videoId = m.optString("videoId", currentVideoId),
                                playing = m.optBoolean("playing", lastPlaying),
                                currentTime = curT,
                                anchorPosSec = m.optDouble("anchorPosSec", curT),
                                anchorServerMs = m.optLong("anchorServerMs", srvNow),
                                playbackRate = m.optDouble("playbackRate", 1.0).toFloat(),
                                seq = m.optLong("seq", 1L),
                                serverNowMs = srvNow,
                                reason = "welcome",
                                trackingSource = m.optString("trackingSource", "server_clock"),
                                force = true,
                                from = m.optString("hostName", "")
                            )
                            latestSyncState = sync
                            handler.post { onJoined(roomId, isHost, sync) }
                        }
                        "party_sync" -> {
                            val srvNow = m.optLong("serverNowMs", System.currentTimeMillis())
                            val curT = m.optDouble("currentTime", 0.0)
                            val sync = WatchPartySyncState(
                                videoId = m.optString("videoId", currentVideoId),
                                playing = m.optBoolean("playing", false),
                                currentTime = curT,
                                anchorPosSec = m.optDouble("anchorPosSec", curT),
                                anchorServerMs = m.optLong("anchorServerMs", srvNow),
                                playbackRate = m.optDouble("playbackRate", 1.0).toFloat(),
                                seq = m.optLong("seq", 0L),
                                serverNowMs = srvNow,
                                reason = m.optString("reason", "server_clock"),
                                trackingSource = m.optString("trackingSource", "server_clock"),
                                force = m.optBoolean("force", false),
                                from = m.optString("from", "")
                            )
                            latestSyncState = sync
                            handler.post { onSyncReceived(sync) }
                        }
                        "party_members", "party_state" -> {
                            val arr = m.optJSONArray("members")
                            val names = mutableListOf<String>()
                            val members = mutableListOf<WatchPartyMemberInfo>()
                            var hostName = m.optString("hostName", "")
                            if (arr != null) {
                                for (i in 0 until arr.length()) {
                                    val o = arr.optJSONObject(i) ?: continue
                                    val id = o.optString("id", "")
                                    val n = o.optString("name", "")
                                    val h = o.optBoolean("isHost", false)
                                    val dMs = if (!o.isNull("driftMs") && o.has("driftMs")) o.optInt("driftMs") else null
                                    val aRate = if (!o.isNull("appliedRate") && o.has("appliedRate")) o.optDouble("appliedRate", 1.0).toFloat() else null
                                    val rtt = if (!o.isNull("rttMs") && o.has("rttMs")) o.optInt("rttMs", 0) else 0
                                    if (n.isNotBlank()) names.add(n)
                                    if (h && n.isNotBlank()) hostName = n
                                    if (id.isNotBlank() || n.isNotBlank()) {
                                        members.add(WatchPartyMemberInfo(id, n.ifBlank { "参加者" }, h, dMs, aRate, rtt))
                                    }
                                }
                            }
                            val cnt = if (arr != null && arr.length() > 0) arr.length() else m.optInt("count", names.size.coerceAtLeast(1))
                            memberCount = cnt
                            val summary = WatchPartyMemberSummary(cnt, names, hostName, members)
                            handler.post { onMembersUpdated(summary) }
                        }
                        "party_promoted" -> {
                            isHost = true
                            val ht = m.optString("hostToken", "")
                            if (ht.isNotBlank()) hostToken = ht
                            handler.post { onRoleChanged(true) }
                        }
                        "party_demoted" -> {
                            isHost = false
                            handler.post { onRoleChanged(false) }
                        }
                        "party_chat" -> {
                            val name = m.optString("name", "")
                            val msg = m.optString("message", "")
                            if (msg.isNotBlank()) handler.post { onChatReceived(name, msg) }
                        }
                    }
                } catch (_: Exception) {}
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                if (webSocket !== ws) return
                ws = null
                pingRunnable?.let { handler.removeCallbacks(it) }
                pingRunnable = null
                if (active) handler.post { scheduleReconnect() }
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                if (webSocket !== ws) return
                ws = null
                pingRunnable?.let { handler.removeCallbacks(it) }
                pingRunnable = null
                if (active) handler.post { scheduleReconnect() }
            }
        })
        ws = createdWs
    }

    private fun sendJson(obj: JSONObject) {
        try { ws?.send(obj.toString()) } catch (_: Exception) {}
    }
}
