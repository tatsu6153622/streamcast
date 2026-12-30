package com.streamcast.app.tv

import android.content.Intent
import android.media.audiofx.LoudnessEnhancer
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.InputType
import android.view.KeyEvent
import android.view.View
import android.view.animation.DecelerateInterpolator
import android.widget.EditText
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import androidx.annotation.OptIn
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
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
import androidx.media3.exoplayer.upstream.LoadErrorHandlingPolicy
import androidx.media3.session.MediaSession
import androidx.media3.ui.AspectRatioFrameLayout
import com.streamcast.app.databinding.ActivityTvPlayerBinding
import com.streamcast.app.model.FormatUtils
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.network.WatchPartyClient
import com.streamcast.app.network.WatchPartyMemberInfo
import com.streamcast.app.network.WatchPartySyncState
import com.streamcast.app.player.CustomSubtitleEngine
import com.streamcast.app.player.SeekSpriteLoader
import com.streamcast.app.player.SubtitleTrackItem
import com.streamcast.app.prefs.AppPrefs
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

/**
 * Android TV 専用 100% オリジナル シネマプレイヤー (Web版全機能搭載)
 *
 * - デフォルトExoPlayer UIを廃止し、TVリモコンで迷わず操作できるオリジナルHUDドックを搭載
 * - フレーム同期カスタム字幕（フォント/サイズ/色/縁取り/背景/高さ/ズレ調整・自動翻訳・アカウント同期）
 * - 画質 / 速度 / 音声トラック / 声くっきり(LoudnessEnhancer) / チャプター / OP・ED自動スキップ /
 *   高評価 / マイリスト / コメント閲覧・投稿 / チャンネル遷移 / ウォッチパーティー /
 *   パスワード保護動画解除 / ショート上下連続再生 / スリープタイマー / リピート / ズーム / 統計情報 / 次話5秒カウントダウン
 */
class TvPlayerActivity : AppCompatActivity() {

    private data class ChapterEntry(val title: String, val startSec: Double, val endSec: Double, val kind: String)

    private lateinit var binding: ActivityTvPlayerBinding
    private lateinit var prefs: AppPrefs
    private lateinit var api: StreamCastApi
    private lateinit var remoteClient: TvRemoteSocketClient
    private lateinit var watchPartyClient: WatchPartyClient
    private lateinit var subEngine: CustomSubtitleEngine
    private lateinit var seekSpriteLoader: SeekSpriteLoader
    private var player: ExoPlayer? = null
    private var mediaSession: MediaSession? = null

    private var activePartyRoomId: String = ""
    private var activePartyUrl: String = ""
    private var showPartyQrOnLoaded: Boolean = false
    private var applyingPartySync: Boolean = false
    private var pendingPartySync: WatchPartySyncState? = null
    private var streamErrorRecoveryCount: Int = 0
    private var lastReceivedPartySync: WatchPartySyncState? = null
    private var partyMembers: List<WatchPartyMemberInfo> = emptyList()
    private var lastAppliedPartyForceSeq: Long = -1L
    private var lastRemotePartySeekElapsedMs: Long = 0L
    private var partyNudgeRestoreRunnable: Runnable? = null
    private var partyApplyClearRunnable: Runnable? = null
    private var currentStreamSid: String = ""
    private var playerMediaReadyOnce: Boolean = false

    private fun isPartyGuestLocked(): Boolean {
        return (watchPartyClient.isJoined() || activePartyRoomId.isNotBlank()) && !watchPartyClient.isHost
    }
    private var loudnessEnhancer: LoudnessEnhancer? = null
    private val handler = Handler(Looper.getMainLooper())

    private var videoId: String = ""
    private var videoTitle: String = ""
    private var videoUploader: String = ""
    private var videoUploaderId: String = ""
    private var nextVideoId: String = ""
    private var nextVideoTitle: String = ""
    private var relatedVideos: List<Pair<String, String>> = emptyList()
    private var chapters: List<ChapterEntry> = emptyList()
    private var specialChapters: List<ChapterEntry> = emptyList()
    private var activeSkipEndSec: Double = 0.0
    private var streamHeaders: Map<String, String> = emptyMap()

    // Shorts continuous mode
    private var shortsIds: List<String> = emptyList()
    private var shortsIdx: Int = 0
    private var isShortsMode: Boolean = false

    // Player Pro state
    private var currentSpeed: Float = 1.0f
    private var manualQualityCap: Int = 0 // 0=自動
    private var dialogueBoostLevel: Int = 0 // 0=OFF, 1=弱, 2=強
    private var repeatLoop: Boolean = false
    private var zoomFill: Boolean = false
    private var statsVisible: Boolean = false
    private var sleepEndAtMs: Long = 0L
    private var sleepEndOfVideo: Boolean = false
    private var sleepLabel: String = "OFF"

    // Original HUD Dock & Interactive Seekbar D-pad state
    private lateinit var dockButtons: List<TextView>
    private var hudVisible: Boolean = false
    private var hudRow: Int = HUD_ROW_SEEK
    private var dockIdx: Int = 0
    private var isScrubbing: Boolean = false
    private var scrubOriginMs: Long = 0L
    private var scrubTargetMs: Long = 0L
    private var scrubStreak: Int = 0
    private var lastScrubDir: Int = 0
    private var lastScrubTimeMs: Long = 0L
    private var nextOverlayVisible: Boolean = false
    private var nextFocusIdx: Int = 1 // 0=キャンセル, 1=今すぐ再生

    private var tickJob: Job? = null
    private var previewJob: Job? = null
    private var spriteLoadJob: Job? = null
    private var nextCountdownJob: Job? = null
    private val hideHudRunnable = Runnable {
        if (!isScrubbing) setHudVisible(false)
    }
    private val hideToastRunnable = Runnable { binding.tvHudToast.visibility = View.GONE }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityTvPlayerBinding.inflate(layoutInflater)
        setContentView(binding.root)

        prefs = AppPrefs(this)
        api = StreamCastApi(prefs)
        subEngine = CustomSubtitleEngine(this, api)
        seekSpriteLoader = SeekSpriteLoader(api)
        currentSpeed = prefs.defaultPlaybackSpeed
        manualQualityCap = prefs.wifiMaxQualityHeight
        lifecycleScope.launch { subEngine.syncFromServer() }

        videoId = intent.getStringExtra("video_id") ?: ""
        // start_sec: -2.0 = 自動レジューム, -1.0 = 強制最初から, >=0 = 指定秒数
        val startSec = intent.getDoubleExtra("start_sec", -2.0)
        activePartyRoomId = intent.getStringExtra("party_room_id") ?: ""
        activePartyUrl = intent.getStringExtra("party_url") ?: ""
        showPartyQrOnLoaded = intent.getBooleanExtra("show_party_qr", false)
        val sList = intent.getStringArrayListExtra("shorts_ids")
        if (!sList.isNullOrEmpty()) {
            shortsIds = sList
            shortsIdx = intent.getIntExtra("shorts_index", 0).coerceIn(0, sList.lastIndex)
            isShortsMode = true
            binding.tvShortsHint.visibility = View.VISIBLE
            if (videoId.isBlank()) videoId = shortsIds[shortsIdx]
        }

        dockButtons = listOf(
            binding.dockPlay,
            binding.dockParty,
            binding.dockSubtitle,
            binding.dockChapters,
            binding.dockQuality,
            binding.dockSpeed,
            binding.dockAudio,
            binding.dockNext,
            binding.dockWatchlist,
            binding.dockLike,
            binding.dockComments,
            binding.dockChannel,
            binding.dockBack10,
            binding.dockFwd10,
            binding.dockMore
        )
        dockButtons.forEachIndexed { idx, tv ->
            tv.setOnClickListener {
                dockIdx = idx
                updateDockHighlight()
                executeDockAction(idx)
            }
        }
        binding.btnTvSkipOp.setOnClickListener { skipActiveSpecialChapter() }
        binding.btnTvNextCancel.setOnClickListener { cancelNextCountdown() }
        binding.btnTvNextNow.setOnClickListener { playNextNow() }

        // タッチ / マウスによるシークバー直接操作にも対応（サムネイルプレビュー付き）
        binding.sbTvSeek.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(seekBar: SeekBar?, progress: Int, fromUser: Boolean) {
                if (!fromUser) return
                val durMs = player?.duration?.coerceAtLeast(0L) ?: 0L
                if (durMs <= 0L) return
                hudRow = HUD_ROW_SEEK
                if (!isScrubbing) {
                    isScrubbing = true
                    scrubOriginMs = player?.currentPosition?.coerceAtLeast(0L) ?: 0L
                }
                scrubTargetMs = ((durMs * progress) / 1000L).coerceIn(0L, durMs)
                renderScrubPreview(scrubTargetMs, durMs)
            }

            override fun onStartTrackingTouch(seekBar: SeekBar?) {
                handler.removeCallbacks(hideHudRunnable)
                hudRow = HUD_ROW_SEEK
                isScrubbing = true
                scrubOriginMs = player?.currentPosition?.coerceAtLeast(0L) ?: 0L
                updateHudFocusUi()
            }

            override fun onStopTrackingTouch(seekBar: SeekBar?) {
                commitScrubSeek()
            }
        })

        remoteClient = TvRemoteSocketClient(
            prefs = prefs,
            onPinUpdated = { _, _ -> },
            onCommandReceived = { action, value, payload ->
                handleRemoteCommand(action, value, payload)
            }
        )

        watchPartyClient = WatchPartyClient(
            prefs = prefs,
            deviceLabel = "Android TV",
            onJoined = { rid, isHost, initialSync ->
                activePartyRoomId = rid
                updatePartyBadge(watchPartyClient.memberCount.coerceAtLeast(1), isHost)
                showHud(if (isHost) "同時視聴開始 (ホスト) · $rid" else "同時視聴に参加 · $rid")
                if (!isHost) applyIncomingPartySync(initialSync)
            },
            onSyncReceived = { sync ->
                applyIncomingPartySync(sync)
            },
            onMembersUpdated = { summary ->
                partyMembers = summary.members
                updatePartyBadge(summary.count, watchPartyClient.isHost)
                showHud("同時視聴 · ${summary.count}人参加中")
            },
            onRoleChanged = { isHost ->
                updatePartyBadge(watchPartyClient.memberCount.coerceAtLeast(1), isHost)
                showHud(if (isHost) "同時視聴ホストを引き継ぎました" else "同時視聴ゲストに切替わりました")
            },
            onChatReceived = { name, msg ->
                showHud("$name: $msg")
            }
        )

        if (videoId.isBlank()) {
            finish()
            return
        }
        loadAndPlay(videoId, startSec)
    }

    override fun onStart() {
        super.onStart()
        remoteClient.connect()
    }

    override fun onStop() {
        super.onStop()
        saveProgressNow()
        tickJob?.cancel()
        remoteClient.disconnect()
        player?.pause()
    }

    override fun onDestroy() {
        saveProgressNow()
        watchPartyClient.leave()
        tickJob?.cancel()
        previewJob?.cancel()
        spriteLoadJob?.cancel()
        nextCountdownJob?.cancel()
        handler.removeCallbacksAndMessages(null)
        seekSpriteLoader.release()
        loudnessEnhancer?.release()
        loudnessEnhancer = null
        try { mediaSession?.release() } catch (_: Exception) {}
        mediaSession = null
        player?.release()
        player = null
        super.onDestroy()
    }

    private fun saveProgressNow(forceCompleted: Boolean = false) {
        val p = player ?: return
        val vid = videoId
        if (vid.isBlank()) return
        val durSec = (p.duration.coerceAtLeast(0L)) / 1000.0
        val curSec = if (forceCompleted && durSec > 0) durSec else (p.currentPosition.coerceAtLeast(0L)) / 1000.0
        if (curSec >= 2.0) {
            prefs.saveLocalProgress(vid, curSec, durSec)
            lifecycleScope.launch { api.sendHeartbeat(vid, curSec, durSec) }
        }
    }

    private fun setHudVisible(show: Boolean, focusRow: Int = HUD_ROW_SEEK) {
        val changed = (hudVisible != show)
        hudVisible = show
        if (show) {
            hudRow = focusRow
        } else {
            cancelScrubbing(restoreSeekBar = true)
        }
        handler.removeCallbacks(hideHudRunnable)
        if (show) {
            binding.tvCustomHud.animate().cancel()
            if (changed) {
                binding.tvCustomHud.alpha = 0f
                binding.tvCustomHud.visibility = View.VISIBLE
                binding.tvCustomHud.animate().alpha(1f).setDuration(150L).start()
            } else {
                binding.tvCustomHud.alpha = 1f
                binding.tvCustomHud.visibility = View.VISIBLE
            }
            updateHudFocusUi()
            if (!isScrubbing) handler.postDelayed(hideHudRunnable, 6000L)
        } else {
            binding.tvCustomHud.animate().cancel()
            if (changed && binding.tvCustomHud.visibility == View.VISIBLE) {
                binding.tvCustomHud.animate()
                    .alpha(0f)
                    .setDuration(130L)
                    .withEndAction { if (!hudVisible) binding.tvCustomHud.visibility = View.GONE }
                    .start()
            } else {
                binding.tvCustomHud.visibility = View.GONE
            }
        }
    }

    private fun updateHudFocusUi() {
        val seekFocused = (hudRow == HUD_ROW_SEEK)
        binding.tvSeekFocusWrap.isSelected = seekFocused
        binding.sbTvSeek.isSelected = seekFocused
        binding.tvHudGuide.text = when {
            isScrubbing -> "◀▶ シーク移動 · 決定でジャンプ · 戻るでキャンセル"
            seekFocused -> "◀▶ シーク（画像プレビュー） · 決定で再生/停止 · ▼ 操作メニュー"
            else -> "◀▶ ボタン選択 · 決定で実行 · ▲ シークバーへ"
        }
        updateDockHighlight()
    }

    private fun updateDockHighlight() {
        dockIdx = dockIdx.coerceIn(0, dockButtons.lastIndex)
        val dockFocused = (hudRow == HUD_ROW_DOCK)
        dockButtons.forEachIndexed { idx, tv ->
            val sel = (dockFocused && idx == dockIdx)
            tv.isSelected = sel
            tv.setTextColor(if (sel) 0xFF050A14.toInt() else 0xFFFFFFFF.toInt())
        }
        if (dockFocused) {
            val activeBtn = dockButtons[dockIdx]
            binding.hsvTvDock.post {
                val targetX = (activeBtn.left - (binding.hsvTvDock.width - activeBtn.width) / 2).coerceAtLeast(0)
                binding.hsvTvDock.smoothScrollTo(targetX.coerceAtLeast(0), 0)
            }
        }
        binding.dockPlay.text = if (player?.isPlaying == true) "一時停止" else "再生"
        binding.dockQuality.text = "画質: ${if (manualQualityCap > 0) "${manualQualityCap}p" else "自動"}"
        binding.dockSpeed.text = "速度: ${currentSpeed}x"
        val badges = mutableListOf(
            if (manualQualityCap > 0) "${manualQualityCap}p" else "自動",
            "${currentSpeed}x"
        )
        if (dialogueBoostLevel > 0) badges.add("声くっきり:${arrayOf("OFF", "弱", "強")[dialogueBoostLevel]}")
        if (sleepLabel != "OFF") badges.add("スリープ:$sleepLabel")
        if (repeatLoop) badges.add("リピート")
        if (watchPartyClient.isJoined() || activePartyRoomId.isNotBlank()) {
            val cnt = watchPartyClient.memberCount.coerceAtLeast(1)
            badges.add("同時視聴:${cnt}人")
        }
        if (isShortsMode) badges.add("ショート ${shortsIdx + 1}/${shortsIds.size}")
        binding.tvHudBadges.text = badges.joinToString(" · ")
    }

    private fun computeScrubStepMs(dir: Int, durMs: Long): Long {
        val now = System.currentTimeMillis()
        if (dir == lastScrubDir && (now - lastScrubTimeMs) < 900L) {
            scrubStreak = (scrubStreak + 1).coerceAtMost(30)
        } else {
            scrubStreak = 1
        }
        lastScrubDir = dir
        lastScrubTimeMs = now

        val baseSec = prefs.seekIncrementSec.coerceIn(5, 30)
        val durSec = durMs / 1000.0
        val stepSec = when {
            durSec in 1.0..120.0 -> when {
                scrubStreak >= 9 -> 10
                scrubStreak >= 4 -> 5
                else -> 2
            }
            durSec in 120.0..600.0 -> when {
                scrubStreak >= 9 -> 30
                scrubStreak >= 4 -> 15
                else -> baseSec
            }
            else -> when {
                scrubStreak >= 15 -> 60
                scrubStreak >= 9 -> 30
                scrubStreak >= 4 -> 20
                else -> baseSec
            }
        }
        return stepSec * 1000L
    }

    private fun stepScrub(dir: Int) {
        if (isPartyGuestLocked()) {
            showHud("同時視聴中: シークはホストのみ可能です")
            return
        }
        val p = player ?: return
        val durMs = p.duration.coerceAtLeast(0L)
        if (durMs <= 0L) {
            // 再生時間がまだ未確定な場合は直接シーク
            val stepMs = prefs.seekIncrementSec.coerceIn(5, 30) * 1000L
            p.seekTo((p.currentPosition + dir * stepMs).coerceAtLeast(0L))
            saveProgressNow()
            showHud("${if (dir > 0) "+" else "-"}${stepMs / 1000}秒")
            return
        }
        if (!hudVisible) setHudVisible(true, HUD_ROW_SEEK)
        hudRow = HUD_ROW_SEEK
        if (!isScrubbing) {
            isScrubbing = true
            scrubOriginMs = p.currentPosition.coerceAtLeast(0L)
            scrubTargetMs = scrubOriginMs
            scrubStreak = 0
        }
        val stepMs = computeScrubStepMs(dir, durMs)
        scrubTargetMs = (scrubTargetMs + dir * stepMs).coerceIn(0L, durMs)
        handler.removeCallbacks(hideHudRunnable)
        updateHudFocusUi()
        renderScrubPreview(scrubTargetMs, durMs)
    }

    private fun renderScrubPreview(targetMs: Long, durMs: Long) {
        if (durMs <= 0L) return
        val ratio = (targetMs.toDouble() / durMs.toDouble()).coerceIn(0.0, 1.0)
        val prog = (ratio * 1000.0).toInt().coerceIn(0, 1000)
        binding.sbTvSeek.progress = prog

        val targetSec = targetMs / 1000.0
        val durSec = durMs / 1000.0
        val deltaSec = ((targetMs - scrubOriginMs) / 1000L).toInt()
        binding.tvHudTime.text = "${FormatUtils.duration(targetSec)} / ${FormatUtils.duration(durSec)}"
        binding.tvSeekPreviewTime.text = FormatUtils.duration(targetSec)
        binding.tvSeekPreviewDelta.text = when {
            deltaSec > 0 -> "+${FormatUtils.duration(deltaSec.toDouble())}"
            deltaSec < 0 -> "-${FormatUtils.duration((-deltaSec).toDouble())}"
            else -> "現在位置"
        }
        val ch = chapters.lastOrNull { targetSec >= it.startSec }
        binding.tvSeekPreviewChapter.text = ch?.title ?: ""
        binding.tvSeekPreviewChapter.visibility = if (ch != null) View.VISIBLE else View.GONE

        val wasHidden = binding.tvSeekPreviewLane.visibility != View.VISIBLE
        binding.tvSeekPreviewLane.visibility = View.VISIBLE
        binding.tvSeekPreviewLane.post {
            val laneW = binding.tvSeekPreviewLane.width.takeIf { it > 0 }
                ?: (resources.displayMetrics.widthPixels - (56 * resources.displayMetrics.density).toInt())
            val cardW = binding.tvSeekPreviewCard.width.takeIf { it > 0 }
                ?: (208 * resources.displayMetrics.density).toInt()
            val maxTx = (laneW - cardW).coerceAtLeast(0).toFloat()
            val tx = (laneW * ratio.toFloat() - cardW / 2f).coerceIn(0f, maxTx)
            if (wasHidden) {
                binding.tvSeekPreviewCard.animate().cancel()
                binding.tvSeekPreviewCard.translationX = tx
            } else {
                binding.tvSeekPreviewCard.animate()
                    .translationX(tx)
                    .setDuration(90L)
                    .setInterpolator(DecelerateInterpolator())
                    .start()
            }
        }

        // スプライトシートから該当時刻のフレーム画像を切り出して即表示
        previewJob?.cancel()
        previewJob = lifecycleScope.launch {
            val bmp = seekSpriteLoader.getThumbnailAt(targetSec)
            if (bmp != null && !bmp.isRecycled && isScrubbing) {
                binding.ivSeekPreview.setImageBitmap(bmp)
            }
        }
    }

    private fun commitScrubSeek() {
        if (isPartyGuestLocked()) {
            cancelScrubbing(restoreSeekBar = true)
            showHud("同時視聴中: 操作はホストのみ可能です")
            return
        }
        val p = player
        val target = scrubTargetMs
        isScrubbing = false
        scrubStreak = 0
        binding.tvSeekPreviewLane.visibility = View.GONE
        if (p != null) {
            p.seekTo(target.coerceIn(0L, p.duration.coerceAtLeast(target)))
            saveProgressNow()
            broadcastPartySyncIfHost("seek", force = true)
            showHud("${FormatUtils.duration(target / 1000.0)} へ移動")
        }
        updateHudFocusUi()
        handler.removeCallbacks(hideHudRunnable)
        handler.postDelayed(hideHudRunnable, 3500L)
    }

    private fun cancelScrubbing(restoreSeekBar: Boolean = true) {
        if (!isScrubbing) {
            binding.tvSeekPreviewLane.visibility = View.GONE
            return
        }
        isScrubbing = false
        scrubStreak = 0
        previewJob?.cancel()
        binding.tvSeekPreviewLane.visibility = View.GONE
        if (restoreSeekBar) {
            val p = player
            if (p != null && p.duration > 0L) {
                val curMs = p.currentPosition.coerceAtLeast(0L)
                binding.sbTvSeek.progress = ((curMs * 1000L) / p.duration).toInt().coerceIn(0, 1000)
                binding.tvHudTime.text = "${FormatUtils.duration(curMs / 1000.0)} / ${FormatUtils.duration(p.duration / 1000.0)}"
            }
        }
        updateHudFocusUi()
    }

    private fun updateNextOverlayFocus() {
        binding.btnTvNextCancel.isSelected = (nextFocusIdx == 0)
        binding.btnTvNextCancel.setTextColor(if (nextFocusIdx == 0) 0xFF050A14.toInt() else 0xFFFFFFFF.toInt())
        binding.btnTvNextNow.isSelected = (nextFocusIdx == 1)
        binding.btnTvNextNow.setTextColor(if (nextFocusIdx == 1) 0xFF050A14.toInt() else 0xFFFFFFFF.toInt())
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val code = event.keyCode
        val isHandled = code == KeyEvent.KEYCODE_DPAD_UP ||
            code == KeyEvent.KEYCODE_DPAD_DOWN ||
            code == KeyEvent.KEYCODE_DPAD_LEFT ||
            code == KeyEvent.KEYCODE_DPAD_RIGHT ||
            code == KeyEvent.KEYCODE_DPAD_CENTER ||
            code == KeyEvent.KEYCODE_ENTER ||
            code == KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE ||
            code == KeyEvent.KEYCODE_MEDIA_FAST_FORWARD ||
            code == KeyEvent.KEYCODE_MEDIA_REWIND ||
            code == KeyEvent.KEYCODE_MENU ||
            code == KeyEvent.KEYCODE_INFO ||
            code == KeyEvent.KEYCODE_BACK

        if (!isHandled) return super.dispatchKeyEvent(event)
        if (event.action != KeyEvent.ACTION_DOWN) return true

        val dir = when (code) {
            KeyEvent.KEYCODE_DPAD_UP -> "up"
            KeyEvent.KEYCODE_DPAD_DOWN -> "down"
            KeyEvent.KEYCODE_DPAD_LEFT, KeyEvent.KEYCODE_MEDIA_REWIND -> "left"
            KeyEvent.KEYCODE_DPAD_RIGHT, KeyEvent.KEYCODE_MEDIA_FAST_FORWARD -> "right"
            KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> "select"
            KeyEvent.KEYCODE_MENU, KeyEvent.KEYCODE_INFO -> "menu"
            KeyEvent.KEYCODE_BACK -> "back"
            else -> ""
        }
        handleDpadAction(dir)
        return true
    }

    private fun handleDpadAction(dir: String) {
        // 1. 次話カウントダウン表示中
        if (nextOverlayVisible) {
            when (dir) {
                "left" -> { nextFocusIdx = 0; updateNextOverlayFocus() }
                "right" -> { nextFocusIdx = 1; updateNextOverlayFocus() }
                "select" -> if (nextFocusIdx == 0) cancelNextCountdown() else playNextNow()
                "back" -> cancelNextCountdown()
            }
            return
        }

        // 2. オリジナルHUD表示中 (シークバー行 / 操作ドック行 の2段フォーカス)
        if (hudVisible) {
            handler.removeCallbacks(hideHudRunnable)
            if (!isScrubbing) handler.postDelayed(hideHudRunnable, 6000L)

            if (hudRow == HUD_ROW_SEEK) {
                when (dir) {
                    "left" -> stepScrub(-1)
                    "right" -> stepScrub(+1)
                    "select" -> {
                        if (isScrubbing) {
                            commitScrubSeek()
                        } else if (isPartyGuestLocked()) {
                            showHud("同時視聴中: 操作はホストのみ可能です")
                        } else {
                            val p = player
                            if (p != null) {
                                if (p.isPlaying) { p.pause(); saveProgressNow(); showHud("一時停止") }
                                else { p.play(); showHud("再生") }
                                updateHudFocusUi()
                            }
                        }
                    }
                    "down" -> {
                        cancelScrubbing(restoreSeekBar = true)
                        hudRow = HUD_ROW_DOCK
                        updateHudFocusUi()
                    }
                    "up" -> {
                        if (isScrubbing) {
                            cancelScrubbing(restoreSeekBar = true)
                        } else if (binding.btnTvSkipOp.visibility == View.VISIBLE) {
                            skipActiveSpecialChapter()
                        } else {
                            setHudVisible(false)
                        }
                    }
                    "back", "menu" -> {
                        if (isScrubbing) {
                            cancelScrubbing(restoreSeekBar = true)
                            showHud("シークをキャンセルしました")
                            setHudVisible(false)
                        } else {
                            setHudVisible(false)
                        }
                    }
                }
                return
            }

            // hudRow == HUD_ROW_DOCK
            when (dir) {
                "left" -> { dockIdx = (dockIdx - 1).coerceAtLeast(0); updateHudFocusUi() }
                "right" -> { dockIdx = (dockIdx + 1).coerceAtMost(dockButtons.lastIndex); updateHudFocusUi() }
                "select" -> executeDockAction(dockIdx)
                "up" -> {
                    hudRow = HUD_ROW_SEEK
                    updateHudFocusUi()
                }
                "down", "back", "menu" -> setHudVisible(false)
            }
            return
        }

        // 3. 再生全画面 (HUD非表示時)
        val p = player
        when (dir) {
            "left" -> stepScrub(-1)
            "right" -> stepScrub(+1)
            "select" -> {
                if (isPartyGuestLocked()) {
                    showHud("同時視聴中: 操作はホストのみ可能です")
                    setHudVisible(true, HUD_ROW_DOCK)
                } else if (binding.btnTvSkipOp.visibility == View.VISIBLE) {
                    skipActiveSpecialChapter()
                } else if (p != null) {
                    if (p.isPlaying) {
                        p.pause()
                        saveProgressNow()
                        showHud("一時停止")
                    } else {
                        p.play()
                        showHud("再生")
                    }
                    setHudVisible(true, HUD_ROW_SEEK)
                }
            }
            "up" -> {
                if (isShortsMode && shortsIdx > 0) {
                    shortsIdx--
                    loadAndPlay(shortsIds[shortsIdx], -1.0)
                } else {
                    setHudVisible(true, HUD_ROW_SEEK)
                }
            }
            "down" -> {
                if (isShortsMode && shortsIdx < shortsIds.lastIndex) {
                    shortsIdx++
                    loadAndPlay(shortsIds[shortsIdx], -1.0)
                } else {
                    setHudVisible(true, HUD_ROW_DOCK)
                }
            }
            "menu" -> setHudVisible(true, HUD_ROW_DOCK)
            "back", "home" -> {
                saveProgressNow()
                finish()
            }
        }
    }

    private fun executeDockAction(idx: Int) {
        val p = player
        if (isPartyGuestLocked() && idx in setOf(0, 3, 5, 7, 12, 13)) {
            showHud("同時視聴中: この操作はホストのみ可能です")
            return
        }
        when (idx) {
            0 -> {
                if (p != null) {
                    if (p.isPlaying) { p.pause(); saveProgressNow(); showHud("一時停止") }
                    else { p.play(); showHud("再生") }
                    updateDockHighlight()
                }
            }
            1 -> startWatchParty()
            2 -> showSubtitleDialog()
            3 -> showChaptersDialog()
            4 -> showQualityDialog()
            5 -> showSpeedDialog()
            6 -> showAudioDialog()
            7 -> showNextOrRelatedDialog()
            8 -> lifecycleScope.launch {
                val (_, msg) = api.toggleWatchlist(videoId)
                showHud(msg)
            }
            9 -> lifecycleScope.launch {
                val (_, msg) = api.rateVideo(videoId, "like")
                showHud(msg)
            }
            10 -> showCommentsDialog()
            11 -> openUploaderChannel()
            12 -> if (p != null) { p.seekTo((p.currentPosition - 10_000L).coerceAtLeast(0L)); saveProgressNow(); broadcastPartySyncIfHost("seek", true); showHud("-10秒") }
            13 -> if (p != null) { p.seekTo((p.currentPosition + 10_000L).coerceAtMost(p.duration.coerceAtLeast(0L))); saveProgressNow(); broadcastPartySyncIfHost("seek", true); showHud("+10秒") }
            14 -> showMoreSettingsDialog()
        }
    }

    private fun openUploaderChannel() {
        if (videoUploaderId.isBlank()) {
            showHud("チャンネル情報がありません")
            return
        }
        saveProgressNow()
        setResult(
            RESULT_OK,
            Intent().apply {
                putExtra("open_channel_id", videoUploaderId)
                putExtra("open_channel_name", videoUploader)
            }
        )
        finish()
    }

    private fun showCommentsDialog() {
        lifecycleScope.launch {
            val arr = api.getComments(videoId)
            val lines = mutableListOf("＋ コメントを投稿する...")
            for (i in 0 until arr.length().coerceAtMost(30)) {
                val c = arr.optJSONObject(i) ?: continue
                val author = StreamCastApi.safeStr(c, "display_name", StreamCastApi.safeStr(c, "username", "ユーザー"))
                val text = StreamCastApi.safeStr(c, "content")
                if (text.isNotBlank()) lines.add("[$author] $text")
            }
            if (lines.size == 1) lines.add("（まだコメントはありません）")
            AlertDialog.Builder(this@TvPlayerActivity)
                .setTitle("コメント (${(lines.size - 1).coerceAtLeast(0)}件)")
                .setItems(lines.toTypedArray()) { _, which ->
                    if (which == 0) promptPostComment()
                }
                .setNegativeButton("閉じる", null)
                .show()
        }
    }

    private fun promptPostComment() {
        val input = EditText(this).apply {
            hint = "コメントを入力..."
            setSingleLine(false)
        }
        AlertDialog.Builder(this)
            .setTitle("コメントを投稿")
            .setView(input)
            .setPositiveButton("投稿") { _, _ ->
                val txt = input.text.toString().trim()
                if (txt.isNotBlank()) {
                    lifecycleScope.launch {
                        val (_, msg) = api.postComment(videoId, txt)
                        showHud(msg)
                    }
                }
            }
            .setNegativeButton("キャンセル", null)
            .show()
    }

    private fun showChaptersDialog() {
        if (chapters.isEmpty()) {
            showHud("この動画にチャプターはありません")
            return
        }
        val labels = chapters.map { "${FormatUtils.duration(it.startSec)}  ${it.title}" }.toTypedArray()
        AlertDialog.Builder(this)
            .setTitle("チャプター選択")
            .setItems(labels) { _, which ->
                player?.seekTo((chapters[which].startSec * 1000).toLong())
                saveProgressNow()
                showHud(chapters[which].title)
                setHudVisible(false)
            }
            .show()
    }

    private fun showQualityDialog() {
        val labels = arrayOf("自動 (最高画質)", "1080p まで", "720p まで", "480p まで", "360p まで")
        val caps = intArrayOf(0, 1080, 720, 480, 360)
        AlertDialog.Builder(this)
            .setTitle("画質設定")
            .setItems(labels) { _, which ->
                manualQualityCap = caps[which]
                applyQualityCap()
                showHud("画質: ${labels[which]}")
                updateDockHighlight()
            }
            .show()
    }

    private fun showSpeedDialog() {
        val labels = arrayOf("0.5x", "0.75x", "1.0x (標準)", "1.25x", "1.5x", "1.75x", "2.0x")
        val speeds = floatArrayOf(0.5f, 0.75f, 1.0f, 1.25f, 1.5f, 1.75f, 2.0f)
        AlertDialog.Builder(this)
            .setTitle("再生速度")
            .setItems(labels) { _, which ->
                currentSpeed = speeds[which]
                player?.playbackParameters = PlaybackParameters(currentSpeed)
                broadcastPartySyncIfHost("rate", force = true)
                showHud("再生速度: ${currentSpeed}x")
                updateDockHighlight()
            }
            .show()
    }

    private fun showSubtitleDialog() {
        val labels = mutableListOf("字幕 OFF")
        subEngine.tracks.forEach { labels.add(it.label) }
        if (subEngine.tracks.isNotEmpty()) {
            labels.add("自動翻訳: 日本語")
            labels.add("自動翻訳: English")
            labels.add("自動翻訳: 한국어")
            labels.add("自動翻訳: 中文")
        }
        labels.add("字幕の見た目・位置・ズレ設定...")
        AlertDialog.Builder(this)
            .setTitle("字幕・自動翻訳")
            .setItems(labels.toTypedArray()) { _, which ->
                val cnt = subEngine.tracks.size
                when {
                    which == 0 -> lifecycleScope.launch { subEngine.selectTrack(-1); showHud("字幕 OFF") }
                    which in 1..cnt -> lifecycleScope.launch { subEngine.selectTrack(which - 1, streamHeaders); showHud(subEngine.tracks[which - 1].label) }
                    which == labels.lastIndex -> subEngine.showStyleDialog(this, lifecycleScope) {
                        val pos = (player?.currentPosition ?: 0L) / 1000.0
                        subEngine.renderAt(pos, binding.tvCustomSubtitle, binding.tvPlayerRoot.height)
                    }
                    else -> {
                        val lang = listOf("ja", "en", "ko", "zh-CN").getOrNull(which - cnt - 1) ?: return@setItems
                        showHud("字幕を翻訳中...")
                        lifecycleScope.launch {
                            val (_, msg) = subEngine.translateActive(videoId, lang)
                            showHud(msg)
                        }
                    }
                }
            }
            .show()
    }

    @OptIn(UnstableApi::class)
    private fun showAudioDialog() {
        val dBoostLabel = arrayOf("OFF", "弱", "強")[dialogueBoostLevel]
        val exo = player
        val groups = exo?.currentTracks?.groups?.filter { it.type == C.TRACK_TYPE_AUDIO } ?: emptyList()
        val items = mutableListOf("声くっきり (現在: $dBoostLabel) を切替")
        groups.forEachIndexed { idx, g ->
            val fmt = g.getTrackFormat(0)
            items.add("音声トラック: ${fmt.label ?: fmt.language ?: "トラック ${idx + 1}"}")
        }
        AlertDialog.Builder(this)
            .setTitle("音声・声くっきり")
            .setItems(items.toTypedArray()) { _, which ->
                if (which == 0) {
                    cycleDialogueBoost()
                } else if (exo != null && which - 1 in groups.indices) {
                    val g = groups[which - 1]
                    exo.trackSelectionParameters = exo.trackSelectionParameters.buildUpon()
                        .setOverrideForType(androidx.media3.common.TrackSelectionOverride(g.mediaTrackGroup, 0))
                        .build()
                    showHud(items[which])
                }
            }
            .show()
    }

    @OptIn(UnstableApi::class)
    private fun cycleDialogueBoost() {
        dialogueBoostLevel = (dialogueBoostLevel + 1) % 3
        val exo = player
        if (exo != null) {
            try {
                if (loudnessEnhancer == null && exo.audioSessionId != C.AUDIO_SESSION_ID_UNSET) {
                    loudnessEnhancer = LoudnessEnhancer(exo.audioSessionId)
                }
                loudnessEnhancer?.apply {
                    setTargetGain(when (dialogueBoostLevel) { 1 -> 450; 2 -> 900; else -> 0 })
                    enabled = dialogueBoostLevel > 0
                }
            } catch (_: Exception) {}
        }
        showHud("声くっきり: ${arrayOf("OFF", "弱", "強")[dialogueBoostLevel]}")
        updateDockHighlight()
    }

    @OptIn(UnstableApi::class)
    private fun showMoreSettingsDialog() {
        val items = arrayOf(
            "OP/ED自動スキップ: ${if (prefs.autoSkipIntro) "ON" else "OFF"}",
            "スリープタイマー: $sleepLabel",
            "リピート再生: ${if (repeatLoop) "ON" else "OFF"}",
            "画面ズーム: ${if (zoomFill) "ズーム" else "標準"}",
            "統計情報 (Stats): ${if (statsVisible) "ON" else "OFF"}",
            "最初から再生する",
            "ウォッチパーティーを作成 (同時視聴)",
            "低評価にする"
        )
        AlertDialog.Builder(this)
            .setTitle("プレイヤー詳細設定")
            .setItems(items) { _, which ->
                when (which) {
                    0 -> {
                        prefs.autoSkipIntro = !prefs.autoSkipIntro
                        showHud("OP/ED自動スキップ: ${if (prefs.autoSkipIntro) "ON" else "OFF"}")
                    }
                    1 -> showSleepDialog()
                    2 -> {
                        repeatLoop = !repeatLoop
                        player?.repeatMode = if (repeatLoop) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
                        showHud("リピート: ${if (repeatLoop) "ON" else "OFF"}")
                        updateDockHighlight()
                    }
                    3 -> {
                        zoomFill = !zoomFill
                        binding.tvPlayerView.resizeMode = if (zoomFill) AspectRatioFrameLayout.RESIZE_MODE_ZOOM else AspectRatioFrameLayout.RESIZE_MODE_FIT
                        showHud(if (zoomFill) "ズーム表示" else "標準表示")
                    }
                    4 -> {
                        statsVisible = !statsVisible
                        binding.tvStatsOverlay.visibility = if (statsVisible) View.VISIBLE else View.GONE
                    }
                    5 -> {
                        player?.seekTo(0L)
                        showHud("最初から再生")
                        setHudVisible(false)
                    }
                    6 -> startWatchParty()
                    7 -> lifecycleScope.launch {
                        val (_, msg) = api.rateVideo(videoId, "dislike")
                        showHud(msg)
                    }
                }
            }
            .show()
    }

    private fun updatePartyBadge(count: Int, @Suppress("UNUSED_PARAMETER") isHost: Boolean) {
        // 再生中の常時オーバーレイは表示せず、HUD表示時のヘッダー＆ドックボタンにのみ控えめに反映
        if (!watchPartyClient.isJoined() && activePartyRoomId.isBlank()) {
            binding.dockParty.text = "同時視聴(QR)"
        } else {
            binding.dockParty.text = "同時視聴(${count.coerceAtLeast(1)}人)"
        }
        updateDockHighlight()
    }

    private fun broadcastPartySyncIfHost(reason: String, force: Boolean = false) {
        if (applyingPartySync || !watchPartyClient.isJoined() || !watchPartyClient.isHost) return
        val p = player ?: return
        watchPartyClient.sendSync(
            videoId = videoId,
            playing = p.playWhenReady,
            currentTimeSec = (p.currentPosition.coerceAtLeast(0L)) / 1000.0,
            playbackRate = currentSpeed,
            reason = reason,
            force = force
        )
    }

    private fun applyIncomingPartySync(sync: WatchPartySyncState) {
        if (watchPartyClient.isHost) return
        lastReceivedPartySync = sync
        if (sync.videoId.isNotBlank() && sync.videoId != videoId) {
            pendingPartySync = sync
            val initTarget = watchPartyClient.computeAuthoritativeTimeSec(sync)
            loadAndPlay(sync.videoId, initTarget)
            return
        }
        val p = player ?: run {
            pendingPartySync = sync
            return
        }
        if (!playerMediaReadyOnce || p.playbackState == Player.STATE_IDLE) {
            pendingPartySync = sync
            return
        }

        val isExplicitForce = sync.force && (
            sync.reason == "welcome" ||
            sync.reason == "resync" ||
            sync.reason == "video_change" ||
            sync.reason == "server_segment_jump" ||
            sync.reason == "seek" ||
            sync.reason == "seeked" ||
            sync.reason == "play" ||
            sync.reason == "pause"
        ) && (sync.seq <= 0L || sync.seq > lastAppliedPartyForceSeq || sync.reason == "welcome" || sync.reason == "resync")

        if (p.playbackState == Player.STATE_BUFFERING && !isExplicitForce) {
            return
        }

        val targetSec = watchPartyClient.computeAuthoritativeTimeSec(sync)
        val curSec = (p.currentPosition.coerceAtLeast(0L)) / 1000.0
        val driftSec = targetSec - curSec
        val absDrift = kotlin.math.abs(driftSec)
        val targetRate = sync.playbackRate.coerceIn(0.25f, 4.0f)

        applyingPartySync = true
        partyApplyClearRunnable?.let { handler.removeCallbacks(it) }
        partyNudgeRestoreRunnable?.let { handler.removeCallbacks(it) }
        try {
            val nowElapsed = android.os.SystemClock.elapsedRealtime()
            val seekCooldownOk = (nowElapsed - lastRemotePartySeekElapsedMs) >= 3000L

            if (isExplicitForce) {
                if (sync.seq > lastAppliedPartyForceSeq) lastAppliedPartyForceSeq = sync.seq
                if (absDrift >= 0.35 || !sync.playing) {
                    p.seekTo((targetSec * 1000.0).toLong().coerceAtLeast(0L))
                    lastRemotePartySeekElapsedMs = nowElapsed
                }
                currentSpeed = targetRate
                p.playbackParameters = PlaybackParameters(currentSpeed, 1.0f)
                updateDockHighlight()
            } else if (absDrift >= 1.80 && seekCooldownOk) {
                p.seekTo((targetSec * 1000.0).toLong().coerceAtLeast(0L))
                lastRemotePartySeekElapsedMs = nowElapsed
                currentSpeed = targetRate
                p.playbackParameters = PlaybackParameters(currentSpeed, 1.0f)
                updateDockHighlight()
            } else if (sync.playing && absDrift >= 0.045) {
                val gain = (driftSec * 0.36).coerceIn(-0.14, 0.16)
                val nudgedRate = (targetRate * (1.0 + gain)).toFloat().coerceIn(0.5f, 2.0f)
                p.playbackParameters = PlaybackParameters(nudgedRate, 1.0f)
                watchPartyClient.sendDriftReport((driftSec * 1000.0).toInt(), nudgedRate)
                val holdMs = ((absDrift / kotlin.math.abs(gain).coerceAtLeast(0.03)) * 1000.0).toLong().coerceIn(500L, 1800L)
                val restore = Runnable {
                    val curP = player ?: return@Runnable
                    if (!watchPartyClient.isHost) {
                        curP.playbackParameters = PlaybackParameters(currentSpeed, 1.0f)
                    }
                }
                partyNudgeRestoreRunnable = restore
                handler.postDelayed(restore, holdMs)
            } else {
                if (kotlin.math.abs(currentSpeed - targetRate) > 0.01f || kotlin.math.abs(p.playbackParameters.speed - targetRate) > 0.005f) {
                    currentSpeed = targetRate
                    p.playbackParameters = PlaybackParameters(currentSpeed, 1.0f)
                    updateDockHighlight()
                }
                watchPartyClient.sendDriftReport((driftSec * 1000.0).toInt(), targetRate)
            }

            if (sync.playing && !p.playWhenReady) {
                p.play()
            } else if (!sync.playing && p.playWhenReady) {
                p.pause()
            }
        } finally {
            val clear = Runnable { applyingPartySync = false }
            partyApplyClearRunnable = clear
            handler.postDelayed(clear, 900L)
        }
    }

    private fun startWatchParty() {
        // すでに同時視聴ルーム参加中ならそのままQRコードを再表示（権限譲渡・退出オプション付き）
        if (watchPartyClient.isJoined() && activePartyRoomId.isNotBlank()) {
            val fullUrl = activePartyUrl.ifBlank {
                "${prefs.serverUrl}/video/watch.html?id=$videoId&party=$activePartyRoomId"
            }
            val transferCandidates = if (watchPartyClient.isHost) {
                partyMembers.filter { !it.isHost && it.memberId.isNotBlank() && it.memberId != watchPartyClient.myMemberId }
            } else emptyList()
            TvQrHelper.showWatchPartyDialog(
                context = this,
                roomId = activePartyRoomId,
                fullUrl = fullUrl,
                videoTitle = videoTitle,
                primaryActionLabel = if (transferCandidates.isNotEmpty()) "ホスト権限を譲渡" else null,
                onPrimaryAction = if (transferCandidates.isNotEmpty()) {
                    {
                        val labels = transferCandidates.map { "${it.name} に譲渡" }.toTypedArray()
                        AlertDialog.Builder(this)
                            .setTitle("ホスト権限を譲渡")
                            .setItems(labels) { _, which ->
                                val target = transferCandidates[which]
                                watchPartyClient.transferHost(target.memberId)
                                showHud("${target.name} にホスト権限を譲渡しました")
                            }
                            .setNegativeButton("キャンセル", null)
                            .show()
                    }
                } else null,
                neutralActionLabel = "同時視聴を終了",
                onNeutralAction = {
                    watchPartyClient.leave()
                    activePartyRoomId = ""
                    activePartyUrl = ""
                    partyMembers = emptyList()
                    updatePartyBadge(0, false)
                    showHud("同時視聴を終了しました")
                }
            )
            return
        }

        lifecycleScope.launch {
            val res = api.createWatchParty(videoId)
            val roomId = StreamCastApi.safeStr(res, "roomId")
            val relUrl = StreamCastApi.safeStr(res, "url")
            if (roomId.isBlank()) {
                showHud("ウォッチパーティーの作成に失敗しました")
                return@launch
            }
            val fullUrl = if (relUrl.startsWith("http")) relUrl else "${prefs.serverUrl}$relUrl"
            activePartyRoomId = roomId
            activePartyUrl = fullUrl

            // TV本体が今すぐWebSocketでホスト参加！（スマホでQR読み込み時に即「2人参加中」＋同期）
            val p = player
            watchPartyClient.join(
                roomId = roomId,
                videoId = videoId,
                playing = p?.playWhenReady == true,
                currentTimeSec = (p?.currentPosition?.coerceAtLeast(0L) ?: 0L) / 1000.0,
                playbackRate = currentSpeed,
                streamSid = currentStreamSid
            )
            updatePartyBadge(1, true)

            TvQrHelper.showWatchPartyDialog(
                context = this@TvPlayerActivity,
                roomId = roomId,
                fullUrl = fullUrl,
                videoTitle = videoTitle,
                neutralActionLabel = "同時視聴を終了",
                onNeutralAction = {
                    watchPartyClient.leave()
                    activePartyRoomId = ""
                    activePartyUrl = ""
                    updatePartyBadge(0, false)
                    showHud("同時視聴を終了しました")
                }
            )
        }
    }

    private fun showSleepDialog() {
        val opts = arrayOf("OFF", "15分後", "30分後", "45分後", "60分後", "この動画の終了時")
        AlertDialog.Builder(this)
            .setTitle("スリープタイマー")
            .setItems(opts) { _, which ->
                sleepEndAtMs = 0L; sleepEndOfVideo = false
                when (which) {
                    0 -> sleepLabel = "OFF"
                    1 -> { sleepEndAtMs = System.currentTimeMillis() + 15 * 60_000L; sleepLabel = "15分" }
                    2 -> { sleepEndAtMs = System.currentTimeMillis() + 30 * 60_000L; sleepLabel = "30分" }
                    3 -> { sleepEndAtMs = System.currentTimeMillis() + 45 * 60_000L; sleepLabel = "45分" }
                    4 -> { sleepEndAtMs = System.currentTimeMillis() + 60 * 60_000L; sleepLabel = "60分" }
                    5 -> { sleepEndOfVideo = true; sleepLabel = "動画終了時" }
                }
                showHud("スリープ: $sleepLabel")
                updateDockHighlight()
            }
            .show()
    }

    private fun showNextOrRelatedDialog() {
        val list = mutableListOf<Pair<String, String>>()
        if (nextVideoId.isNotBlank()) list.add(nextVideoId to "次話: ${nextVideoTitle.ifBlank { nextVideoId }}")
        relatedVideos.forEach { if (it.first != nextVideoId) list.add(it) }
        if (list.isEmpty()) {
            showHud("次の動画はありません")
            return
        }
        AlertDialog.Builder(this)
            .setTitle("次の動画・関連動画")
            .setItems(list.map { it.second }.toTypedArray()) { _, which ->
                saveProgressNow()
                setHudVisible(false)
                loadAndPlay(list[which].first, -2.0)
            }
            .show()
    }

    private fun applyQualityCap() {
        val exo = player ?: return
        val b = exo.trackSelectionParameters.buildUpon()
            .setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
        if (manualQualityCap > 0) b.setMaxVideoSize(Int.MAX_VALUE, manualQualityCap) else b.clearVideoSizeConstraints()
        exo.trackSelectionParameters = b.build()
    }

    private fun cancelNextCountdown() {
        nextCountdownJob?.cancel()
        nextCountdownJob = null
        nextOverlayVisible = false
        binding.tvNextEpOverlay.visibility = View.GONE
    }

    private fun playNextNow() {
        if (isShortsMode && shortsIdx < shortsIds.lastIndex) {
            shortsIdx++
            cancelNextCountdown()
            loadAndPlay(shortsIds[shortsIdx], -1.0)
            return
        }
        val nid = nextVideoId
        cancelNextCountdown()
        if (nid.isNotBlank()) loadAndPlay(nid, -2.0)
    }

    private fun startNextCountdown() {
        if (isShortsMode && shortsIdx < shortsIds.lastIndex) {
            shortsIdx++
            loadAndPlay(shortsIds[shortsIdx], -1.0)
            return
        }
        if (nextVideoId.isBlank()) return
        cancelNextCountdown()
        nextOverlayVisible = true
        nextFocusIdx = 1
        binding.tvNextEpTitle.text = nextVideoTitle.ifBlank { "次の動画" }
        binding.tvNextEpOverlay.visibility = View.VISIBLE
        updateNextOverlayFocus()
        nextCountdownJob = lifecycleScope.launch {
            for (sec in 5 downTo 1) {
                binding.tvNextEpTimer.text = "${sec}秒後に再生します"
                delay(1000)
            }
            playNextNow()
        }
    }

    @OptIn(UnstableApi::class)
    private fun loadAndPlay(vid: String, startSec: Double, password: String = "") {
        cancelNextCountdown()
        lifecycleScope.launch {
            val bundle = api.getPlaybackBundle(vid, password = password)
            if (bundle == null) {
                Toast.makeText(this@TvPlayerActivity, "動画を読み込めませんでした", Toast.LENGTH_SHORT).show()
                finish()
                return@launch
            }
            if (bundle.optBoolean("requirePassword", false)) {
                val pwInput = EditText(this@TvPlayerActivity).apply {
                    hint = "動画の視聴パスワードを入力"
                    inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD
                }
                AlertDialog.Builder(this@TvPlayerActivity)
                    .setTitle("パスワード保護された動画")
                    .setView(pwInput)
                    .setCancelable(false)
                    .setPositiveButton("視聴する") { _, _ ->
                        loadAndPlay(vid, startSec, pwInput.text.toString().trim())
                    }
                    .setNegativeButton("戻る") { _, _ -> finish() }
                    .show()
                return@launch
            }

            val vObj = bundle.optJSONObject("video")
            videoId = vid
            videoTitle = vObj?.optString("title", "再生中") ?: "再生中"
            videoUploader = vObj?.optString("uploaderName", "") ?: ""
            videoUploaderId = StreamCastApi.safeStr(vObj, "uploaderId")
            val nextObj = bundle.optJSONObject("nextEpisode")
            nextVideoId = nextObj?.optString("id", "") ?: ""
            nextVideoTitle = nextObj?.optString("title", "") ?: ""

            binding.tvHudTitle.text = videoTitle
            binding.tvHudSub.text = videoUploader

            val playback = bundle.optJSONObject("playback") ?: return@launch
            val hlsUrl = playback.optString("hlsMasterUrl", "")
            val seekVttUrl = playback.optString("seekSpriteVttUrl", "")
            val streamToken = playback.optString("streamToken", "")
            val posterUrl = api.resolveImageUrl(vid, StreamCastApi.safeStr(vObj, "thumbnailUrl", StreamCastApi.safeStr(vObj, "thumbnail")))
            val headersObj = playback.optJSONObject("headers")
            val headerMap = mutableMapOf<String, String>()
            headerMap["X-SC-Client"] = "native_app"
            headerMap["User-Agent"] = StreamCastApi.ANDROID_UA
            headersObj?.keys()?.forEach { k -> headerMap[k] = headersObj.optString(k) }
            streamHeaders = headerMap

            // シークプレビュー用スプライトシート (seek.vtt + sprite.jpg) をバックグラウンド先読み
            cancelScrubbing(restoreSeekBar = false)
            spriteLoadJob?.cancel()
            spriteLoadJob = lifecycleScope.launch {
                seekSpriteLoader.loadForVideo(
                    vid = vid,
                    serverUrl = prefs.serverUrl,
                    seekSpriteVttUrl = seekVttUrl,
                    streamToken = streamToken,
                    posterUrl = posterUrl,
                    headers = headerMap
                )
            }

            // チャプター + 概要欄タイムスタンプ自動解析マージ + OP/ED区間
            val chList = mutableListOf<ChapterEntry>()
            val chArr: JSONArray? = bundle.optJSONArray("chapters")
            if (chArr != null) {
                for (i in 0 until chArr.length()) {
                    val c = chArr.optJSONObject(i) ?: continue
                    chList.add(
                        ChapterEntry(
                            title = StreamCastApi.safeStr(c, "title", StreamCastApi.safeStr(c, "kind", "チャプター")),
                            startSec = c.optDouble("start_sec", 0.0),
                            endSec = c.optDouble("end_sec", 0.0),
                            kind = StreamCastApi.safeStr(c, "kind")
                        )
                    )
                }
            }
            val descStr = StreamCastApi.safeStr(vObj, "description")
            val vidDurSec = vObj?.optDouble("duration", 0.0) ?: 0.0
            if (descStr.isNotBlank()) {
                val timeRe = Regex("(?:^|[\\s\\[\\(（【・•\\-])(\\d{1,2}):([0-5]\\d)(?::([0-5]\\d))?(?=[\\s\\]\\)）】\\-–—:|：・]|$)")
                for (line in descStr.lines()) {
                    val trimmed = line.trim()
                    if (trimmed.isBlank()) continue
                    val m = timeRe.find(trimmed) ?: continue
                    val g1 = m.groupValues[1].toIntOrNull() ?: continue
                    val g2 = m.groupValues[2].toIntOrNull() ?: continue
                    val g3 = m.groupValues[3].toIntOrNull()
                    val sec = if (g3 != null) (g1 * 3600 + g2 * 60 + g3).toDouble() else (g1 * 60 + g2).toDouble()
                    if (sec < 0.0 || (vidDurSec > 0.0 && sec >= vidDurSec - 1.0)) continue
                    if (chList.any { kotlin.math.abs(it.startSec - sec) < 2.0 }) continue
                    val tok = if (g3 != null) "${m.groupValues[1]}:${m.groupValues[2]}:${m.groupValues[3]}" else "${m.groupValues[1]}:${m.groupValues[2]}"
                    val title = trimmed
                        .replace(Regex("[\\[\\(（【]?${Regex.escape(tok)}[\\]\\)）】]?"), "")
                        .trimStart(' ', '-', '–', '—', ':', '|', '：', '・', '•', '\t')
                        .trimEnd(' ', '-', '–', '—', ':', '|', '：', '・', '•', '\t')
                        .ifBlank { "チャプター ${chList.size + 1}" }
                        .take(120)
                    chList.add(ChapterEntry(title = title, startSec = sec, endSec = 0.0, kind = "chapter"))
                }
            }
            val sortedCh = chList.sortedBy { it.startSec }
            val resolvedAll = sortedCh.mapIndexed { idx, ch ->
                val endS = if (ch.endSec > ch.startSec) ch.endSec
                else if (idx + 1 < sortedCh.size) sortedCh[idx + 1].startSec
                else vidDurSec.coerceAtLeast(ch.startSec)
                ch.copy(endSec = endS)
            }
            val isOpEd = { c: ChapterEntry ->
                val k = c.kind.trim().lowercase()
                val t = c.title.trim()
                k in listOf("op", "intro", "ed", "outro")
                    || Regex("^(?:オープニング|エンディング|イントロ|アウトロ|主題歌|opテーマ|edテーマ|次回予告)(?:[\\s・\\-:：(（\\[【].*)?$", RegexOption.IGNORE_CASE).containsMatchIn(t)
                    || Regex("(?:オープニング|エンディング)(?:テーマ|曲|映像)?\\s*(?:[\\(（\\[【]?(?:op|ed)[\\)）\\]】]?)?$", RegexOption.IGNORE_CASE).containsMatchIn(t)
                    || Regex("^(?:[\\(（\\[【]?(?:op|ed|opening|ending|intro|outro)[\\)）\\]】]?)(?:[\\s\\-–—:：・]+(?:theme|song|credits?|sequence|title|オープニング|エンディング)?)?$", RegexOption.IGNORE_CASE).containsMatchIn(t)
            }
            specialChapters = resolvedAll.filter { isOpEd(it) && it.endSec > it.startSec + 5.0 && (it.endSec - it.startSec) <= 240.0 }
            chapters = resolvedAll.filter { !isOpEd(it) }

            // フレーム同期カスタム字幕
            val subItems = mutableListOf<SubtitleTrackItem>()
            val subs = bundle.optJSONArray("subtitles")
            if (subs != null) {
                for (i in 0 until subs.length()) {
                    val s = subs.getJSONObject(i)
                    val u = s.optString("url", "")
                    if (u.isNotBlank()) {
                        val fn = StreamCastApi.safeStr(s, "filename", u.substringAfterLast('/').substringBefore('?'))
                        subItems.add(SubtitleTrackItem(s.optString("label", "字幕"), s.optString("lang", "ja"), fn, u))
                    }
                }
            }
            subEngine.setTracks(subItems)
            if (subItems.isNotEmpty() && prefs.defaultSubtitlesEnabled) {
                subEngine.selectTrack(0, headerMap)
            }

            loudnessEnhancer?.release()
            loudnessEnhancer = null
            try { mediaSession?.release() } catch (_: Exception) {}
            mediaSession = null
            player?.release()
            playerMediaReadyOnce = false

            val okFactory = OkHttpDataSource.Factory(api.streamHttpClient)
                .setUserAgent(StreamCastApi.ANDROID_UA)
                .setDefaultRequestProperties(headerMap)
            val dsFactory = DefaultDataSource.Factory(this@TvPlayerActivity, okFactory)
            val minBuf = if (prefs.lowBandwidthFastStart) 10000 else 15000
            val startBuf = if (prefs.lowBandwidthFastStart) 600 else 1200
            val loadControl = DefaultLoadControl.Builder()
                .setBufferDurationsMs(minBuf, 45000, startBuf, 2000)
                .build()
            val seekStepMs = prefs.seekIncrementSec.coerceIn(5, 30) * 1000L
            val audioAttrs = AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
                .build()
            val fastFailAuthPolicy = object : DefaultLoadErrorHandlingPolicy() {
                override fun getRetryDelayMsFor(loadErrorInfo: LoadErrorHandlingPolicy.LoadErrorInfo): Long {
                    val ex = loadErrorInfo.exception
                    if (ex is HttpDataSource.InvalidResponseCodeException && ex.responseCode in setOf(401, 403, 410)) {
                        return C.TIME_UNSET
                    }
                    return super.getRetryDelayMsFor(loadErrorInfo)
                }
            }
            val exo = ExoPlayer.Builder(this@TvPlayerActivity)
                .setMediaSourceFactory(DefaultMediaSourceFactory(dsFactory).setLoadErrorHandlingPolicy(fastFailAuthPolicy))
                .setLoadControl(loadControl)
                .setAudioAttributes(audioAttrs, true)
                .setHandleAudioBecomingNoisy(true)
                .setSeekBackIncrementMs(seekStepMs)
                .setSeekForwardIncrementMs(seekStepMs)
                .build()
            exo.repeatMode = if (repeatLoop) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
            exo.addListener(object : Player.Listener {
                override fun onIsPlayingChanged(isPlaying: Boolean) {
                    updateDockHighlight()
                }
                override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
                    updateDockHighlight()
                    broadcastPartySyncIfHost(if (playWhenReady) "play" else "pause", force = true)
                }
                override fun onPlayerError(error: PlaybackException) {
                    val isRecoverable = error.errorCode == PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS ||
                        error.errorCode == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED ||
                        error.errorCode == PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT ||
                        error.errorCode == PlaybackException.ERROR_CODE_IO_UNSPECIFIED
                    if (isRecoverable && streamErrorRecoveryCount < 2 && !isDestroyed && !isFinishing) {
                        streamErrorRecoveryCount++
                        val resumeSec = (exo.currentPosition.coerceAtLeast(0L) / 1000.0)
                        showHud("再接続しています...")
                        loadAndPlay(vid, resumeSec, password)
                        return
                    }
                    if (!isDestroyed && !isFinishing) {
                        showHud("再生エラー: ${error.errorCodeName}")
                    }
                }
                override fun onPlaybackStateChanged(state: Int) {
                    if (state == Player.STATE_READY) {
                        playerMediaReadyOnce = true
                        streamErrorRecoveryCount = 0
                        val pending = pendingPartySync
                        if (pending != null && !watchPartyClient.isHost) {
                            pendingPartySync = null
                            applyIncomingPartySync(pending)
                        }
                    } else if (state == Player.STATE_ENDED) {
                        saveProgressNow(forceCompleted = true)
                        if (sleepEndOfVideo) {
                            sleepEndOfVideo = false; sleepLabel = "OFF"
                            showHud("スリープタイマーで停止しました")
                            return
                        }
                        if (prefs.autoPlayNext && !repeatLoop && !isPartyGuestLocked()) startNextCountdown()
                    }
                }
            })
            player = exo
            binding.tvPlayerView.player = exo
            applyQualityCap()

            currentStreamSid = playback.optString("streamSid", "").ifBlank {
                Uri.parse(hlsUrl).getQueryParameter("st")?.substringBefore('.').orEmpty()
            }
            val tvMeta = MediaMetadata.Builder()
                .setTitle(videoTitle)
                .setArtist(videoUploader.ifBlank { "StreamCast TV" })
                .apply { if (posterUrl.isNotBlank()) setArtworkUri(Uri.parse(posterUrl)) }
                .build()
            exo.setMediaItem(MediaItem.Builder().setUri(Uri.parse(hlsUrl)).setMediaMetadata(tvMeta).build())
            exo.prepare()
            val tvWrapped = object : ForwardingPlayer(exo) {
                override fun getAvailableCommands(): Player.Commands {
                    val base = super.getAvailableCommands()
                    return if (isPartyGuestLocked()) {
                        base.buildUpon()
                            .remove(Player.COMMAND_PLAY_PAUSE)
                            .remove(Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM)
                            .remove(Player.COMMAND_SEEK_BACK)
                            .remove(Player.COMMAND_SEEK_FORWARD)
                            .build()
                    } else base
                }
                override fun play() { if (!isPartyGuestLocked()) super.play() }
                override fun pause() { if (!isPartyGuestLocked()) super.pause() }
                override fun setPlayWhenReady(playWhenReady: Boolean) { if (!isPartyGuestLocked()) super.setPlayWhenReady(playWhenReady) }
                override fun seekTo(positionMs: Long) {
                    if (isPartyGuestLocked()) return
                    super.seekTo(positionMs.coerceAtLeast(0L))
                    broadcastPartySyncIfHost("seek", force = true)
                }
                override fun seekTo(mediaItemIndex: Int, positionMs: Long) {
                    if (isPartyGuestLocked()) return
                    super.seekTo(mediaItemIndex, positionMs.coerceAtLeast(0L))
                    broadcastPartySyncIfHost("seek", force = true)
                }
            }
            try {
                mediaSession = MediaSession.Builder(this@TvPlayerActivity, tvWrapped)
                    .setId("sc_tv_${System.nanoTime()}")
                    .build()
            } catch (_: Exception) {}
            val durTotal = vObj?.optDouble("duration", 0.0) ?: 0.0
            val resumeSec = when {
                startSec == -1.0 -> 0.0 // 強制最初から
                startSec > 0.0 -> startSec // 明示指定秒数（字幕検索ジャンプ等）
                activePartyRoomId.isNotBlank() && !watchPartyClient.isHost -> 0.0
                else -> {
                    val srv = bundle.optDouble("resumePositionSec", 0.0)
                    if (durTotal > 0 && srv >= durTotal - 15.0) 0.0 else srv
                }
            }
            if (resumeSec > 3.0) {
                exo.seekTo((resumeSec * 1000).toLong())
                showHud("${FormatUtils.duration(resumeSec)} から続きを再生")
            } else {
                showHud(videoTitle)
            }
            exo.playbackParameters = PlaybackParameters(currentSpeed)
            if (activePartyRoomId.isBlank() || watchPartyClient.isHost) {
                exo.play()
            }

            // ウォッチパーティーID付き起動、または参加中の動画切替時に即WebSocket参加＆同期
            if (activePartyRoomId.isNotBlank()) {
                watchPartyClient.join(
                    roomId = activePartyRoomId,
                    videoId = videoId,
                    playing = exo.playWhenReady,
                    currentTimeSec = (exo.currentPosition.coerceAtLeast(0L)) / 1000.0,
                    playbackRate = currentSpeed,
                    streamSid = currentStreamSid
                )
                updatePartyBadge(watchPartyClient.memberCount.coerceAtLeast(1), watchPartyClient.isHost)
                if (showPartyQrOnLoaded) {
                    showPartyQrOnLoaded = false
                    val url = activePartyUrl.ifBlank { "${prefs.serverUrl}/video/watch.html?id=$videoId&party=$activePartyRoomId" }
                    TvQrHelper.showWatchPartyDialog(
                        context = this@TvPlayerActivity,
                        roomId = activePartyRoomId,
                        fullUrl = url,
                        videoTitle = videoTitle,
                        neutralActionLabel = "同時視聴を終了",
                        onNeutralAction = {
                            watchPartyClient.leave()
                            activePartyRoomId = ""
                            activePartyUrl = ""
                            updatePartyBadge(0, false)
                            showHud("同時視聴を終了しました")
                        }
                    )
                }
            }

            startMainTicker()
            loadRelatedList(vid)
        }
    }

    private fun loadRelatedList(vid: String) {
        lifecycleScope.launch {
            val arr = api.getRecommendations(vid)
            val out = mutableListOf<Pair<String, String>>()
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val id = StreamCastApi.safeStr(o, "id")
                if (id.isNotBlank() && id != vid) out.add(id to StreamCastApi.safeStr(o, "title", id))
            }
            relatedVideos = out
            if (nextVideoId.isBlank() && out.isNotEmpty()) {
                nextVideoId = out[0].first
                nextVideoTitle = out[0].second
            }
        }
    }

    @OptIn(UnstableApi::class)
    private fun startMainTicker() {
        tickJob?.cancel()
        tickJob = lifecycleScope.launch {
            var tick = 0
            while (isActive) {
                delay(120)
                val p = player ?: continue
                val curMs = p.currentPosition.coerceAtLeast(0L)
                val durMs = p.duration.coerceAtLeast(0L)
                val curSec = curMs / 1000.0
                val durSec = durMs / 1000.0

                subEngine.renderAt(curSec, binding.tvCustomSubtitle, binding.tvPlayerRoot.height)
                if (durMs > 0) {
                    binding.sbTvSeek.secondaryProgress = ((p.bufferedPosition.coerceAtLeast(0L) * 1000L) / durMs).toInt().coerceIn(0, 1000)
                    if (!isScrubbing) {
                        binding.sbTvSeek.progress = ((curMs * 1000L) / durMs).toInt().coerceIn(0, 1000)
                        binding.tvHudTime.text = "${FormatUtils.duration(curSec)} / ${FormatUtils.duration(durSec)}"
                    }
                }

                tick++
                if (tick % 8 == 0) {
                    if (sleepEndAtMs > 0L && System.currentTimeMillis() >= sleepEndAtMs) {
                        sleepEndAtMs = 0L; sleepLabel = "OFF"
                        p.pause(); saveProgressNow()
                        showHud("スリープタイマーで一時停止しました")
                    }
                    val curCh = chapters.lastOrNull { curSec >= it.startSec }
                    binding.tvHudChapter.text = curCh?.title ?: ""

                    val hit = if (isPartyGuestLocked()) null else specialChapters.firstOrNull { curSec >= it.startSec && curSec < it.endSec - 1.5 }
                    if (hit != null) {
                        activeSkipEndSec = hit.endSec
                        val isEd = hit.kind.lowercase() in listOf("ed", "outro")
                        binding.btnTvSkipOp.text = if (isEd) "EDをスキップ ▶▶" else "OPをスキップ ▶▶"
                        if (prefs.autoSkipIntro) {
                            p.seekTo((hit.endSec * 1000).toLong())
                            broadcastPartySyncIfHost("seek", force = true)
                            binding.btnTvSkipOp.visibility = View.GONE
                            showHud(if (isEd) "EDをスキップしました" else "OPをスキップしました")
                        } else {
                            binding.btnTvSkipOp.visibility = View.VISIBLE
                        }
                    } else {
                        binding.btnTvSkipOp.visibility = View.GONE
                    }

                    if (statsVisible) {
                        val vf = p.videoFormat
                        val res = if (vf != null) "${vf.width}x${vf.height}" else "--"
                        val bufSec = ((p.bufferedPosition - p.currentPosition).coerceAtLeast(0L)) / 1000.0
                        binding.tvStatsOverlay.text = "ID: $videoId\nRes: $res  Spd: ${currentSpeed}x\nBuf: ${String.format("%.1fs", bufSec)}  Boost: ${arrayOf("OFF", "弱", "強")[dialogueBoostLevel]}"
                    }
                }
                if (tick % 25 == 0) {
                    remoteClient.publishState("player", videoId, videoTitle, p.isPlaying, curSec, durSec)
                    if (curSec >= 2.0) {
                        prefs.saveLocalProgress(videoId, curSec, durSec)
                        api.sendHeartbeat(videoId, curSec, durSec)
                    }
                }
                // Android TV Watch Party 定期タイミング同期 (ホスト心拍 + ゲスト定期ドリフト補正＆再同期)
                if (watchPartyClient.isJoined() && activePartyRoomId.isNotBlank()) {
                    if (tick % 40 == 0) {
                        if (watchPartyClient.isHost) {
                            broadcastPartySyncIfHost("heartbeat", force = false)
                        } else if (!applyingPartySync && playerMediaReadyOnce && p.playbackState == Player.STATE_READY) {
                            val latest = lastReceivedPartySync
                            if (latest != null && (latest.videoId.isBlank() || latest.videoId == videoId)) {
                                applyIncomingPartySync(latest.copy(force = false, reason = "periodic_clock"))
                            }
                        }
                    }
                    if (tick % 100 == 0 && !watchPartyClient.isHost) {
                        watchPartyClient.requestSync()
                    }
                }
            }
        }
    }

    private fun handleRemoteCommand(action: String, value: Any?, payload: JSONObject?) {
        if (isPartyGuestLocked() && action in setOf("cast_play", "toggle_play", "play", "pause", "seek", "seek_delta", "set_rate", "skip_op", "next", "prev")) {
            showHud("同時視聴中: 操作はホストのみ可能です")
            return
        }
        val p = player
        when (action) {
            "cast_play" -> {
                val vid = payload?.optString("videoId", "") ?: ""
                if (vid.isNotBlank()) loadAndPlay(vid, payload?.optDouble("startSec", -2.0) ?: -2.0)
            }
            "toggle_play" -> if (p != null) { if (p.isPlaying) { p.pause(); saveProgressNow(); showHud("一時停止") } else { p.play(); showHud("再生") }; updateDockHighlight() }
            "play" -> p?.play()
            "pause" -> { p?.pause(); saveProgressNow() }
            "seek" -> {
                val sec = (value as? Number)?.toDouble() ?: return
                p?.seekTo((sec * 1000).toLong().coerceAtLeast(0L))
                saveProgressNow()
                showHud(FormatUtils.duration(sec))
            }
            "seek_delta" -> {
                val d = (value as? Number)?.toDouble() ?: return
                if (p != null) {
                    p.seekTo((p.currentPosition + (d * 1000).toLong()).coerceAtLeast(0L))
                    saveProgressNow()
                    showHud("${if (d > 0) "+" else ""}${d.toInt()}秒")
                }
            }
            "set_rate" -> {
                val r = (value as? Number)?.toFloat() ?: return
                currentSpeed = r
                p?.setPlaybackSpeed(r)
                showHud("${r}x")
                updateDockHighlight()
            }
            "toggle_mute" -> {
                if (p != null) {
                    p.volume = if (p.volume > 0f) 0f else 1f
                    showHud(if (p.volume == 0f) "ミュート" else "ミュート解除")
                }
            }
            "set_volume" -> {
                val v = (value as? Number)?.toFloat()?.coerceIn(0f, 1f) ?: return
                p?.volume = v
                showHud("音量 ${(v * 100).toInt()}%")
            }
            "skip_op" -> skipActiveSpecialChapter()
            "toggle_subtitle" -> {
                lifecycleScope.launch {
                    if (subEngine.activeIndex >= 0) {
                        subEngine.selectTrack(-1); showHud("字幕 OFF")
                    } else if (subEngine.tracks.isNotEmpty()) {
                        subEngine.selectTrack(0, streamHeaders); showHud("字幕 ON")
                    } else showHud("字幕なし")
                }
            }
            "next" -> playNextNow()
            "prev" -> if (p != null && p.currentPosition > 5000L) p.seekTo(0L) else { saveProgressNow(); finish() }
            "dpad" -> handleDpadAction(value?.toString().orEmpty())
        }
    }

    private fun skipActiveSpecialChapter() {
        if (isPartyGuestLocked()) {
            showHud("同時視聴中: 操作はホストのみ可能です")
            return
        }
        val p = player ?: return
        if (activeSkipEndSec > 0) {
            p.seekTo((activeSkipEndSec * 1000).toLong())
            broadcastPartySyncIfHost("seek", force = true)
            binding.btnTvSkipOp.visibility = View.GONE
            saveProgressNow()
            showHud("スキップしました")
        }
    }

    private fun showHud(msg: String) {
        binding.tvHudToast.text = msg
        binding.tvHudToast.visibility = View.VISIBLE
        handler.removeCallbacks(hideToastRunnable)
        handler.postDelayed(hideToastRunnable, 1800L)
    }

    companion object {
        private const val HUD_ROW_SEEK = 0
        private const val HUD_ROW_DOCK = 1
    }
}
