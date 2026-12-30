package com.streamcast.app.audio

import android.app.Notification
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.net.Uri
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.Looper
import android.os.PowerManager
import androidx.annotation.OptIn
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.HttpDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.upstream.DefaultLoadErrorHandlingPolicy
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import androidx.media3.session.MediaStyleNotificationHelper
import com.streamcast.app.R
import com.streamcast.app.StreamCastApp
import com.streamcast.app.network.NetworkPolicyMonitor
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.network.WatchPartyMemberSummary
import com.streamcast.app.network.WatchPartySessionManager
import com.streamcast.app.network.WatchPartySyncState
import com.streamcast.app.offline.OfflineRepository
import com.streamcast.app.prefs.AppPrefs
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Request
import java.io.File
import java.util.concurrent.CopyOnWriteArraySet

data class MusicQueueTrack(
    val videoId: String,
    val title: String,
    val artist: String,
    val thumbUrl: String = "",
    val offline: Boolean = false,
    val formatLabel: String = ""
)

/**
 * マルチコーデック・ハイレゾ対応 音楽専用 & バックグラウンド再生サービス。
 * - Dolby Atmos / E-AC-3 / FLAC ロスレス / Opus 256k / AAC 320k / 低速回線 Opus 96k に対応
 * - AudioDspEngine (10バンドEQ + 空間オーディオ + 低音ブースト + ナイトモード) をオーディオセッションに常時適用
 * - プレイリストキュー・シャッフル・リピート (OFF / 全曲 / 1曲)・シーク・ロック画面通知に対応
 */
class BackgroundAudioService : MediaSessionService() {

    private var player: ExoPlayer? = null
    private var mediaSession: MediaSession? = null
    private var dspEngine: AudioDspEngine? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private val mainHandler = Handler(Looper.getMainLooper())
    private lateinit var prefs: AppPrefs
    private lateinit var api: StreamCastApi
    private lateinit var offlineRepo: OfflineRepository
    private var activeFallbackAudioUrl: String = ""
    private var activeFallbackHeaders: Map<String, String> = emptyMap()
    private var activeFallbackMeta: MediaMetadata? = null
    private var activeFallbackUsed: Boolean = false
    private var consecutiveRecoveries: Int = 0
    private var isRecoveringAudio: Boolean = false
    private var waitingForNetworkRecovery: Boolean = false
    private var lastSavedProgressSec: Double = -1.0
    private var progressSaveTick: Int = 0
    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var connectivityManager: ConnectivityManager? = null
    private var networkCallback: ConnectivityManager.NetworkCallback? = null
    private var pendingRecoveryRunnable: Runnable? = null

    // Watch Party 音声モード双方向同期状態
    private var wpSuppressSync: Boolean = false
    private var wpSwitchingTrack: Boolean = false
    private var wpLastAppliedForceSeq: Long = -1L
    private var wpLastHardSeekElapsedMs: Long = 0L
    private var wpLastDriftReportElapsedMs: Long = 0L
    private var wpLastHostHbElapsedMs: Long = 0L
    private var wpSmoothedDriftSec: Double = 0.0
    private var wpPendingSync: WatchPartySyncState? = null
    private var wpSuppressClearRunnable: Runnable? = null

    private fun isWpActive(): Boolean = WatchPartySessionManager.isActive() && currentState.active
    private fun isWpHost(): Boolean = isWpActive() && WatchPartySessionManager.isHost
    private fun isWpGuest(): Boolean = isWpActive() && !WatchPartySessionManager.isHost

    private fun setWpSuppressWindow(durationMs: Long = 450L) {
        wpSuppressSync = true
        wpSuppressClearRunnable?.let { mainHandler.removeCallbacks(it) }
        val r = Runnable { wpSuppressSync = false }
        wpSuppressClearRunnable = r
        mainHandler.postDelayed(r, durationMs)
    }

    private fun emitWpHostAudioSync(reason: String, force: Boolean) {
        if (!isWpHost() || wpSuppressSync || wpSwitchingTrack) return
        val exo = player ?: return
        val vid = currentState.videoId
        if (vid.isBlank()) return
        val posSec = (exo.currentPosition.coerceAtLeast(0L)) / 1000.0
        val rate = exo.playbackParameters.speed.coerceIn(0.25f, 4.0f)
        WatchPartySessionManager.client?.sendSync(
            videoId = vid,
            playing = exo.isPlaying || (reason == "play" && exo.playWhenReady),
            currentTimeSec = posSec,
            playbackRate = rate,
            reason = reason,
            force = force,
            playbackMode = "audio"
        )
    }

    private fun applyWpRemoteSyncToAudio(sync: WatchPartySyncState, isInitialJoin: Boolean = false) {
        if (!WatchPartySessionManager.isActive() || WatchPartySessionManager.isHost || !currentState.active) return
        val exo = player ?: return
        val wpClient = WatchPartySessionManager.client ?: return

        // ホストが別動画へ切り替えたら、音楽モードのまま新トラックへ自動追従
        if (sync.videoId.isNotBlank() && sync.videoId != currentState.videoId) {
            wpPendingSync = sync
            val targetPos = wpClient.computeAuthoritativeTimeSec(sync)
            playAudioOnly(
                videoId = sync.videoId,
                title = sync.videoId,
                artist = "StreamCast",
                thumbUrl = "",
                startSec = targetPos,
                token = prefs.authToken,
                forceOnline = true,
                autoPlay = sync.playing,
                fromParty = true
            )
            return
        }
        if (wpSwitchingTrack || exo.playbackState == Player.STATE_IDLE) {
            wpPendingSync = sync
            return
        }

        val isExplicitForce = (sync.force || isInitialJoin) && (
            sync.reason == "seek" || sync.reason == "seeked" || sync.reason == "video_change" ||
            sync.reason == "video_ready" || sync.reason == "resync" || sync.reason == "server_segment_jump" ||
            sync.reason == "play" || sync.reason == "pause" || isInitialJoin
        ) && (sync.seq <= 0L || sync.seq > wpLastAppliedForceSeq || sync.reason == "resync" || isInitialJoin)

        val targetSec = wpClient.computeAuthoritativeTimeSec(sync)
        val curSec = (exo.currentPosition.coerceAtLeast(0L)) / 1000.0
        val drift = targetSec - curSec
        val hostRate = sync.playbackRate.coerceIn(0.25f, 4.0f)
        val nowEl = android.os.SystemClock.elapsedRealtime()

        setWpSuppressWindow(500L)
        val mustHardSeek = isExplicitForce || !sync.playing || (kotlin.math.abs(drift) >= 1.80 && (nowEl - wpLastHardSeekElapsedMs) >= 3000L)
        if (mustHardSeek) {
            if (isExplicitForce && sync.seq > wpLastAppliedForceSeq) wpLastAppliedForceSeq = sync.seq
            if (kotlin.math.abs(drift) >= 0.35 || !sync.playing) {
                exo.seekTo((targetSec * 1000.0).toLong().coerceAtLeast(0L))
                wpLastHardSeekElapsedMs = nowEl
                wpSmoothedDriftSec = 0.0
            }
            if (kotlin.math.abs(exo.playbackParameters.speed - hostRate) >= 0.005f) {
                exo.playbackParameters = PlaybackParameters(hostRate)
            }
        }
        if (sync.playing && !exo.playWhenReady) {
            exo.play()
        } else if (!sync.playing && exo.playWhenReady) {
            exo.pause()
        }
    }

    private fun runWpAudioDriftStep(exo: ExoPlayer) {
        if (!isWpGuest() || wpSwitchingTrack) return
        val wpClient = WatchPartySessionManager.client ?: return
        val auth = WatchPartySessionManager.latestSync ?: wpClient.latestSyncState ?: return
        if (auth.videoId.isNotBlank() && auth.videoId != currentState.videoId) return
        if (exo.playbackState != Player.STATE_READY) return

        val hostRate = auth.playbackRate.coerceIn(0.25f, 4.0f)
        val targetSec = wpClient.computeAuthoritativeTimeSec(auth)
        val curSec = (exo.currentPosition.coerceAtLeast(0L)) / 1000.0
        val rawDrift = targetSec - curSec
        val nowEl = android.os.SystemClock.elapsedRealtime()

        if (!auth.playing) {
            wpSmoothedDriftSec = 0.0
            if (kotlin.math.abs(exo.playbackParameters.speed - hostRate) >= 0.005f) {
                exo.playbackParameters = PlaybackParameters(hostRate)
            }
            if (exo.isPlaying) {
                setWpSuppressWindow(300L)
                exo.pause()
            }
            return
        }
        if (!exo.isPlaying) return

        wpSmoothedDriftSec = if (kotlin.math.abs(rawDrift) > 1.2) rawDrift else (wpSmoothedDriftSec * 0.35 + rawDrift * 0.65)
        val absDrift = kotlin.math.abs(wpSmoothedDriftSec)
        var appliedRate = hostRate

        if (kotlin.math.abs(rawDrift) >= 1.15 && (nowEl - wpLastHardSeekElapsedMs) >= 1800L) {
            setWpSuppressWindow(400L)
            exo.seekTo((targetSec * 1000.0).toLong().coerceAtLeast(0L))
            wpLastHardSeekElapsedMs = nowEl
            wpSmoothedDriftSec = 0.0
            exo.playbackParameters = PlaybackParameters(hostRate)
        } else if (absDrift >= 0.04) {
            val gain = (wpSmoothedDriftSec * 0.42).coerceIn(-0.16, 0.18).toFloat()
            appliedRate = (hostRate * (1.0f + gain)).coerceIn(0.5f, 2.0f)
            if (kotlin.math.abs(exo.playbackParameters.speed - appliedRate) >= 0.005f) {
                exo.playbackParameters = PlaybackParameters(appliedRate)
            }
        } else if (kotlin.math.abs(exo.playbackParameters.speed - hostRate) >= 0.005f) {
            exo.playbackParameters = PlaybackParameters(hostRate)
        }

        if ((nowEl - wpLastDriftReportElapsedMs) >= 2000L) {
            wpLastDriftReportElapsedMs = nowEl
            wpClient.sendDriftReport((wpSmoothedDriftSec * 1000.0).toInt(), appliedRate)
        }
    }

    private val wpBgListener = object : WatchPartySessionManager.ActivityListener {
        override fun onPartyJoined(roomId: String, isHost: Boolean, initialSync: WatchPartySyncState) {
            mainHandler.post {
                if (!currentState.active) return@post
                WatchPartySessionManager.client?.sendPlaybackMode("audio")
                if (!isHost) applyWpRemoteSyncToAudio(initialSync, isInitialJoin = true)
            }
        }
        override fun onPartySyncReceived(sync: WatchPartySyncState) {
            mainHandler.post {
                if (!currentState.active) return@post
                applyWpRemoteSyncToAudio(sync, isInitialJoin = false)
            }
        }
        override fun onPartyMembersUpdated(summary: WatchPartyMemberSummary) {}
        override fun onPartyRoleChanged(isHost: Boolean) {
            mainHandler.post {
                if (!currentState.active) return@post
                if (isHost) {
                    emitWpHostAudioSync("mode_switch", force = false)
                } else {
                    WatchPartySessionManager.client?.requestSync()
                }
            }
        }
        override fun onPartyChatReceived(name: String, message: String) {}
    }

    private val progressTicker = object : Runnable {
        override fun run() {
            val exo = player
            if (exo != null && currentState.active) {
                val posSec = exo.currentPosition.coerceAtLeast(0L) / 1000.0
                val durSec = exo.duration.takeIf { it > 0 && it != C.TIME_UNSET }?.let { it / 1000.0 } ?: currentState.durationSec
                val fmt = readLiveFormatBadge(exo)
                val updated = currentState.copy(
                    isPlaying = exo.isPlaying,
                    positionSec = posSec,
                    durationSec = durSec,
                    formatLabel = fmt.ifBlank { currentState.formatLabel }
                )
                if (updated != currentState) {
                    currentState = updated
                    emitState()
                }
                // Watch Party 音声モード: ホスト定期ハートビート / ゲスト連続ドリフト補正
                if (isWpActive()) {
                    val nowEl = android.os.SystemClock.elapsedRealtime()
                    if (isWpHost()) {
                        if ((nowEl - wpLastHostHbElapsedMs) >= 4000L) {
                            wpLastHostHbElapsedMs = nowEl
                            emitWpHostAudioSync("heartbeat", force = false)
                        }
                    } else {
                        runWpAudioDriftStep(exo)
                    }
                }
                // 20秒ごとにローカル & サーバーへ再生位置を保存 (長時間のバックグラウンド聴取でも進捗を失わない)
                progressSaveTick++
                if (exo.isPlaying && progressSaveTick % 40 == 0 && posSec > 2.0 && kotlin.math.abs(posSec - lastSavedProgressSec) >= 5.0) {
                    lastSavedProgressSec = posSec
                    val vid = currentState.videoId
                    if (vid.isNotBlank()) {
                        prefs.saveLocalProgress(vid, posSec, durSec)
                        if (!currentState.offline && prefs.authToken.isNotBlank()) {
                            scope.launch(Dispatchers.IO) {
                                try { api.sendHeartbeat(vid, posSec, durSec) } catch (_: Exception) {}
                            }
                        }
                    }
                }
            }
            mainHandler.postDelayed(this, 500L)
        }
    }

    private fun acquirePlaybackLocks() {
        try {
            if (wakeLock == null) {
                val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
                wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "StreamCast:BgAudioWakeLock")?.apply {
                    setReferenceCounted(false)
                }
            }
            if (wakeLock?.isHeld == false) {
                // 最大6時間保持し、再生中は定期的に更新・停止時に即解放
                wakeLock?.acquire(6 * 60 * 60 * 1000L)
            }
        } catch (_: Exception) {}
        try {
            if (wifiLock == null) {
                val wm = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
                val lockMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                } else {
                    @Suppress("DEPRECATION")
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF
                }
                wifiLock = wm?.createWifiLock(lockMode, "StreamCast:BgAudioWifiLock")?.apply {
                    setReferenceCounted(false)
                }
            }
            if (wifiLock?.isHeld == false) {
                wifiLock?.acquire()
            }
        } catch (_: Exception) {}
    }

    private fun releasePlaybackLocks() {
        try { if (wakeLock?.isHeld == true) wakeLock?.release() } catch (_: Exception) {}
        try { if (wifiLock?.isHeld == true) wifiLock?.release() } catch (_: Exception) {}
    }

    private fun isNetworkConnected(): Boolean {
        return try {
            val cm = connectivityManager ?: (getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager)
            val net = cm?.activeNetwork ?: return false
            val caps = cm.getNetworkCapabilities(net) ?: return false
            caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
        } catch (_: Exception) { true }
    }

    private fun findHttpCode(err: Throwable?): Int {
        var cur: Throwable? = err
        var depth = 0
        while (cur != null && depth < 8) {
            if (cur is HttpDataSource.InvalidResponseCodeException) return cur.responseCode
            cur = cur.cause
            depth++
        }
        return 0
    }

    private fun scheduleAudioRecovery(delayMs: Long, preferDirectFallback: Boolean = false) {
        pendingRecoveryRunnable?.let { mainHandler.removeCallbacks(it) }
        val r = Runnable {
            pendingRecoveryRunnable = null
            val st = currentState
            if (!st.active || st.offline || st.videoId.isBlank()) {
                isRecoveringAudio = false
                return@Runnable
            }
            if (!isNetworkConnected()) {
                waitingForNetworkRecovery = true
                isRecoveringAudio = false
                return@Runnable
            }
            val resumePos = (player?.currentPosition?.takeIf { it > 0L }?.let { it / 1000.0 } ?: st.positionSec).coerceAtLeast(0.0)
            playAudioOnly(
                videoId = st.videoId,
                title = st.title,
                artist = st.artist,
                thumbUrl = st.thumbUrl,
                startSec = resumePos,
                token = prefs.authToken,
                forceOnline = true,
                preferDirectOnly = preferDirectFallback
            )
        }
        pendingRecoveryRunnable = r
        mainHandler.postDelayed(r, delayMs)
    }

    @OptIn(UnstableApi::class)
    override fun onCreate() {
        super.onCreate()
        prefs = AppPrefs(this)
        api = StreamCastApi(prefs)
        offlineRepo = OfflineRepository(this)
        dspEngine = AudioDspEngine(this, prefs)
        WatchPartySessionManager.attachBackgroundServiceListener(wpBgListener)

        // 画面オフ / Wi-Fi ⇔ 5G 切替後の自動復帰を監視
        try {
            val cm = getSystemService(Context.CONNECTIVITY_SERVICE) as? ConnectivityManager
            connectivityManager = cm
            val cb = object : ConnectivityManager.NetworkCallback() {
                override fun onAvailable(network: Network) {
                    mainHandler.post {
                        val st = currentState
                        val exo = player
                        val needsResume = st.active && !st.offline && st.videoId.isNotBlank() && (
                            waitingForNetworkRecovery ||
                            (exo != null && exo.playbackState == Player.STATE_IDLE && exo.playWhenReady)
                        )
                        if (needsResume) {
                            waitingForNetworkRecovery = false
                            consecutiveRecoveries = 0
                            isRecoveringAudio = true
                            scheduleAudioRecovery(800L, preferDirectFallback = false)
                        }
                    }
                }
            }
            networkCallback = cb
            val req = NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build()
            cm?.registerNetworkCallback(req, cb)
        } catch (_: Exception) {}

        val audioAttrsBuilder = AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S_V2) {
            audioAttrsBuilder.setSpatializationBehavior(C.SPATIALIZATION_BEHAVIOR_AUTO)
        }

        // 電波が一時的に途切れても止まりにくいよう音声バッファを余裕を持って確保 (最大3分先読み)
        val audioLoadControl = DefaultLoadControl.Builder()
            .setBufferDurationsMs(45_000, 180_000, 1_500, 3_000)
            .setBackBuffer(15_000, true)
            .build()

        player = ExoPlayer.Builder(this)
            .setAudioAttributes(audioAttrsBuilder.build(), true)
            .setHandleAudioBecomingNoisy(true)
            .setWakeMode(C.WAKE_MODE_NETWORK)
            .setLoadControl(audioLoadControl)
            .setSeekBackIncrementMs(10_000L)
            .setSeekForwardIncrementMs(10_000L)
            .build().apply {
                addListener(object : Player.Listener {
                    override fun onAudioSessionIdChanged(audioSessionId: Int) {
                        if (audioSessionId > 0) dspEngine?.attach(audioSessionId)
                    }
                    override fun onIsPlayingChanged(isPlaying: Boolean) {
                        val sid = audioSessionId
                        if (sid > 0) dspEngine?.attach(sid)
                        if (isPlaying) {
                            acquirePlaybackLocks()
                        } else if (playbackState != Player.STATE_BUFFERING && !isRecoveringAudio && !waitingForNetworkRecovery) {
                            releasePlaybackLocks()
                            val vid = currentState.videoId
                            val pos = currentPosition.coerceAtLeast(0L) / 1000.0
                            if (vid.isNotBlank() && pos > 1.0) {
                                prefs.saveLocalProgress(vid, pos, currentState.durationSec)
                            }
                        }
                        currentState = currentState.copy(
                            isPlaying = isPlaying,
                            positionSec = (currentPosition.coerceAtLeast(0L) / 1000.0)
                        )
                        emitState()
                        if (isWpHost() && !wpSuppressSync && !wpSwitchingTrack) {
                            emitWpHostAudioSync(if (isPlaying) "play" else "pause", force = true)
                        }
                    }
                    override fun onPlaybackStateChanged(playbackState: Int) {
                        if (playbackState == Player.STATE_BUFFERING && playWhenReady) {
                            acquirePlaybackLocks()
                        } else if (playbackState == Player.STATE_READY) {
                            consecutiveRecoveries = 0
                            isRecoveringAudio = false
                            waitingForNetworkRecovery = false
                            wpSwitchingTrack = false
                            val sid = audioSessionId
                            if (sid > 0) dspEngine?.attach(sid)
                            val dur = duration.takeIf { it > 0 && it != C.TIME_UNSET }?.let { it / 1000.0 } ?: currentState.durationSec
                            val fmt = readLiveFormatBadge(this@apply)
                            currentState = currentState.copy(
                                durationSec = dur,
                                formatLabel = fmt.ifBlank { currentState.formatLabel }
                            )
                            emitState()
                            if (isWpGuest()) {
                                val pend = wpPendingSync ?: WatchPartySessionManager.latestSync
                                wpPendingSync = null
                                if (pend != null) applyWpRemoteSyncToAudio(pend, isInitialJoin = true)
                            }
                        } else if (playbackState == Player.STATE_ENDED) {
                            handleTrackEnded()
                        }
                    }
                    override fun onPlayerError(error: PlaybackException) {
                        val httpCode = findHttpCode(error)
                        val st = currentState
                        if (st.offline || st.videoId.isBlank()) return

                        // 1. 同一セッションの HLS が失敗した場合はまず直接音声URLへ即フォールバック (401/403 以外)
                        if (httpCode != 401 && httpCode != 403 && !activeFallbackUsed && activeFallbackAudioUrl.isNotBlank()) {
                            activeFallbackUsed = true
                            val resumeMs = currentPosition.coerceAtLeast(0L)
                            val fallbackUrl = activeFallbackAudioUrl
                            val fallbackHdrs = activeFallbackHeaders
                            val fallbackMeta = activeFallbackMeta
                            val okFactory = OkHttpDataSource.Factory(api.streamHttpClient)
                                .setUserAgent(StreamCastApi.ANDROID_UA)
                                .setDefaultRequestProperties(fallbackHdrs)
                            val dsFactory = DefaultDataSource.Factory(this@BackgroundAudioService, okFactory)
                            val sourceFactory = DefaultMediaSourceFactory(dsFactory)
                                .setLoadErrorHandlingPolicy(DefaultLoadErrorHandlingPolicy(6))
                            val item = MediaItem.Builder()
                                .setUri(Uri.parse(fallbackUrl))
                                .apply { if (fallbackMeta != null) setMediaMetadata(fallbackMeta) }
                                .build()
                            setMediaSource(sourceFactory.createMediaSource(item))
                            prepare()
                            if (resumeMs > 500L) seekTo(resumeMs)
                            play()
                            return
                        }

                        // 2. トークン期限切れ (401/403)・回線切替・一時的なネットワーク断では新トークンを再取得して自動復帰
                        if (!isNetworkConnected()) {
                            waitingForNetworkRecovery = true
                            isRecoveringAudio = false
                            return
                        }
                        if (consecutiveRecoveries < 8) {
                            consecutiveRecoveries++
                            isRecoveringAudio = true
                            val backoffMs = when (consecutiveRecoveries) {
                                1 -> 1200L
                                2 -> 2500L
                                3 -> 5000L
                                4 -> 8000L
                                else -> 12000L
                            }
                            scheduleAudioRecovery(backoffMs, preferDirectFallback = consecutiveRecoveries >= 3)
                        } else {
                            isRecoveringAudio = false
                            releasePlaybackLocks()
                        }
                    }
                })
            }

        mediaSession = MediaSession.Builder(this, player!!)
            .setId("sc_bg_audio")
            .build()

        mainHandler.postDelayed(progressTicker, 500L)
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = mediaSession

    // タスク一覧からアプリをスワイプ終了しても、音楽再生中または自動復帰待機中ならサービスを止めない
    override fun onTaskRemoved(rootIntent: Intent?) {
        val p = player
        val keepAlive = currentState.active && (
            (p != null && (p.playWhenReady || p.isPlaying)) ||
            isRecoveringAudio ||
            waitingForNetworkRecovery
        )
        if (!keepAlive) {
            stopSelf()
        }
    }

    @OptIn(UnstableApi::class)
    private fun readLiveFormatBadge(exo: ExoPlayer): String {
        val af = exo.audioFormat ?: return ""
        val mime = (af.sampleMimeType ?: "").lowercase()
        val codecName = when {
            mime.contains("eac3-joc") -> "Dolby Atmos"
            mime.contains("eac3") -> "Dolby Digital Plus"
            mime.contains("ac3") -> "Dolby Digital"
            mime.contains("flac") -> "FLAC ロスレス"
            mime.contains("alac") -> "ALAC ロスレス"
            mime.contains("opus") -> "Opus"
            mime.contains("mp4a") || mime.contains("aac") -> "AAC"
            else -> ""
        }
        if (codecName.isBlank()) return ""
        val parts = mutableListOf(codecName)
        if (af.channelCount >= 6) parts.add(if (af.channelCount >= 8) "7.1ch" else "5.1ch")
        if (af.sampleRate > 0) {
            val khz = af.sampleRate / 1000.0
            parts.add(if (af.sampleRate % 1000 == 0) "${af.sampleRate / 1000}kHz" else String.format(java.util.Locale.US, "%.1fkHz", khz))
        }
        if (af.bitrate > 0 && !mime.contains("flac") && !mime.contains("alac")) {
            parts.add("${af.bitrate / 1000}kbps")
        }
        return parts.joinToString(" · ")
    }

    private fun handleTrackEnded() {
        // Watch Party ゲスト時は勝手に次の曲へ進まずホストの指示を待つ
        if (isWpGuest()) {
            currentState = currentState.copy(isPlaying = false)
            emitState()
            return
        }
        when (repeatMode) {
            REPEAT_ONE -> {
                player?.seekTo(0)
                player?.play()
            }
            else -> {
                val canAdvance = continuousPlayEnabled || repeatMode == REPEAT_ALL
                if (canAdvance && queueTracks.size > 1 && (repeatMode == REPEAT_ALL || currentQueueIndex + 1 < queueTracks.size || shuffleEnabled)) {
                    skipTrack(+1)
                } else if (canAdvance && !currentState.offline && currentState.videoId.isNotBlank()) {
                    // キュー末尾に達した場合、現在曲のおすすめを新規取得して連続再生を継続
                    val seedVid = currentState.videoId
                    scope.launch {
                        val added = fetchAndAppendRecommendations(seedVid, null)
                        if (added > 0 && currentQueueIndex + 1 < queueTracks.size) {
                            skipTrack(+1)
                        } else {
                            currentState = currentState.copy(isPlaying = false)
                            emitState()
                        }
                    }
                } else {
                    currentState = currentState.copy(isPlaying = false)
                    emitState()
                }
            }
        }
    }

    private suspend fun fetchAndAppendRecommendations(videoId: String, nextEpisodeObj: org.json.JSONObject?): Int {
        if (videoId.isBlank()) return 0
        val newTracks = mutableListOf<MusicQueueTrack>()
        if (nextEpisodeObj != null) {
            val nid = StreamCastApi.safeStr(nextEpisodeObj, "id", StreamCastApi.safeStr(nextEpisodeObj, "video_id"))
            if (nid.isNotBlank() && nid != videoId) {
                val nTitle = StreamCastApi.safeStr(nextEpisodeObj, "title", nid)
                val nArtist = StreamCastApi.safeStr(nextEpisodeObj, "uploaderName", StreamCastApi.safeStr(nextEpisodeObj, "uploader_name", "StreamCast"))
                val nThumbRaw = StreamCastApi.safeStr(nextEpisodeObj, "thumbnailUrl", StreamCastApi.safeStr(nextEpisodeObj, "thumbnail"))
                newTracks.add(
                    MusicQueueTrack(
                        videoId = nid,
                        title = nTitle,
                        artist = nArtist,
                        thumbUrl = api.resolveImageUrl(nid, nThumbRaw),
                        offline = false,
                        formatLabel = "次のエピソード"
                    )
                )
            }
        }
        val recs = try { api.getRecommendations(videoId) } catch (_: Exception) { org.json.JSONArray() }
        for (i in 0 until recs.length()) {
            val o = recs.optJSONObject(i) ?: continue
            val rid = StreamCastApi.safeStr(o, "id")
            if (rid.isBlank() || rid == videoId) continue
            val rTitle = StreamCastApi.safeStr(o, "title", rid)
            val rArtist = StreamCastApi.safeStr(o, "uploader_name", StreamCastApi.safeStr(o, "uploaderName", "StreamCast"))
            val rThumbRaw = StreamCastApi.safeStr(o, "thumbnailUrl", StreamCastApi.safeStr(o, "thumbnail"))
            newTracks.add(
                MusicQueueTrack(
                    videoId = rid,
                    title = rTitle,
                    artist = rArtist,
                    thumbUrl = api.resolveImageUrl(rid, rThumbRaw),
                    offline = false,
                    formatLabel = "おすすめ"
                )
            )
        }
        if (newTracks.isEmpty()) return 0
        val existingIds = queueTracks.map { it.videoId }.toMutableSet()
        val toAppend = newTracks.filter { existingIds.add(it.videoId) }.take(20)
        if (toAppend.isEmpty()) return 0
        queueTracks = queueTracks + toAppend
        emitState()
        return toAppend.size
    }

    private fun skipTrack(delta: Int) {
        if (queueTracks.isEmpty()) rebuildOfflineQueueIfEmpty()
        if (queueTracks.isEmpty()) return
        val nextIdx = if (shuffleEnabled && queueTracks.size > 1) {
            val candidates = queueTracks.indices.filter { it != currentQueueIndex }
            candidates.random()
        } else {
            ((currentQueueIndex + delta) % queueTracks.size + queueTracks.size) % queueTracks.size
        }
        currentQueueIndex = nextIdx
        val tr = queueTracks[nextIdx]
        playAudioOnly(tr.videoId, tr.title, tr.artist, tr.thumbUrl, 0.0, prefs.authToken, forceOnline = false)
    }

    private fun rebuildOfflineQueueIfEmpty() {
        if (queueTracks.isNotEmpty()) return
        val items = offlineRepo.listAll().filter { it.status == "done" }
        queueTracks = items.map {
            MusicQueueTrack(
                videoId = it.videoId,
                title = it.title,
                artist = it.uploaderName.ifBlank { "StreamCast" },
                thumbUrl = "",
                offline = true,
                formatLabel = it.audioLabel.ifBlank { it.quality }
            )
        }
    }

    @OptIn(UnstableApi::class)
    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        super.onStartCommand(intent, flags, startId)
        when (intent?.action) {
            ACTION_PLAY_AUDIO -> {
                val videoId = intent.getStringExtra(EXTRA_VIDEO_ID) ?: return START_NOT_STICKY
                val title = intent.getStringExtra(EXTRA_TITLE) ?: "音声再生"
                val artist = intent.getStringExtra(EXTRA_ARTIST) ?: "StreamCast"
                val thumbUrl = intent.getStringExtra(EXTRA_THUMB_URL) ?: ""
                val startSec = intent.getDoubleExtra(EXTRA_POSITION_SEC, 0.0)
                val token = intent.getStringExtra(EXTRA_TOKEN) ?: prefs.authToken
                val forceOnline = intent.getBooleanExtra(EXTRA_FORCE_ONLINE, false)
                val autoPlay = intent.getBooleanExtra(EXTRA_AUTO_PLAY, true)
                try {
                    startForeground(NOTIF_ID, buildAudioNotif(videoId, title, artist, null))
                } catch (_: Exception) {}
                rebuildOfflineQueueIfEmpty()
                val idx = queueTracks.indexOfFirst { it.videoId == videoId }
                if (idx >= 0) {
                    currentQueueIndex = idx
                } else {
                    queueTracks = listOf(MusicQueueTrack(videoId, title, artist, thumbUrl)) + queueTracks
                    currentQueueIndex = 0
                }
                playAudioOnly(videoId, title, artist, thumbUrl, startSec, token, forceOnline || WatchPartySessionManager.isActive(), autoPlay = autoPlay)
            }
            ACTION_TOGGLE -> {
                if (isWpGuest()) return START_STICKY
                player?.let { p ->
                    if (p.isPlaying) p.pause() else p.play()
                }
            }
            ACTION_SEEK -> {
                if (isWpGuest()) return START_STICKY
                val posMs = intent.getLongExtra(EXTRA_SEEK_MS, 0L).coerceAtLeast(0L)
                player?.seekTo(posMs)
                currentState = currentState.copy(positionSec = posMs / 1000.0)
                emitState()
                if (isWpHost()) emitWpHostAudioSync("seeked", force = true)
            }
            ACTION_NEXT -> {
                if (isWpGuest()) return START_STICKY
                skipTrack(+1)
            }
            ACTION_PREV -> {
                if (isWpGuest()) return START_STICKY
                val curMs = player?.currentPosition ?: 0L
                if (curMs > 3500L) {
                    player?.seekTo(0L)
                    if (isWpHost()) emitWpHostAudioSync("seeked", force = true)
                } else {
                    skipTrack(-1)
                }
            }
            ACTION_RELOAD_QUALITY -> {
                val st = currentState
                if (st.active && st.videoId.isNotBlank() && !st.offline) {
                    val pos = (player?.currentPosition ?: 0L) / 1000.0
                    playAudioOnly(st.videoId, st.title, st.artist, st.thumbUrl, pos, prefs.authToken, forceOnline = true)
                }
            }
            ACTION_STOP -> {
                pendingRecoveryRunnable?.let { mainHandler.removeCallbacks(it) }
                pendingRecoveryRunnable = null
                isRecoveringAudio = false
                waitingForNetworkRecovery = false
                val vid = currentState.videoId
                val pos = (player?.currentPosition ?: 0L) / 1000.0
                if (vid.isNotBlank() && pos > 1.0) {
                    prefs.saveLocalProgress(vid, pos, currentState.durationSec)
                    if (!currentState.offline && prefs.authToken.isNotBlank()) {
                        scope.launch(Dispatchers.IO) {
                            try { api.sendHeartbeat(vid, pos, currentState.durationSec) } catch (_: Exception) {}
                        }
                    }
                }
                player?.stop()
                releasePlaybackLocks()
                currentState = BgAudioState()
                emitState()
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
        }
        return START_STICKY
    }

    private fun resolvePreferredAudioProfile(): String {
        val net = try { NetworkPolicyMonitor(this, prefs) {}.currentState().networkType } catch (_: Exception) { "wifi" }
        return if (net == "cellular") prefs.audioQualityCellular else prefs.audioQualityWifi
    }

    @OptIn(UnstableApi::class)
    private fun playAudioOnly(
        videoId: String,
        title: String,
        artist: String,
        thumbUrl: String,
        startSec: Double,
        token: String,
        forceOnline: Boolean,
        preferDirectOnly: Boolean = false,
        autoPlay: Boolean = true,
        fromParty: Boolean = false
    ) {
        val partyActive = WatchPartySessionManager.isActive()
        val hostSwitchedVideo = partyActive && WatchPartySessionManager.isHost && !fromParty &&
            WatchPartySessionManager.videoId.isNotBlank() && WatchPartySessionManager.videoId != videoId
        if (partyActive) {
            wpSwitchingTrack = true
            setWpSuppressWindow(700L)
            WatchPartySessionManager.client?.sendPlaybackMode("audio")
        }
        scope.launch {
            acquirePlaybackLocks()
            val localAudio: File? = if (!forceOnline && !partyActive) offlineRepo.getAudioFileIfReady(videoId) else null
            val exo = player ?: return@launch

            if (localAudio != null && localAudio.exists()) {
                val offItem = offlineRepo.listAll().firstOrNull { it.videoId == videoId }
                val fmtHint = offItem?.audioLabel?.takeIf { it.isNotBlank() }?.let { "$it · オフライン" } ?: "オフライン音声"
                val localThumb = offlineRepo.getThumbFile(videoId)
                val artBytes = withContext(Dispatchers.IO) {
                    if (localThumb.exists()) try { localThumb.readBytes() } catch (_: Exception) { null } else null
                }
                val artBmp = artBytes?.let { try { BitmapFactory.decodeByteArray(it, 0, it.size) } catch (_: Exception) { null } }
                val meta = MediaMetadata.Builder()
                    .setTitle(title)
                    .setArtist(artist)
                    .setAlbumTitle(fmtHint)
                    .apply {
                        if (artBytes != null) setArtworkData(artBytes, MediaMetadata.PICTURE_TYPE_FRONT_COVER)
                        else if (localThumb.exists()) setArtworkUri(Uri.fromFile(localThumb))
                    }.build()
                val item = MediaItem.Builder()
                    .setUri(Uri.fromFile(localAudio))
                    .setMediaMetadata(meta)
                    .build()
                exo.setMediaItem(item)
                exo.prepare()
                if (startSec > 0.5) exo.seekTo((startSec * 1000).toLong())
                exo.play()
                if (exo.audioSessionId > 0) dspEngine?.attach(exo.audioSessionId)
                try { NotificationManagerCompat.from(this@BackgroundAudioService).notify(NOTIF_ID, buildAudioNotif(videoId, title, "$artist · $fmtHint", artBmp)) } catch (_: Exception) {}
                updateState(videoId, title, artist, if (localThumb.exists()) localThumb.absolutePath else thumbUrl, true, startSec, 0.0, fmtHint, offline = true)
                return@launch
            }

            val profile = resolvePreferredAudioProfile()
            val supportsAtmos = AudioDspEngine.isSpatializerReady(this@BackgroundAudioService) || profile == "atmos"
            val bundle = withContext(Dispatchers.IO) {
                api.getPlaybackBundle(videoId, token, audioProfile = profile, supportsAtmos = supportsAtmos)
            }
            if (bundle == null) {
                if (!isNetworkConnected()) {
                    waitingForNetworkRecovery = true
                    isRecoveringAudio = false
                } else if (consecutiveRecoveries < 8) {
                    consecutiveRecoveries++
                    isRecoveringAudio = true
                    scheduleAudioRecovery(3000L * consecutiveRecoveries.coerceAtMost(4), preferDirectFallback = preferDirectOnly)
                }
                return@launch
            }
            val playback = bundle.optJSONObject("playback") ?: return@launch
            val audioHlsUrl = playback.optString("audioOnlyHlsUrl", "")
            val audioDirectUrl = playback.optString("audioOnlyUrl", "")
            val primaryAudioUrl = if (preferDirectOnly && audioDirectUrl.isNotBlank()) audioDirectUrl else audioHlsUrl.ifBlank { audioDirectUrl }
            if (primaryAudioUrl.isBlank()) return@launch
            val fmtLabel = playback.optString("audioOnlyLabel", "AAC 192k")
            val headersObj = playback.optJSONObject("headers")
            val headerMap = mutableMapOf<String, String>()
            headerMap["X-SC-Client"] = "native_app"
            headerMap["User-Agent"] = StreamCastApi.ANDROID_UA
            headersObj?.keys()?.forEach { k -> headerMap[k] = headersObj.optString(k) }

            val vObjMeta = bundle.optJSONObject("video")
            val resolvedTitle = title.takeIf { it.isNotBlank() && it != videoId }
                ?: StreamCastApi.safeStr(vObjMeta, "title", videoId)
            val resolvedArtist = artist.takeIf { it.isNotBlank() && it != "StreamCast" }
                ?: StreamCastApi.safeStr(vObjMeta, "uploader_name", StreamCastApi.safeStr(vObjMeta, "uploaderName", "StreamCast"))
            val resolvedThumb = thumbUrl.ifBlank {
                api.resolveImageUrl(videoId, StreamCastApi.safeStr(vObjMeta, "thumbnailUrl", StreamCastApi.safeStr(vObjMeta, "thumbnail")))
            }
            val artBytes = withContext(Dispatchers.IO) { fetchArtworkBytes(resolvedThumb, token) }
            val artBmp = artBytes?.let { try { BitmapFactory.decodeByteArray(it, 0, it.size) } catch (_: Exception) { null } }

            val okFactory = OkHttpDataSource.Factory(api.streamHttpClient)
                .setUserAgent(StreamCastApi.ANDROID_UA)
                .setDefaultRequestProperties(headerMap)
            val dsFactory = DefaultDataSource.Factory(this@BackgroundAudioService, okFactory)
            val sourceFactory = DefaultMediaSourceFactory(dsFactory)
                .setLoadErrorHandlingPolicy(DefaultLoadErrorHandlingPolicy(6))

            val meta = MediaMetadata.Builder()
                .setTitle(resolvedTitle)
                .setArtist(resolvedArtist)
                .setAlbumTitle(fmtLabel)
                .apply {
                    if (artBytes != null) setArtworkData(artBytes, MediaMetadata.PICTURE_TYPE_FRONT_COVER)
                    else if (resolvedThumb.isNotBlank()) setArtworkUri(Uri.parse(resolvedThumb))
                }.build()

            activeFallbackUsed = false
            activeFallbackAudioUrl = if (audioDirectUrl.isNotBlank() && audioDirectUrl != primaryAudioUrl) audioDirectUrl else ""
            activeFallbackHeaders = headerMap.toMap()
            activeFallbackMeta = meta

            val mediaItem = MediaItem.Builder()
                .setUri(Uri.parse(primaryAudioUrl))
                .apply {
                    if (primaryAudioUrl.contains(".m3u8", ignoreCase = true)) {
                        setMimeType(MimeTypes.APPLICATION_M3U8)
                    }
                }
                .setMediaMetadata(meta)
                .build()

            exo.setMediaSource(sourceFactory.createMediaSource(mediaItem))
            exo.prepare()
            if (startSec > 0.5) exo.seekTo((startSec * 1000).toLong())
            if (autoPlay) exo.play() else exo.pause()
            if (exo.audioSessionId > 0) dspEngine?.attach(exo.audioSessionId)
            try { NotificationManagerCompat.from(this@BackgroundAudioService).notify(NOTIF_ID, buildAudioNotif(videoId, resolvedTitle, "$resolvedArtist · $fmtLabel", artBmp)) } catch (_: Exception) {}
            updateState(videoId, resolvedTitle, resolvedArtist, resolvedThumb, autoPlay, startSec, 0.0, fmtLabel, offline = false)

            if (partyActive) {
                WatchPartySessionManager.updateVideoMeta(videoId, resolvedTitle)
                WatchPartySessionManager.client?.sendPlaybackMode("audio")
                if (WatchPartySessionManager.isHost) {
                    if (hostSwitchedVideo) {
                        WatchPartySessionManager.client?.sendSync(
                            videoId = videoId,
                            playing = autoPlay,
                            currentTimeSec = startSec,
                            playbackRate = 1.0f,
                            reason = "video_change",
                            force = true,
                            playbackMode = "audio"
                        )
                    } else {
                        WatchPartySessionManager.client?.sendSync(
                            videoId = videoId,
                            playing = autoPlay,
                            currentTimeSec = startSec,
                            playbackRate = 1.0f,
                            reason = "mode_switch",
                            force = false,
                            playbackMode = "audio"
                        )
                    }
                } else {
                    val latest = WatchPartySessionManager.latestSync
                    if (latest != null && latest.videoId == videoId) {
                        wpPendingSync = latest
                    } else {
                        WatchPartySessionManager.client?.requestSync()
                    }
                }
            }

            // 動画と同じように「次に再生」へおすすめ動画・次エピソードを自動追加 (残り3曲未満のとき補充)
            val remainingAhead = (queueTracks.size - 1 - currentQueueIndex).coerceAtLeast(0)
            if (remainingAhead < 3) {
                val nextEp = bundle.optJSONObject("nextEpisode")
                scope.launch {
                    fetchAndAppendRecommendations(videoId, nextEp)
                }
            }
        }
    }

    private fun fetchArtworkBytes(url: String, token: String): ByteArray? {
        if (url.isBlank() || (!url.startsWith("http://") && !url.startsWith("https://"))) return null
        return try {
            val req = Request.Builder().url(url).apply {
                if (token.isNotBlank()) header("Authorization", "Bearer $token")
            }.build()
            api.httpClient.newCall(req).execute().use { res ->
                if (res.isSuccessful) res.body?.bytes() else null
            }
        } catch (_: Exception) { null }
    }

    private fun updateState(
        vid: String,
        title: String,
        artist: String,
        thumbUrl: String,
        playing: Boolean,
        pos: Double,
        dur: Double,
        formatLabel: String,
        offline: Boolean
    ) {
        currentState = BgAudioState(
            active = true,
            videoId = vid,
            title = title,
            artist = artist,
            thumbUrl = thumbUrl,
            isPlaying = playing,
            positionSec = pos,
            durationSec = dur,
            formatLabel = formatLabel,
            offline = offline,
            shuffle = shuffleEnabled,
            repeatMode = repeatMode,
            continuousPlay = continuousPlayEnabled,
            queueSize = queueTracks.size
        )
        emitState()
    }

    private fun emitState() {
        val snap = currentState.copy(
            shuffle = shuffleEnabled,
            repeatMode = repeatMode,
            continuousPlay = continuousPlayEnabled,
            queueSize = queueTracks.size
        )
        currentState = snap
        stateListeners.forEach { try { it(snap) } catch (_: Exception) {} }
    }

    @OptIn(UnstableApi::class)
    private fun buildAudioNotif(videoId: String, title: String, artist: String, artBmp: Bitmap?): Notification {
        val openIntent = Intent(this, MusicPlayerActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val contentPi = PendingIntent.getActivity(this, 4102, openIntent, piFlags)
        val builder = NotificationCompat.Builder(this, StreamCastApp.CHANNEL_AUDIO)
            .setSmallIcon(R.drawable.ic_headphones)
            .setContentTitle(title.ifBlank { "StreamCast 音楽" })
            .setContentText(artist.ifBlank { "音楽再生中" })
            .setContentIntent(contentPi)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setSilent(true)
            .setOngoing(true)
        if (artBmp != null) builder.setLargeIcon(artBmp)
        mediaSession?.let { sess ->
            builder.setStyle(MediaStyleNotificationHelper.MediaStyle(sess))
        }
        return builder.build()
    }

    override fun onDestroy() {
        WatchPartySessionManager.detachBackgroundServiceListener(wpBgListener)
        wpSuppressClearRunnable?.let { mainHandler.removeCallbacks(it) }
        wpSuppressClearRunnable = null
        pendingRecoveryRunnable?.let { mainHandler.removeCallbacks(it) }
        pendingRecoveryRunnable = null
        mainHandler.removeCallbacks(progressTicker)
        try {
            networkCallback?.let { connectivityManager?.unregisterNetworkCallback(it) }
        } catch (_: Exception) {}
        networkCallback = null
        releasePlaybackLocks()
        dspEngine?.release()
        dspEngine = null
        scope.cancel()
        mediaSession?.release()
        mediaSession = null
        player?.release()
        player = null
        super.onDestroy()
    }

    data class BgAudioState(
        val active: Boolean = false,
        val videoId: String = "",
        val title: String = "",
        val artist: String = "",
        val thumbUrl: String = "",
        val isPlaying: Boolean = false,
        val positionSec: Double = 0.0,
        val durationSec: Double = 0.0,
        val formatLabel: String = "",
        val offline: Boolean = false,
        val shuffle: Boolean = false,
        val repeatMode: Int = REPEAT_OFF,
        val continuousPlay: Boolean = true,
        val queueSize: Int = 0
    )

    companion object {
        private const val NOTIF_ID = 4102
        const val REPEAT_OFF = 0
        const val REPEAT_ALL = 1
        const val REPEAT_ONE = 2

        const val ACTION_PLAY_AUDIO = "com.streamcast.app.ACTION_PLAY_AUDIO"
        const val ACTION_TOGGLE = "com.streamcast.app.ACTION_TOGGLE"
        const val ACTION_STOP = "com.streamcast.app.ACTION_STOP"
        const val ACTION_SEEK = "com.streamcast.app.ACTION_SEEK"
        const val ACTION_NEXT = "com.streamcast.app.ACTION_NEXT"
        const val ACTION_PREV = "com.streamcast.app.ACTION_PREV"
        const val ACTION_RELOAD_QUALITY = "com.streamcast.app.ACTION_RELOAD_QUALITY"

        const val EXTRA_VIDEO_ID = "video_id"
        const val EXTRA_TITLE = "title"
        const val EXTRA_ARTIST = "artist"
        const val EXTRA_THUMB_URL = "thumb_url"
        const val EXTRA_POSITION_SEC = "position_sec"
        const val EXTRA_TOKEN = "token"
        const val EXTRA_FORCE_ONLINE = "force_online"
        const val EXTRA_AUTO_PLAY = "auto_play"
        const val EXTRA_SEEK_MS = "seek_ms"

        @Volatile var currentState: BgAudioState = BgAudioState()
            private set
        @Volatile var queueTracks: List<MusicQueueTrack> = emptyList()
        @Volatile var currentQueueIndex: Int = 0
        @Volatile var shuffleEnabled: Boolean = false
        @Volatile var repeatMode: Int = REPEAT_OFF
        @Volatile var continuousPlayEnabled: Boolean = true

        private val stateListeners = CopyOnWriteArraySet<(BgAudioState) -> Unit>()

        fun addStateListener(l: (BgAudioState) -> Unit) {
            stateListeners.add(l)
            l(currentState)
        }

        fun removeStateListener(l: (BgAudioState) -> Unit) {
            stateListeners.remove(l)
        }

        fun setQueue(tracks: List<MusicQueueTrack>, startIndex: Int = 0) {
            queueTracks = tracks
            currentQueueIndex = startIndex.coerceIn(0, (tracks.size - 1).coerceAtLeast(0))
            currentState = currentState.copy(queueSize = queueTracks.size)
            stateListeners.forEach { try { it(currentState) } catch (_: Exception) {} }
        }

        fun removeFromQueue(videoId: String) {
            if (videoId.isBlank() || videoId == currentState.videoId) return
            val filtered = queueTracks.filter { it.videoId != videoId }
            val newIdx = filtered.indexOfFirst { it.videoId == currentState.videoId }.takeIf { it >= 0 } ?: 0
            setQueue(filtered, newIdx)
        }

        fun moveNextInQueue(videoId: String): Boolean {
            if (videoId.isBlank() || videoId == currentState.videoId) return false
            val target = queueTracks.firstOrNull { it.videoId == videoId } ?: return false
            val mutable = queueTracks.filter { it.videoId != videoId }.toMutableList()
            val curIdx = mutable.indexOfFirst { it.videoId == currentState.videoId }.coerceAtLeast(0)
            val insertAt = (curIdx + 1).coerceAtMost(mutable.size)
            mutable.add(insertAt, target)
            setQueue(mutable, curIdx)
            return true
        }

        fun toggleShuffle(): Boolean {
            shuffleEnabled = !shuffleEnabled
            currentState = currentState.copy(shuffle = shuffleEnabled)
            stateListeners.forEach { try { it(currentState) } catch (_: Exception) {} }
            return shuffleEnabled
        }

        fun toggleContinuousPlay(): Boolean {
            continuousPlayEnabled = !continuousPlayEnabled
            currentState = currentState.copy(continuousPlay = continuousPlayEnabled)
            stateListeners.forEach { try { it(currentState) } catch (_: Exception) {} }
            return continuousPlayEnabled
        }

        fun cycleRepeat(): Int {
            repeatMode = (repeatMode + 1) % 3
            currentState = currentState.copy(repeatMode = repeatMode)
            stateListeners.forEach { try { it(currentState) } catch (_: Exception) {} }
            return repeatMode
        }

        fun startAudio(
            context: Context,
            videoId: String,
            title: String,
            artist: String,
            thumbUrl: String,
            positionSec: Double,
            token: String = "",
            forceOnline: Boolean = false,
            autoPlay: Boolean = true
        ) {
            val intent = Intent(context, BackgroundAudioService::class.java).apply {
                action = ACTION_PLAY_AUDIO
                putExtra(EXTRA_VIDEO_ID, videoId)
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_ARTIST, artist)
                putExtra(EXTRA_THUMB_URL, thumbUrl)
                putExtra(EXTRA_POSITION_SEC, positionSec)
                putExtra(EXTRA_TOKEN, token)
                putExtra(EXTRA_FORCE_ONLINE, forceOnline)
                putExtra(EXTRA_AUTO_PLAY, autoPlay)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                ContextCompat.startForegroundService(context, intent)
            } else {
                context.startService(intent)
            }
        }

        fun toggle(context: Context) {
            context.startService(Intent(context, BackgroundAudioService::class.java).apply { action = ACTION_TOGGLE })
        }

        fun stop(context: Context) {
            context.startService(Intent(context, BackgroundAudioService::class.java).apply { action = ACTION_STOP })
        }

        fun seekTo(context: Context, posMs: Long) {
            context.startService(Intent(context, BackgroundAudioService::class.java).apply {
                action = ACTION_SEEK
                putExtra(EXTRA_SEEK_MS, posMs)
            })
        }

        fun next(context: Context) {
            context.startService(Intent(context, BackgroundAudioService::class.java).apply { action = ACTION_NEXT })
        }

        fun prev(context: Context) {
            context.startService(Intent(context, BackgroundAudioService::class.java).apply { action = ACTION_PREV })
        }

        fun reloadQuality(context: Context) {
            context.startService(Intent(context, BackgroundAudioService::class.java).apply { action = ACTION_RELOAD_QUALITY })
        }
    }
}
