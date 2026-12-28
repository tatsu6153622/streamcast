package com.streamcast.app.player

import android.os.Handler
import android.os.Looper
import androidx.media3.common.Player
import androidx.media3.exoplayer.ExoPlayer

/**
 * 動画再生中に WatchActivity からホーム画面 (MainActivity) へ戻った際、
 * 再生中の ExoPlayer インスタンスをそのまま保持して下部ミニプレイヤーバーで継続再生し、
 * 再度 WatchActivity を開いた時に途切れずシームレス復帰させるためのホルダー。
 */
object MiniPlayerHolder {

    data class State(
        val active: Boolean = false,
        val videoId: String = "",
        val title: String = "",
        val uploader: String = "",
        val thumbUrl: String = "",
        val durationSec: Double = 0.0,
        val isOffline: Boolean = false,
        val partyRoomId: String = "",
        val isPlaying: Boolean = false,
        val positionMs: Long = 0L,
        val durationMs: Long = 0L
    )

    private val mainHandler = Handler(Looper.getMainLooper())
    private val listeners = linkedSetOf<(State) -> Unit>()

    private var parkedPlayer: ExoPlayer? = null
    private var videoId: String = ""
    private var title: String = ""
    private var uploader: String = ""
    private var thumbUrl: String = ""
    private var durationSec: Double = 0.0
    private var isOffline: Boolean = false
    private var partyRoomId: String = ""

    private val playerListener = object : Player.Listener {
        override fun onIsPlayingChanged(isPlaying: Boolean) {
            emitState()
        }

        override fun onPlaybackStateChanged(playbackState: Int) {
            emitState()
        }
    }

    fun isActive(): Boolean = parkedPlayer != null && videoId.isNotBlank()

    fun getPlayer(): ExoPlayer? = parkedPlayer

    fun currentState(): State {
        val exo = parkedPlayer
        return State(
            active = exo != null && videoId.isNotBlank(),
            videoId = videoId,
            title = title,
            uploader = uploader,
            thumbUrl = thumbUrl,
            durationSec = durationSec,
            isOffline = isOffline,
            partyRoomId = partyRoomId,
            isPlaying = exo?.isPlaying == true,
            positionMs = exo?.currentPosition?.coerceAtLeast(0L) ?: 0L,
            durationMs = exo?.duration?.coerceAtLeast(0L) ?: (durationSec * 1000.0).toLong().coerceAtLeast(0L)
        )
    }

    fun addListener(l: (State) -> Unit) {
        listeners.add(l)
        l(currentState())
    }

    fun removeListener(l: (State) -> Unit) {
        listeners.remove(l)
    }

    fun park(
        exo: ExoPlayer,
        videoId: String,
        title: String,
        uploader: String,
        thumbUrl: String,
        durationSec: Double,
        isOffline: Boolean,
        partyRoomId: String = ""
    ) {
        if (parkedPlayer !== exo) {
            try { parkedPlayer?.removeListener(playerListener) } catch (_: Exception) {}
            try { parkedPlayer?.release() } catch (_: Exception) {}
        }
        this.parkedPlayer = exo
        this.videoId = videoId
        this.title = title
        this.uploader = uploader
        this.thumbUrl = thumbUrl
        this.durationSec = durationSec
        this.isOffline = isOffline
        this.partyRoomId = partyRoomId
        exo.addListener(playerListener)
        emitState()
    }

    fun takeIfMatches(targetVideoId: String): ExoPlayer? {
        val exo = parkedPlayer ?: return null
        if (targetVideoId.isBlank() || this.videoId != targetVideoId) return null
        try { exo.removeListener(playerListener) } catch (_: Exception) {}
        parkedPlayer = null
        videoId = ""
        title = ""
        uploader = ""
        thumbUrl = ""
        durationSec = 0.0
        isOffline = false
        partyRoomId = ""
        emitState()
        return exo
    }

    fun togglePlayPause() {
        val exo = parkedPlayer ?: return
        if (exo.isPlaying) exo.pause() else exo.play()
        emitState()
    }

    fun stopAndRelease() {
        val exo = parkedPlayer
        parkedPlayer = null
        videoId = ""
        title = ""
        uploader = ""
        thumbUrl = ""
        durationSec = 0.0
        isOffline = false
        partyRoomId = ""
        if (exo != null) {
            try { exo.removeListener(playerListener) } catch (_: Exception) {}
            try { exo.stop() } catch (_: Exception) {}
            try { exo.release() } catch (_: Exception) {}
        }
        emitState()
    }

    private fun emitState() {
        val st = currentState()
        mainHandler.post {
            listeners.toList().forEach { it(st) }
        }
    }
}
