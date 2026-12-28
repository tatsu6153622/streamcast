package com.streamcast.app.audio

import android.app.Notification
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.net.Uri
import android.os.Build
import androidx.annotation.OptIn
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import com.streamcast.app.R
import com.streamcast.app.StreamCastApp
import com.streamcast.app.ui.WatchActivity
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaSessionService
import androidx.media3.session.MediaStyleNotificationHelper
import okhttp3.Request
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.offline.OfflineRepository
import com.streamcast.app.prefs.AppPrefs
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/**
 * 音声ファイル (audio.m4a) 専用バックグラウンド再生サービス。
 * 動画をバックグラウンドでデコードせず、audio.m4a (オフライン保存済み優先 / オンライン時はStreamGuard認証済みaudio.m4a)
 * のみを Media3 MediaSessionService として省電力・低通信量で再生します。
 */
class BackgroundAudioService : MediaSessionService() {

    private var player: ExoPlayer? = null
    private var mediaSession: MediaSession? = null
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)
    private lateinit var prefs: AppPrefs
    private lateinit var api: StreamCastApi
    private lateinit var offlineRepo: OfflineRepository

    @OptIn(UnstableApi::class)
    override fun onCreate() {
        super.onCreate()
        prefs = AppPrefs(this)
        api = StreamCastApi(prefs)
        offlineRepo = OfflineRepository(this)

        val audioAttrs = AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MUSIC)
            .build()

        player = ExoPlayer.Builder(this)
            .setAudioAttributes(audioAttrs, true)
            .setHandleAudioBecomingNoisy(true)
            .setSeekBackIncrementMs(10_000L)
            .setSeekForwardIncrementMs(10_000L)
            .build().apply {
                addListener(object : Player.Listener {
                    override fun onIsPlayingChanged(isPlaying: Boolean) {
                        currentState = currentState.copy(
                            isPlaying = isPlaying,
                            positionSec = (currentPosition / 1000.0)
                        )
                        stateListeners.forEach { it(currentState) }
                    }
                })
            }

        mediaSession = MediaSession.Builder(this, player!!)
            .setId("sc_bg_audio")
            .build()
    }

    override fun onGetSession(controllerInfo: MediaSession.ControllerInfo): MediaSession? = mediaSession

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
                val token = intent.getStringExtra(EXTRA_TOKEN) ?: ""
                try {
                    startForeground(NOTIF_ID, buildAudioNotif(videoId, title, artist, null))
                } catch (_: Exception) {}
                playAudioOnly(videoId, title, artist, thumbUrl, startSec, token)
            }
            ACTION_TOGGLE -> {
                player?.let { p ->
                    if (p.isPlaying) p.pause() else p.play()
                }
            }
            ACTION_STOP -> {
                player?.stop()
                currentState = BgAudioState()
                stateListeners.forEach { it(currentState) }
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            }
        }
        return START_STICKY
    }

    @OptIn(UnstableApi::class)
    private fun playAudioOnly(
        videoId: String,
        title: String,
        artist: String,
        thumbUrl: String,
        startSec: Double,
        token: String
    ) {
        scope.launch {
            val localAudio: File? = offlineRepo.getAudioFileIfReady(videoId)
            val exo = player ?: return@launch

            if (localAudio != null && localAudio.exists()) {
                // オフライン保存済み audio.m4a を完全ローカル再生 (通信量ゼロ)
                val localThumb = offlineRepo.getThumbFile(videoId)
                val artBytes = withContext(Dispatchers.IO) {
                    if (localThumb.exists()) try { localThumb.readBytes() } catch (_: Exception) { null } else null
                }
                val artBmp = artBytes?.let { try { BitmapFactory.decodeByteArray(it, 0, it.size) } catch (_: Exception) { null } }
                val meta = MediaMetadata.Builder()
                    .setTitle(title)
                    .setArtist("$artist (オフライン音声)")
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
                try { NotificationManagerCompat.from(this@BackgroundAudioService).notify(NOTIF_ID, buildAudioNotif(videoId, title, "$artist (オフライン音声)", artBmp)) } catch (_: Exception) {}
                updateState(videoId, title, artist, true, startSec)
                return@launch
            }

            // オンライン: StreamGuard native_app セッションを取得し audio.m4a URL のみを再生
            val bundle = withContext(Dispatchers.IO) { api.getPlaybackBundle(videoId, token) } ?: return@launch
            val playback = bundle.optJSONObject("playback") ?: return@launch
            val audioUrl = playback.optString("audioOnlyUrl", "")
            if (audioUrl.isBlank()) return@launch
            val headersObj = playback.optJSONObject("headers")
            val headerMap = mutableMapOf<String, String>()
            headerMap["X-SC-Client"] = "native_app"
            headerMap["User-Agent"] = StreamCastApi.ANDROID_UA
            headersObj?.keys()?.forEach { k -> headerMap[k] = headersObj.optString(k) }

            val artBytes = withContext(Dispatchers.IO) { fetchArtworkBytes(thumbUrl, token) }
            val artBmp = artBytes?.let { try { BitmapFactory.decodeByteArray(it, 0, it.size) } catch (_: Exception) { null } }

            val okFactory = OkHttpDataSource.Factory(api.httpClient)
                .setUserAgent(StreamCastApi.ANDROID_UA)
                .setDefaultRequestProperties(headerMap)
            val dsFactory = DefaultDataSource.Factory(this@BackgroundAudioService, okFactory)
            val sourceFactory = DefaultMediaSourceFactory(dsFactory)

            val meta = MediaMetadata.Builder()
                .setTitle(title)
                .setArtist(artist)
                .apply {
                    if (artBytes != null) setArtworkData(artBytes, MediaMetadata.PICTURE_TYPE_FRONT_COVER)
                    else if (thumbUrl.isNotBlank()) setArtworkUri(Uri.parse(thumbUrl))
                }.build()
            val mediaItem = MediaItem.Builder()
                .setUri(Uri.parse(audioUrl))
                .setMediaMetadata(meta)
                .build()

            exo.setMediaSource(sourceFactory.createMediaSource(mediaItem))
            exo.prepare()
            if (startSec > 0.5) exo.seekTo((startSec * 1000).toLong())
            exo.play()
            try { NotificationManagerCompat.from(this@BackgroundAudioService).notify(NOTIF_ID, buildAudioNotif(videoId, title, artist, artBmp)) } catch (_: Exception) {}
            updateState(videoId, title, artist, true, startSec)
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

    private fun updateState(vid: String, title: String, artist: String, playing: Boolean, pos: Double) {
        currentState = BgAudioState(
            active = true,
            videoId = vid,
            title = title,
            artist = artist,
            isPlaying = playing,
            positionSec = pos
        )
        stateListeners.forEach { it(currentState) }
    }

    @OptIn(UnstableApi::class)
    private fun buildAudioNotif(videoId: String, title: String, artist: String, artBmp: Bitmap?): Notification {
        val openIntent = Intent(this, WatchActivity::class.java).apply {
            putExtra(WatchActivity.EXTRA_VIDEO_ID, videoId)
            putExtra(WatchActivity.EXTRA_TITLE, title)
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val piFlags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val contentPi = PendingIntent.getActivity(this, 4102, openIntent, piFlags)
        val builder = NotificationCompat.Builder(this, StreamCastApp.CHANNEL_AUDIO)
            .setSmallIcon(R.drawable.ic_headphones)
            .setContentTitle(title.ifBlank { "StreamCast 音声再生" })
            .setContentText(artist.ifBlank { "audio.m4a バックグラウンド再生" })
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
        val isPlaying: Boolean = false,
        val positionSec: Double = 0.0
    )

    companion object {
        private const val NOTIF_ID = 4102
        const val ACTION_PLAY_AUDIO = "com.streamcast.app.ACTION_PLAY_AUDIO"
        const val ACTION_TOGGLE = "com.streamcast.app.ACTION_TOGGLE"
        const val ACTION_STOP = "com.streamcast.app.ACTION_STOP"
        const val EXTRA_VIDEO_ID = "video_id"
        const val EXTRA_TITLE = "title"
        const val EXTRA_ARTIST = "artist"
        const val EXTRA_THUMB_URL = "thumb_url"
        const val EXTRA_POSITION_SEC = "position_sec"
        const val EXTRA_TOKEN = "token"

        @Volatile
        var currentState: BgAudioState = BgAudioState()
            private set

        private val stateListeners = mutableSetOf<(BgAudioState) -> Unit>()

        fun addStateListener(l: (BgAudioState) -> Unit) {
            stateListeners.add(l)
            l(currentState)
        }

        fun removeStateListener(l: (BgAudioState) -> Unit) {
            stateListeners.remove(l)
        }

        fun startAudio(
            context: Context,
            videoId: String,
            title: String,
            artist: String,
            thumbUrl: String,
            positionSec: Double,
            token: String = ""
        ) {
            val intent = Intent(context, BackgroundAudioService::class.java).apply {
                action = ACTION_PLAY_AUDIO
                putExtra(EXTRA_VIDEO_ID, videoId)
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_ARTIST, artist)
                putExtra(EXTRA_THUMB_URL, thumbUrl)
                putExtra(EXTRA_POSITION_SEC, positionSec)
                putExtra(EXTRA_TOKEN, token)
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
    }
}
