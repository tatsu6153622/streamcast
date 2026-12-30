package com.streamcast.app.network

import android.os.Handler
import android.os.Looper
import com.streamcast.app.prefs.AppPrefs

/**
 * プロセス全体で Watch Party の接続と状態を維持するシングルトンマネージャ。
 * WatchActivity からホーム画面 (MainActivity) に戻っても同時視聴セッションを維持し、
 * 別動画再生時の確認ダイアログやステータスバー表示を提供する。
 */
object WatchPartySessionManager {

    interface ActivityListener {
        fun onPartyJoined(roomId: String, isHost: Boolean, initialSync: WatchPartySyncState)
        fun onPartySyncReceived(sync: WatchPartySyncState)
        fun onPartyMembersUpdated(summary: WatchPartyMemberSummary)
        fun onPartyRoleChanged(isHost: Boolean)
        fun onPartyChatReceived(name: String, message: String)
    }

    data class Snapshot(
        val active: Boolean,
        val roomId: String,
        val videoId: String,
        val videoTitle: String,
        val isHost: Boolean,
        val memberCount: Int,
        val hostName: String,
        val myMemberId: String = "",
        val members: List<WatchPartyMemberInfo> = emptyList()
    )

    private val mainHandler = Handler(Looper.getMainLooper())
    private val stateListeners = linkedSetOf<(Snapshot) -> Unit>()

    @Volatile
    private var activeListener: ActivityListener? = null
    @Volatile
    private var backgroundServiceListener: ActivityListener? = null

    private fun currentDispatchListener(): ActivityListener? = activeListener ?: backgroundServiceListener

    var client: WatchPartyClient? = null
        private set
    var roomId: String = ""
        private set
    var videoId: String = ""
        private set
    var videoTitle: String = ""
        private set
    var isHost: Boolean = false
        private set
    var memberCount: Int = 0
        private set
    var hostName: String = ""
        private set
    var myMemberId: String = ""
        private set
    var members: List<WatchPartyMemberInfo> = emptyList()
        private set
    var latestSync: WatchPartySyncState? = null
        private set

    fun isActive(): Boolean = roomId.isNotBlank() && client != null

    fun snapshot(): Snapshot = Snapshot(
        active = isActive(),
        roomId = roomId,
        videoId = videoId,
        videoTitle = videoTitle,
        isHost = isHost,
        memberCount = memberCount.coerceAtLeast(if (isActive()) 1 else 0),
        hostName = hostName,
        myMemberId = myMemberId.ifBlank { client?.myMemberId.orEmpty() },
        members = members
    )

    fun transferHost(targetMemberId: String) {
        client?.transferHost(targetMemberId)
    }

    fun addStateListener(l: (Snapshot) -> Unit) {
        stateListeners.add(l)
        l(snapshot())
    }

    fun removeStateListener(l: (Snapshot) -> Unit) {
        stateListeners.remove(l)
    }

    fun attachActivityListener(l: ActivityListener?) {
        activeListener = l
    }

    fun detachActivityListener(l: ActivityListener?) {
        if (activeListener === l) activeListener = null
    }

    fun attachBackgroundServiceListener(l: ActivityListener?) {
        backgroundServiceListener = l
    }

    fun detachBackgroundServiceListener(l: ActivityListener?) {
        if (backgroundServiceListener === l) backgroundServiceListener = null
    }

    fun updateVideoMeta(videoId: String, videoTitle: String) {
        if (videoId.isNotBlank()) this.videoId = videoId
        if (videoTitle.isNotBlank()) this.videoTitle = videoTitle
        emitState()
    }

    fun joinOrReuse(
        prefs: AppPrefs,
        deviceLabel: String,
        targetRoomId: String,
        targetVideoId: String,
        targetVideoTitle: String,
        playing: Boolean,
        currentTimeSec: Double,
        playbackRate: Float = 1.0f,
        streamSid: String = ""
    ) {
        val rid = targetRoomId.trim()
        if (rid.isBlank()) return
        if (targetVideoId.isNotBlank()) this.videoId = targetVideoId
        if (targetVideoTitle.isNotBlank()) this.videoTitle = targetVideoTitle

        val existing = client
        if (existing != null && this.roomId == rid && existing.isJoined()) {
            existing.join(
                roomId = rid,
                videoId = this.videoId,
                playing = playing,
                currentTimeSec = currentTimeSec,
                playbackRate = playbackRate,
                streamSid = streamSid
            )
            emitState()
            return
        }

        // 別ルームへ切り替える場合は既存ルームを閉じる
        existing?.leave()

        this.roomId = rid
        this.memberCount = 1
        this.isHost = false
        this.hostName = ""
        this.latestSync = null

        val newClient = WatchPartyClient(
            prefs = prefs,
            deviceLabel = deviceLabel,
            onJoined = { joinedRid, host, initialSync ->
                this.roomId = joinedRid
                this.isHost = host
                this.myMemberId = client?.myMemberId.orEmpty()
                if (initialSync.videoId.isNotBlank()) this.videoId = initialSync.videoId
                if (initialSync.from.isNotBlank()) this.hostName = initialSync.from
                this.latestSync = initialSync
                emitState()
                currentDispatchListener()?.onPartyJoined(joinedRid, host, initialSync)
            },
            onSyncReceived = { sync ->
                if (sync.videoId.isNotBlank()) this.videoId = sync.videoId
                this.latestSync = sync
                currentDispatchListener()?.onPartySyncReceived(sync)
            },
            onMembersUpdated = { summary ->
                this.memberCount = summary.count
                this.members = summary.members
                if (summary.hostName.isNotBlank()) this.hostName = summary.hostName
                this.isHost = client?.isHost == true
                if (this.myMemberId.isBlank()) this.myMemberId = client?.myMemberId.orEmpty()
                emitState()
                currentDispatchListener()?.onPartyMembersUpdated(summary)
            },
            onRoleChanged = { host ->
                this.isHost = host
                emitState()
                if (host) com.streamcast.app.audio.NotificationSoundPlayer.play(com.streamcast.app.audio.NotificationSoundPlayer.SoundKind.JOIN)
                currentDispatchListener()?.onPartyRoleChanged(host)
            },
            onChatReceived = { name, msg ->
                val myName = try {
                    val u = org.json.JSONObject(prefs.cachedUserJson)
                    u.optString("display_name").ifBlank { u.optString("username") }
                } catch (_: Exception) { "" }
                if (myName.isBlank() || name != myName) {
                    com.streamcast.app.audio.NotificationSoundPlayer.play(com.streamcast.app.audio.NotificationSoundPlayer.SoundKind.CHAT)
                }
                currentDispatchListener()?.onPartyChatReceived(name, msg)
            }
        )
        client = newClient
        newClient.join(
            roomId = rid,
            videoId = this.videoId,
            playing = playing,
            currentTimeSec = currentTimeSec,
            playbackRate = playbackRate,
            streamSid = streamSid
        )
        emitState()
    }

    fun leaveActiveParty() {
        try { client?.leave() } catch (_: Exception) {}
        client = null
        roomId = ""
        videoId = ""
        videoTitle = ""
        isHost = false
        memberCount = 0
        hostName = ""
        myMemberId = ""
        members = emptyList()
        latestSync = null
        emitState()
    }

    private fun emitState() {
        val snap = snapshot()
        mainHandler.post {
            stateListeners.toList().forEach { it(snap) }
        }
    }
}
