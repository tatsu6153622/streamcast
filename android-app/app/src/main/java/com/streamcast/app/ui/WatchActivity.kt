package com.streamcast.app.ui

import android.annotation.SuppressLint
import android.app.Activity
import android.app.PendingIntent
import android.app.PictureInPictureParams
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Outline
import android.graphics.Typeface
import android.media.AudioManager
import android.media.audiofx.LoudnessEnhancer
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.util.Rational
import android.view.GestureDetector
import android.view.Gravity
import android.view.LayoutInflater
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.view.ViewOutlineProvider
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import androidx.annotation.OptIn
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.lifecycleScope
import androidx.media3.common.AudioAttributes
import androidx.media3.common.C
import androidx.media3.common.ForwardingPlayer
import androidx.media3.common.MediaItem
import androidx.media3.common.MediaMetadata
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.DefaultLoadControl
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.session.MediaSession
import androidx.media3.session.MediaStyleNotificationHelper
import androidx.media3.ui.AspectRatioFrameLayout
import com.streamcast.app.StreamCastApp
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Request
import androidx.recyclerview.widget.GridLayoutManager
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import coil.load
import com.google.android.material.chip.Chip
import com.streamcast.app.R
import com.streamcast.app.audio.BackgroundAudioService
import com.streamcast.app.databinding.ActivityWatchBinding
import com.streamcast.app.databinding.ItemCommentBinding
import com.streamcast.app.databinding.ItemRelatedVideoBinding
import com.streamcast.app.model.CommentItem
import com.streamcast.app.model.FormatUtils
import com.streamcast.app.model.VideoCardItem
import com.streamcast.app.network.NetworkPolicyMonitor
import com.streamcast.app.network.NetworkPolicyState
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.network.WatchPartyClient
import com.streamcast.app.network.WatchPartyMemberSummary
import com.streamcast.app.network.WatchPartySessionManager
import com.streamcast.app.network.WatchPartySyncState
import com.streamcast.app.offline.OfflineDownloadManager
import com.streamcast.app.offline.OfflineRepository
import com.streamcast.app.player.CustomSubtitleEngine
import com.streamcast.app.player.MiniPlayerHolder
import com.streamcast.app.player.SubtitleTrackItem
import com.streamcast.app.prefs.AppPrefs
import com.streamcast.app.tv.TvQrHelper
import org.json.JSONObject
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlin.math.abs

/**
 * スマホ・タブレット向け 完全独自シネマプレイヤー (v1.6.0)
 * - Web版完全同等のフレーム同期カスタム字幕（見た目・位置・ズレ・自動翻訳・アカウント同期）
 * - タッチジェスチャー（ダブルタップ±10s / 長押し2.0x / 左右上下スワイプで輝度・音量）
 * - 統合設定メニュー（画質 / 速度 / 字幕 / 音声トラック / 声くっきり / OP・EDスキップ / スリープ / リピート / ズーム / 画面ロック / 統計情報）
 * - チャプター一覧チップ＆次話5秒カウントダウンオーバーレイ
 */
class WatchActivity : AppCompatActivity() {

    private data class ChapterEntry(val title: String, val startSec: Double, val endSec: Double, val kind: String)

    private lateinit var binding: ActivityWatchBinding
    private lateinit var prefs: AppPrefs
    private lateinit var api: StreamCastApi
    private lateinit var offlineRepo: OfflineRepository
    private lateinit var offlineManager: OfflineDownloadManager
    private lateinit var subEngine: CustomSubtitleEngine
    private var netMonitor: NetworkPolicyMonitor? = null

    private var player: ExoPlayer? = null
    private var mediaSession: MediaSession? = null
    private var loudnessEnhancer: LoudnessEnhancer? = null
    private var currentVideoId: String = ""
    private var currentTitle: String = ""
    private var currentUploader: String = ""
    private var currentUploaderId: String = ""
    private var currentThumbUrl: String = ""
    private var currentDurationSec: Double = 0.0
    private var currentStreamHeaders: Map<String, String> = emptyMap()

    private var currentSpeed: Float = 1.0f
    private var manualQualityCap: Int = -1
    private var dialogueBoostLevel: Int = 0 // 0=OFF, 1=弱, 2=強
    private var repeatLoop: Boolean = false
    private var zoomFill: Boolean = false
    private var screenLocked: Boolean = false
    private var statsVisible: Boolean = false
    private var sleepEndAtMs: Long = 0L
    private var sleepEndOfVideo: Boolean = false
    private var sleepLabel: String = "OFF"

    private var isFullscreen: Boolean = false
    private var tabletTheaterMode: Boolean = false
    private var sidebarActiveTab: String = "related"
    private var isRelatedInSidebar: Boolean = false
    private var isPlayerInScrollSlot: Boolean = false
    private var lastRelatedGridSpan: Int = 1
    private var streamErrorRecoveryCount: Int = 0
    private var isRecoveringStreamError: Boolean = false
    private var descExpanded: Boolean = false
    private var hudVisible: Boolean = false
    private var isSeekingUser: Boolean = false
    private var isHolding2x: Boolean = false
    private var currentPolicy: NetworkPolicyState = NetworkPolicyState("wifi", 0, false)

    private var chapters: List<ChapterEntry> = emptyList()
    private var specialChapters: List<ChapterEntry> = emptyList()
    private var activeSkipEndSec: Double = 0.0
    private var nextVideoCandidate: Pair<String, String>? = null
    private var tickJob: Job? = null
    private var nextCountdownJob: Job? = null
    private var handedOffToBgAudio: Boolean = false

    // リアルタイム・ウォッチパーティー同期 & オフライン再生 & ミニプレイヤー引き継ぎ
    private val watchPartyClient: WatchPartyClient?
        get() = if (partyRoomId.isNotBlank() && WatchPartySessionManager.roomId == partyRoomId) WatchPartySessionManager.client else null
    private var partyActivityListener: WatchPartySessionManager.ActivityListener? = null
    private var partyRoomId: String = ""
    private var applyingPartySync: Boolean = false
    private var pendingPartySync: WatchPartySyncState? = null
    private var lastAppliedPartyForceSeq: Long = -1L
    private var lastRemotePartySeekElapsedMs: Long = 0L
    private var partyNudgeRestoreRunnable: Runnable? = null
    private var partyApplyClearRunnable: Runnable? = null
    private var currentStreamSid: String = ""
    private var playerMediaReadyOnce: Boolean = false
    private var lastVideoWidth: Int = 16
    private var lastVideoHeight: Int = 9
    private var lastContainerWidthForAspect: Int = 0
    private var isOfflineMode: Boolean = false
    private var initialStartSec: Double = 0.0
    private var pluginConfig: org.json.JSONObject? = null
    private var handedOffToMiniPlayer: Boolean = false
    private var reusedParkedPlayer: ExoPlayer? = null
    private var replyParentId: Long = 0L
    private var replyToCommentId: Long = 0L

    private val handler = Handler(Looper.getMainLooper())
    private val hideHudRunnable = Runnable { setHudVisible(false) }
    private val hideGestureHudRunnable = Runnable { binding.tvGestureHud.visibility = View.GONE }

    private val commentsAdapter = CommentsAdapter()
    private val relatedAdapter = RelatedAdapter()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = AppPrefs(this)
        api = StreamCastApi(prefs)
        offlineRepo = OfflineRepository(this)
        offlineManager = OfflineDownloadManager(this, prefs, api, offlineRepo)
        subEngine = CustomSubtitleEngine(this, api)

        binding = ActivityWatchBinding.inflate(layoutInflater)
        setContentView(binding.root)
        WindowInsetsHelper.applySystemBarPadding(binding.root, applyTop = true, applyBottom = true)

        currentSpeed = prefs.defaultPlaybackSpeed
        binding.btnWatchSpeed.text = "${currentSpeed}x"

        currentVideoId = intent.getStringExtra(EXTRA_VIDEO_ID) ?: ""
        currentTitle = intent.getStringExtra(EXTRA_TITLE) ?: ""
        partyRoomId = intent.getStringExtra(EXTRA_PARTY_ROOM_ID) ?: ""
        isOfflineMode = intent.getBooleanExtra(EXTRA_OFFLINE_MODE, false)
        initialStartSec = intent.getDoubleExtra(EXTRA_START_SEC, 0.0)
        if (currentVideoId.isBlank()) {
            finish()
            return
        }

        // ホームへ戻っても維持されていた同一動画の Watch Party セッションを自動引き継ぎ
        if (partyRoomId.isBlank() && WatchPartySessionManager.isActive() && WatchPartySessionManager.videoId == currentVideoId) {
            partyRoomId = WatchPartySessionManager.roomId
        }

        // ホーム下部ミニプレイヤーで継続再生中だった ExoPlayer をそのまま引き継ぎ (別動画なら解放)
        val matchedMini = MiniPlayerHolder.takeIfMatches(currentVideoId)
        if (matchedMini != null) {
            reusedParkedPlayer = matchedMini
        } else if (MiniPlayerHolder.isActive()) {
            MiniPlayerHolder.stopAndRelease()
        }

        initWatchPartyClient()

        if (prefs.isTvDevice()) {
            binding.btnActOffline.visibility = View.GONE
        }

        setupUiControls()
        setupTouchGestures()
        applyResponsiveTabletLayout()
        binding.playerContainer.addOnLayoutChangeListener { _, left, _, right, _, _, _, _, _ ->
            val w = right - left
            if (!isFullscreen && !isInPictureInPictureMode && w > 0 && w != lastContainerWidthForAspect) {
                lastContainerWidthForAspect = w
                binding.playerContainer.post { updatePlayerContainerAspectRatio() }
            }
        }
        binding.playerContainer.post { updatePlayerContainerAspectRatio() }
        updatePartyGuestLockUi()
        updateWatchPartyBannerUi()
        lifecycleScope.launch { subEngine.syncFromServer() }

        netMonitor = NetworkPolicyMonitor(this, prefs) { policy ->
            currentPolicy = policy
            runOnUiThread {
                if (isDestroyed || isFinishing) return@runOnUiThread
                val capLabel = if (isOfflineMode) "オフライン保存" else policy.displayBadge()
                binding.tvWatchNetCap.text = "${currentTitle.ifBlank { "StreamCast" }} · $capLabel"
                if (!isOfflineMode) applyQualityCapToPlayer()
            }
        }
        if (isOfflineMode || (netMonitor?.currentState()?.networkType == "offline" && offlineRepo.getVideoFileIfReady(currentVideoId) != null)) {
            isOfflineMode = true
            loadOfflineVideo(currentVideoId, currentTitle)
        } else {
            loadVideo(currentVideoId, currentTitle)
        }
    }

    private fun setHudVisible(show: Boolean) {
        if (screenLocked) {
            hudVisible = false
            binding.watchCustomHud.visibility = View.GONE
            return
        }
        hudVisible = show
        binding.watchCustomHud.visibility = if (show) View.VISIBLE else View.GONE
        handler.removeCallbacks(hideHudRunnable)
        if (show && player?.isPlaying == true) {
            handler.postDelayed(hideHudRunnable, 3200L)
        }
    }

    private fun showGestureFeedback(msg: String, autoHide: Boolean = true) {
        binding.tvGestureHud.text = msg
        binding.tvGestureHud.visibility = View.VISIBLE
        handler.removeCallbacks(hideGestureHudRunnable)
        if (autoHide) handler.postDelayed(hideGestureHudRunnable, 1300L)
    }

    @SuppressLint("ClickableViewAccessibility")
    private fun setupTouchGestures() {
        val audioMgr = getSystemService(Context.AUDIO_SERVICE) as AudioManager
        val maxVol = audioMgr.getStreamMaxVolume(AudioManager.STREAM_MUSIC).coerceAtLeast(1)

        val detector = GestureDetector(this, object : GestureDetector.SimpleOnGestureListener() {
            override fun onSingleTapConfirmed(e: MotionEvent): Boolean {
                if (screenLocked) {
                    binding.btnUnlockScreen.visibility = View.VISIBLE
                    return true
                }
                setHudVisible(!hudVisible)
                return true
            }

            override fun onDoubleTap(e: MotionEvent): Boolean {
                if (screenLocked) return true
                if (isPartyGuestLocked()) {
                    showGestureFeedback("同時視聴中: シークはホストのみ可能です")
                    return true
                }
                val exo = player ?: return true
                val stepMs = (prefs.seekIncrementSec.coerceIn(5, 30) * 1000L)
                val isLeft = e.x < binding.playerContainer.width / 2f
                val target = if (isLeft) (exo.currentPosition - stepMs).coerceAtLeast(0L)
                else (exo.currentPosition + stepMs).coerceAtMost(exo.duration.coerceAtLeast(0L))
                exo.seekTo(target)
                broadcastPartySyncIfHost("seek", force = true, overridePosSec = target / 1000.0)
                showGestureFeedback(if (isLeft) "-${stepMs / 1000}秒" else "+${stepMs / 1000}秒")
                return true
            }

            override fun onLongPress(e: MotionEvent) {
                if (screenLocked || isPartyGuestLocked()) return
                val exo = player ?: return
                isHolding2x = true
                exo.playbackParameters = PlaybackParameters(2.0f)
                showGestureFeedback("2.0x 再生中", autoHide = false)
            }
        })

        var downX = 0f
        var downY = 0f
        var draggingVert = false
        var startBright = 0.5f
        var startVol = 0

        binding.watchGestureLayer.setOnTouchListener { _, ev ->
            detector.onTouchEvent(ev)
            when (ev.actionMasked) {
                MotionEvent.ACTION_DOWN -> {
                    downX = ev.x
                    downY = ev.y
                    draggingVert = false
                    startBright = window.attributes.screenBrightness.let { if (it < 0f) 0.5f else it }
                    startVol = audioMgr.getStreamVolume(AudioManager.STREAM_MUSIC)
                }
                MotionEvent.ACTION_MOVE -> {
                    if (!screenLocked && !isHolding2x) {
                        val dx = ev.x - downX
                        val dy = downY - ev.y
                        if (!draggingVert && abs(dy) > 36 && abs(dy) > abs(dx) * 1.4f) {
                            draggingVert = true
                        }
                        if (draggingVert) {
                            val ratio = (dy / binding.playerContainer.height.coerceAtLeast(180)).coerceIn(-1f, 1f)
                            if (downX < binding.playerContainer.width / 2f) {
                                val nextB = (startBright + ratio).coerceIn(0.05f, 1.0f)
                                val lp = window.attributes
                                lp.screenBrightness = nextB
                                window.attributes = lp
                                showGestureFeedback("明るさ ${(nextB * 100).toInt()}%")
                            } else {
                                val nextV = (startVol + (ratio * maxVol)).toInt().coerceIn(0, maxVol)
                                audioMgr.setStreamVolume(AudioManager.STREAM_MUSIC, nextV, 0)
                                showGestureFeedback("音量 ${(nextV * 100) / maxVol}%")
                            }
                        }
                    }
                }
                MotionEvent.ACTION_UP, MotionEvent.ACTION_CANCEL -> {
                    if (isHolding2x) {
                        isHolding2x = false
                        player?.playbackParameters = PlaybackParameters(currentSpeed)
                        binding.tvGestureHud.visibility = View.GONE
                    }
                }
            }
            true
        }
    }

    @OptIn(UnstableApi::class)
    private fun setupUiControls() {
        binding.btnWatchBack.setOnClickListener {
            if (isFullscreen) toggleFullscreen() else finish()
        }
        binding.btnWatchQuality.setOnClickListener { showQualityDialog() }
        binding.btnWatchSpeed.setOnClickListener { showSpeedDialog() }
        binding.btnWatchSub.setOnClickListener { showSubtitleMenuDialog() }
        binding.btnWatchGear.setOnClickListener { showProSettingsDialog() }
        binding.btnWatchFullscreen.setOnClickListener { toggleFullscreen() }
        binding.btnWatchZoom.setOnClickListener { toggleZoomFill() }

        binding.btnUnlockScreen.setOnClickListener {
            screenLocked = false
            binding.btnUnlockScreen.visibility = View.GONE
            setHudVisible(true)
            Toast.makeText(this, "画面ロックを解除しました", Toast.LENGTH_SHORT).show()
        }

        binding.btnHudPlayPause.setOnClickListener {
            if (isPartyGuestLocked()) {
                showGestureFeedback("同時視聴中: 操作はホストのみ可能です")
                return@setOnClickListener
            }
            val exo = player ?: return@setOnClickListener
            if (exo.isPlaying) exo.pause() else exo.play()
            syncPlayPauseIcon()
            setHudVisible(true)
        }
        binding.btnHudBack10.setOnClickListener {
            if (isPartyGuestLocked()) {
                showGestureFeedback("同時視聴中: シークはホストのみ可能です")
                return@setOnClickListener
            }
            val exo = player ?: return@setOnClickListener
            val stepMs = prefs.seekIncrementSec.coerceIn(5, 30) * 1000L
            val target = (exo.currentPosition - stepMs).coerceAtLeast(0L)
            exo.seekTo(target)
            broadcastPartySyncIfHost("seek", force = true, overridePosSec = target / 1000.0)
            showGestureFeedback("-${stepMs / 1000}秒")
            setHudVisible(true)
        }
        binding.btnHudFwd10.setOnClickListener {
            if (isPartyGuestLocked()) {
                showGestureFeedback("同時視聴中: シークはホストのみ可能です")
                return@setOnClickListener
            }
            val exo = player ?: return@setOnClickListener
            val stepMs = prefs.seekIncrementSec.coerceIn(5, 30) * 1000L
            val target = (exo.currentPosition + stepMs).coerceAtMost(exo.duration.coerceAtLeast(0L))
            exo.seekTo(target)
            broadcastPartySyncIfHost("seek", force = true, overridePosSec = target / 1000.0)
            showGestureFeedback("+${stepMs / 1000}秒")
            setHudVisible(true)
        }

        binding.sbWatchSeek.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(sb: SeekBar?, progress: Int, fromUser: Boolean) {
                if (fromUser && !isPartyGuestLocked()) {
                    val dur = player?.duration ?: 0L
                    if (dur > 0) {
                        val pos = (dur * progress) / 1000L
                        binding.tvHudTime.text = "${FormatUtils.duration(pos / 1000.0)} / ${FormatUtils.duration(dur / 1000.0)}"
                    }
                }
            }
            override fun onStartTrackingTouch(sb: SeekBar?) {
                if (isPartyGuestLocked()) {
                    showGestureFeedback("同時視聴中: シークはホストのみ可能です")
                    return
                }
                isSeekingUser = true
                handler.removeCallbacks(hideHudRunnable)
            }
            override fun onStopTrackingTouch(sb: SeekBar?) {
                if (isPartyGuestLocked()) {
                    isSeekingUser = false
                    showGestureFeedback("同時視聴中: シークはホストのみ可能です")
                    return
                }
                isSeekingUser = false
                val dur = player?.duration ?: 0L
                if (dur > 0 && sb != null) {
                    val target = (dur * sb.progress) / 1000L
                    player?.seekTo(target)
                    broadcastPartySyncIfHost("seek", force = true, overridePosSec = target / 1000.0)
                }
                setHudVisible(true)
            }
        })

        binding.btnWatchSkipIntro.setOnClickListener {
            if (isPartyGuestLocked()) {
                showGestureFeedback("同時視聴中: 操作はホストのみ可能です")
                return@setOnClickListener
            }
            if (activeSkipEndSec > 0) {
                player?.seekTo((activeSkipEndSec * 1000).toLong())
                broadcastPartySyncIfHost("seek", force = true, overridePosSec = activeSkipEndSec)
                binding.btnWatchSkipIntro.visibility = View.GONE
            }
        }
        binding.btnNextEpCancel.setOnClickListener { cancelNextCountdown() }
        binding.btnNextEpNow.setOnClickListener {
            val nxt = nextVideoCandidate
            cancelNextCountdown()
            if (nxt != null) loadVideo(nxt.first, nxt.second)
        }

        binding.boxDescription.setOnClickListener {
            descExpanded = !descExpanded
            binding.tvWatchDesc.maxLines = if (descExpanded) 40 else 3
        }

        binding.btnActBgAudio.setOnClickListener {
            val posSec = (player?.currentPosition ?: 0L) / 1000.0
            player?.pause()
            releaseSystemMediaSession()
            handedOffToBgAudio = true
            BackgroundAudioService.startAudio(
                context = this,
                videoId = currentVideoId,
                title = currentTitle.ifBlank { "音声再生" },
                artist = currentUploader.ifBlank { "StreamCast" },
                thumbUrl = currentThumbUrl,
                positionSec = posSec,
                token = prefs.authToken
            )
            Toast.makeText(this, "音声ファイル (audio.m4a) でバックグラウンド再生します", Toast.LENGTH_SHORT).show()
            finish()
        }

        binding.btnActOffline.setOnClickListener {
            offlineManager.enqueueDownload(
                videoId = currentVideoId,
                title = currentTitle.ifBlank { currentVideoId },
                uploaderName = currentUploader,
                thumbUrl = currentThumbUrl,
                durationSec = currentDurationSec,
                token = prefs.authToken
            ) { msg -> runOnUiThread { Toast.makeText(this, msg, Toast.LENGTH_SHORT).show() } }
        }

        binding.btnActWatchParty.setOnClickListener {
            openWatchPartyMenu()
        }
        binding.tvWpStatus.setOnClickListener {
            showWatchPartyMembersDialog()
        }
        binding.btnWpMembers.setOnClickListener {
            showWatchPartyMembersDialog()
        }
        binding.btnWpInvite.setOnClickListener {
            showActiveWatchPartyQrDialog()
        }
        binding.btnWpChat.setOnClickListener {
            showWatchPartyChatDialog()
        }
        binding.btnWpLeave.setOnClickListener {
            confirmLeaveWatchParty()
        }

        binding.btnActWatchlist.setOnClickListener {
            lifecycleScope.launch {
                val (_, msg) = api.toggleWatchlist(currentVideoId)
                Toast.makeText(this@WatchActivity, msg, Toast.LENGTH_SHORT).show()
            }
        }

        binding.btnActShare.setOnClickListener {
            val shareUrl = "${prefs.serverUrl}/video/watch.html?id=$currentVideoId"
            startActivity(Intent.createChooser(Intent(Intent.ACTION_SEND).apply {
                type = "text/plain"
                putExtra(Intent.EXTRA_SUBJECT, currentTitle)
                putExtra(Intent.EXTRA_TEXT, "$currentTitle\n$shareUrl")
            }, "動画を共有"))
        }

        binding.btnActAiTools.setOnClickListener {
            showAdminAiToolsMenu()
        }

        binding.btnActWebFull.setOnClickListener {
            if (currentUploaderId.isNotBlank()) ChannelActivity.open(this, currentUploaderId, currentUploader)
            else RemoteActivity.open(this)
        }
        if (!isOfflineMode) {
            lifecycleScope.launch {
                pluginConfig = api.getPluginPublicConfig()
                updateAdminAiToolsVisibility()
            }
        }
        binding.tvWatchMeta.setOnClickListener {
            if (currentUploaderId.isNotBlank()) ChannelActivity.open(this, currentUploaderId, currentUploader)
        }

        binding.rvWatchComments.layoutManager = LinearLayoutManager(this)
        binding.rvWatchComments.adapter = commentsAdapter
        binding.rvWatchRelated.layoutManager = LinearLayoutManager(this)
        binding.rvWatchRelated.adapter = relatedAdapter

        // PCブラウザ風 タブレット専用ヘッダー & 右サイドバー操作
        binding.btnTabletBack.setOnClickListener { finish() }
        binding.btnTabletBrand.setOnClickListener { finish() }
        binding.btnTabletSearch.setOnClickListener {
            startActivity(Intent(this, SearchActivity::class.java))
        }
        binding.btnTabletSettings.setOnClickListener {
            startActivity(Intent(this, SettingsActivity::class.java))
        }
        binding.btnTabletTheater.setOnClickListener {
            tabletTheaterMode = !tabletTheaterMode
            lastContainerWidthForAspect = 0
            applyResponsiveTabletLayout()
        }
        binding.btnSidebarTabRelated.setOnClickListener { selectSidebarTab("related") }
        binding.btnSidebarTabChapters.setOnClickListener { selectSidebarTab("chapters") }

        binding.btnReplyCancel.setOnClickListener { clearReplyTarget() }

        val sendComment = {
            val txt = binding.etCommentInput.text.toString().trim()
            if (txt.isNotBlank()) {
                binding.btnCommentSend.isEnabled = false
                val pId = replyParentId
                val rToId = replyToCommentId
                lifecycleScope.launch {
                    val (ok, msg) = api.postComment(currentVideoId, txt, parentId = pId, replyToId = rToId)
                    binding.btnCommentSend.isEnabled = true
                    Toast.makeText(this@WatchActivity, msg, Toast.LENGTH_SHORT).show()
                    if (ok) {
                        binding.etCommentInput.setText("")
                        clearReplyTarget()
                        loadComments(currentVideoId)
                    }
                }
            }
        }
        binding.btnCommentSend.setOnClickListener { sendComment() }
        binding.etCommentInput.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_SEND) { sendComment(); true } else false
        }
    }

    private fun syncPlayPauseIcon() {
        val playing = player?.isPlaying == true
        binding.btnHudPlayPause.setImageResource(if (playing) R.drawable.ic_pause else R.drawable.ic_play)
    }

    @OptIn(UnstableApi::class)
    private fun toggleZoomFill() {
        zoomFill = !zoomFill
        binding.watchPlayerView.resizeMode = if (zoomFill) AspectRatioFrameLayout.RESIZE_MODE_ZOOM else AspectRatioFrameLayout.RESIZE_MODE_FIT
        binding.btnWatchZoom.text = if (zoomFill) "ズーム" else "標準"
        showGestureFeedback(if (zoomFill) "ズーム表示" else "標準表示")
    }

    private fun showProSettingsDialog() {
        val dBoostLabel = arrayOf("OFF", "弱", "強")[dialogueBoostLevel]
        val subLabel = subEngine.tracks.getOrNull(subEngine.activeIndex)?.label ?: "OFF"
        val items = arrayOf(
            "画質上限 (${binding.btnWatchQuality.text})",
            "再生速度 (${currentSpeed}x)",
            "字幕・自動翻訳・見た目 ($subLabel)",
            "音声トラック切替",
            "声くっきり: $dBoostLabel",
            "OP/ED自動スキップ: ${if (prefs.autoSkipIntro) "ON" else "OFF"}",
            "スリープタイマー: $sleepLabel",
            "リピート再生: ${if (repeatLoop) "ON" else "OFF"}",
            "ズーム表示: ${if (zoomFill) "ズーム" else "標準"}",
            "画面をロック",
            "統計情報 (Stats): ${if (statsVisible) "ON" else "OFF"}"
        )
        AlertDialog.Builder(this)
            .setTitle("プレイヤー設定")
            .setItems(items) { _, which ->
                when (which) {
                    0 -> showQualityDialog()
                    1 -> showSpeedDialog()
                    2 -> showSubtitleMenuDialog()
                    3 -> showAudioTrackDialog()
                    4 -> cycleDialogueBoost()
                    5 -> {
                        prefs.autoSkipIntro = !prefs.autoSkipIntro
                        Toast.makeText(this, "OP/ED自動スキップ: ${if (prefs.autoSkipIntro) "ON" else "OFF"}", Toast.LENGTH_SHORT).show()
                    }
                    6 -> showSleepTimerDialog()
                    7 -> {
                        repeatLoop = !repeatLoop
                        player?.repeatMode = if (repeatLoop) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
                        Toast.makeText(this, "リピート再生: ${if (repeatLoop) "ON" else "OFF"}", Toast.LENGTH_SHORT).show()
                    }
                    8 -> toggleZoomFill()
                    9 -> {
                        screenLocked = true
                        setHudVisible(false)
                        binding.btnUnlockScreen.visibility = View.VISIBLE
                        Toast.makeText(this, "画面をロックしました", Toast.LENGTH_SHORT).show()
                    }
                    10 -> {
                        statsVisible = !statsVisible
                        binding.tvStatsOverlay.visibility = if (statsVisible) View.VISIBLE else View.GONE
                    }
                }
            }
            .show()
    }

    private fun showSubtitleMenuDialog() {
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
            .setTitle("字幕メニュー")
            .setItems(labels.toTypedArray()) { _, which ->
                val trackCount = subEngine.tracks.size
                when {
                    which == 0 -> lifecycleScope.launch { subEngine.selectTrack(-1); renderSubtitleNow() }
                    which in 1..trackCount -> lifecycleScope.launch {
                        subEngine.selectTrack(which - 1, currentStreamHeaders)
                        renderSubtitleNow()
                    }
                    which == labels.lastIndex -> subEngine.showStyleDialog(this, lifecycleScope) { renderSubtitleNow() }
                    else -> {
                        val lang = listOf("ja", "en", "ko", "zh-CN").getOrNull(which - trackCount - 1) ?: return@setItems
                        Toast.makeText(this, "字幕を自動翻訳中...", Toast.LENGTH_SHORT).show()
                        lifecycleScope.launch {
                            val (_, msg) = subEngine.translateActive(currentVideoId, lang)
                            Toast.makeText(this@WatchActivity, msg, Toast.LENGTH_SHORT).show()
                            renderSubtitleNow()
                        }
                    }
                }
            }
            .show()
    }

    @OptIn(UnstableApi::class)
    private fun showAudioTrackDialog() {
        val exo = player ?: return
        val groups = exo.currentTracks.groups.filter { it.type == C.TRACK_TYPE_AUDIO }
        if (groups.size <= 1) {
            Toast.makeText(this, "音声トラックは1つのみです", Toast.LENGTH_SHORT).show()
            return
        }
        val names = groups.mapIndexed { idx, g ->
            val fmt = g.getTrackFormat(0)
            fmt.label ?: fmt.language ?: "音声トラック ${idx + 1}"
        }.toTypedArray()
        AlertDialog.Builder(this)
            .setTitle("音声トラック")
            .setItems(names) { _, which ->
                val g = groups[which]
                val b = exo.trackSelectionParameters.buildUpon()
                    .setOverrideForType(androidx.media3.common.TrackSelectionOverride(g.mediaTrackGroup, 0))
                exo.trackSelectionParameters = b.build()
                Toast.makeText(this, "音声切替: ${names[which]}", Toast.LENGTH_SHORT).show()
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
        val label = arrayOf("OFF", "弱", "強")[dialogueBoostLevel]
        showGestureFeedback("声くっきり: $label")
    }

    private fun showSleepTimerDialog() {
        val opts = arrayOf("OFF", "15分後", "30分後", "45分後", "60分後", "この動画の終了時")
        AlertDialog.Builder(this)
            .setTitle("スリープタイマー")
            .setItems(opts) { _, which ->
                sleepEndAtMs = 0L
                sleepEndOfVideo = false
                when (which) {
                    0 -> sleepLabel = "OFF"
                    1 -> { sleepEndAtMs = System.currentTimeMillis() + 15 * 60_000L; sleepLabel = "15分" }
                    2 -> { sleepEndAtMs = System.currentTimeMillis() + 30 * 60_000L; sleepLabel = "30分" }
                    3 -> { sleepEndAtMs = System.currentTimeMillis() + 45 * 60_000L; sleepLabel = "45分" }
                    4 -> { sleepEndAtMs = System.currentTimeMillis() + 60 * 60_000L; sleepLabel = "60分" }
                    5 -> { sleepEndOfVideo = true; sleepLabel = "動画終了時" }
                }
                Toast.makeText(this, "スリープタイマー: $sleepLabel", Toast.LENGTH_SHORT).show()
            }
            .show()
    }

    private fun cancelNextCountdown() {
        nextCountdownJob?.cancel()
        nextCountdownJob = null
        binding.nextEpOverlay.visibility = View.GONE
    }

    private fun startNextCountdown(nextId: String, nextTitle: String) {
        cancelNextCountdown()
        binding.tvNextEpTitle.text = nextTitle.ifBlank { "次の動画" }
        binding.nextEpOverlay.visibility = View.VISIBLE
        nextCountdownJob = lifecycleScope.launch {
            for (sec in 5 downTo 1) {
                binding.tvNextEpTimer.text = "${sec}秒後に自動再生します"
                delay(1000)
            }
            binding.nextEpOverlay.visibility = View.GONE
            if (!isDestroyed && !isFinishing) {
                if (isOfflineMode) loadOfflineVideo(nextId, nextTitle) else loadVideo(nextId, nextTitle)
            }
        }
    }

    private fun renderSubtitleNow() {
        val posSec = (player?.currentPosition ?: 0L) / 1000.0
        subEngine.renderAt(posSec, binding.tvCustomSubtitle, binding.playerContainer.height)
    }

    @OptIn(UnstableApi::class)
    private fun loadOfflineVideo(videoId: String, hintTitle: String) {
        cancelNextCountdown()
        isOfflineMode = true
        currentVideoId = videoId
        chapters = emptyList()
        specialChapters = emptyList()
        binding.btnWatchSkipIntro.visibility = View.GONE
        binding.hsvWatchChapters.visibility = View.GONE

        val localFile = offlineRepo.getVideoFileIfReady(videoId)
        if (localFile == null) {
            Toast.makeText(this, "保存済み動画ファイルが見つかりません", Toast.LENGTH_SHORT).show()
            finish()
            return
        }

        val itemMeta = offlineRepo.listAll().firstOrNull { it.videoId == videoId }
        currentTitle = itemMeta?.title?.ifBlank { hintTitle } ?: hintTitle.ifBlank { "オフライン再生" }
        currentUploader = itemMeta?.uploaderName ?: ""
        currentUploaderId = ""
        currentDurationSec = itemMeta?.durationSec ?: 0.0
        val thumbFile = offlineRepo.getThumbFile(videoId)
        currentThumbUrl = if (thumbFile.exists()) Uri.fromFile(thumbFile).toString() else ""

        val mb = (itemMeta?.sizeBytes ?: localFile.length()) / (1024.0 * 1024.0)
        val sizeText = if (mb >= 1024) String.format("%.2f GB", mb / 1024.0) else String.format("%.1f MB", mb)

        binding.tvWatchTitle.text = currentTitle
        binding.tvWatchNetCap.text = "$currentTitle · オフライン保存 (${itemMeta?.quality ?: "ローカル"})"
        binding.tvWatchMeta.text = listOfNotNull(
            currentUploader.takeIf { it.isNotBlank() },
            "オフライン保存済み (${itemMeta?.quality ?: "MP4"} · $sizeText)",
            FormatUtils.duration(currentDurationSec).takeIf { currentDurationSec > 0 }
        ).joinToString(" · ")

        val desc = itemMeta?.description?.trim().orEmpty()
        if (desc.isNotBlank()) {
            binding.boxDescription.visibility = View.VISIBLE
            ExternalLinkActivity.applyLinkifiedText(binding.tvWatchDesc, desc, prefs.serverUrl) {
                descExpanded = !descExpanded
                binding.tvWatchDesc.maxLines = if (descExpanded) 40 else 3
            }
        } else {
            binding.boxDescription.visibility = View.GONE
        }
        updateOfflineBtnLabel()

        // ローカル保存済みチャプター読み込み (OP/EDスキップ含む)
        val chFile = offlineRepo.getChaptersFile(videoId)
        if (chFile.exists()) {
            try {
                val arr = org.json.JSONArray(chFile.readText())
                val chList = mutableListOf<ChapterEntry>()
                for (i in 0 until arr.length()) {
                    val c = arr.optJSONObject(i) ?: continue
                    chList.add(
                        ChapterEntry(
                            title = StreamCastApi.safeStr(c, "title", StreamCastApi.safeStr(c, "kind", "チャプター")),
                            startSec = c.optDouble("start_sec", 0.0),
                            endSec = c.optDouble("end_sec", 0.0),
                            kind = StreamCastApi.safeStr(c, "kind")
                        )
                    )
                }
                val allCh = chList.sortedBy { it.startSec }
                specialChapters = allCh.filter { isOpEdChapter(it) && it.endSec > it.startSec + 5.0 && (it.endSec - it.startSec) <= 240.0 }
                chapters = allCh.filter { !isOpEdChapter(it) }
                renderChapterChips()
            } catch (_: Exception) {}
        }

        // ローカル保存済み .vtt 字幕をフレーム同期カスタム字幕エンジンへ登録
        val dir = offlineRepo.dirFor(videoId)
        val subItems = mutableListOf<SubtitleTrackItem>()
        itemMeta?.subtitleFiles?.forEach { fn ->
            val sf = java.io.File(dir, fn)
            if (sf.exists()) {
                val lang = fn.substringBefore('_').substringBefore('.').ifBlank { "ja" }
                subItems.add(SubtitleTrackItem("字幕 ($lang)", lang, fn, Uri.fromFile(sf).toString()))
            }
        }
        subEngine.setTracks(subItems)
        if (subItems.isNotEmpty() && prefs.defaultSubtitlesEnabled) {
            lifecycleScope.launch { subEngine.selectTrack(0) }
        }

        // 他のオフライン保存済み動画を「関連・次の動画」へセット (通常の視聴ページと同じ表示!)
        val otherOfflines = offlineRepo.listAll().filter { it.status == "done" && it.videoId != videoId }
        nextVideoCandidate = otherOfflines.firstOrNull()?.let { it.videoId to it.title }
        relatedAdapter.submit(otherOfflines.map { o ->
            val tf = offlineRepo.getThumbFile(o.videoId)
            VideoCardItem(
                id = o.videoId,
                title = o.title,
                uploaderName = "${o.uploaderName.ifBlank { "StreamCast" }} · オフライン(${o.quality})",
                durationSec = o.durationSec,
                views = 0L,
                thumbnailUrl = if (tf.exists()) Uri.fromFile(tf).toString() else ""
            )
        })

        // オリジナルシネマプレイヤーでローカル MP4 を再生 (ミニプレイヤー復帰時は既存 ExoPlayer をそのまま再利用)
        val parked = reusedParkedPlayer
        reusedParkedPlayer = null
        loudnessEnhancer?.release()
        loudnessEnhancer = null
        releaseSystemMediaSession()
        if (parked == null) player?.release()

        val seekMs = prefs.seekIncrementSec.coerceIn(5, 30) * 1000L
        val audioAttrs = AudioAttributes.Builder()
            .setUsage(C.USAGE_MEDIA)
            .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
            .build()
        val exo = parked ?: ExoPlayer.Builder(this)
            .setAudioAttributes(audioAttrs, true)
            .setHandleAudioBecomingNoisy(true)
            .setSeekBackIncrementMs(seekMs)
            .setSeekForwardIncrementMs(seekMs)
            .build()
        exo.repeatMode = if (repeatLoop) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
        exo.addListener(object : Player.Listener {
            override fun onVideoSizeChanged(videoSize: androidx.media3.common.VideoSize) {
                if (videoSize.width > 0 && videoSize.height > 0) {
                    lastVideoWidth = videoSize.width
                    lastVideoHeight = videoSize.height
                    updatePlayerContainerAspectRatio(videoSize.width, videoSize.height)
                }
            }
            override fun onIsPlayingChanged(isPlaying: Boolean) { syncPlayPauseIcon() }
            override fun onPlaybackStateChanged(playbackState: Int) {
                if (playbackState == Player.STATE_ENDED) {
                    if (sleepEndOfVideo) {
                        sleepEndOfVideo = false; sleepLabel = "OFF"
                        Toast.makeText(this@WatchActivity, "スリープタイマーで停止しました", Toast.LENGTH_SHORT).show()
                        return
                    }
                    if (prefs.autoPlayNext && !repeatLoop) {
                        nextVideoCandidate?.let { (nid, ntitle) ->
                            if (!isDestroyed && !isFinishing) startNextCountdown(nid, ntitle)
                        }
                    }
                }
            }
        })
        player = exo
        binding.watchPlayerView.player = exo
        if (parked == null) {
            val offlineMeta = MediaMetadata.Builder()
                .setTitle(currentTitle)
                .setArtist(currentUploader.ifBlank { "StreamCast (オフライン)" })
                .apply { if (thumbFile.exists()) setArtworkUri(Uri.fromFile(thumbFile)) }
                .build()
            exo.setMediaItem(MediaItem.Builder().setUri(Uri.fromFile(localFile)).setMediaMetadata(offlineMeta).build())
            exo.prepare()
            val localPos = prefs.getLocalProgressMap()[videoId]?.first ?: 0.0
            if (localPos > 3.0 && (currentDurationSec <= 0 || localPos < currentDurationSec - 15.0)) {
                exo.seekTo((localPos * 1000).toLong())
            }
            exo.playbackParameters = PlaybackParameters(currentSpeed)
            exo.play()
        } else {
            val vs = exo.videoSize
            if (vs.width > 0 && vs.height > 0) {
                lastVideoWidth = vs.width
                lastVideoHeight = vs.height
                updatePlayerContainerAspectRatio(vs.width, vs.height)
            }
            syncPlayPauseIcon()
        }
        attachSystemMediaSession(exo, currentTitle, currentUploader.ifBlank { "StreamCast (オフライン)" }, currentThumbUrl, localThumbFile = thumbFile)

        if (BackgroundAudioService.currentState.active) BackgroundAudioService.stop(this)
        startProgressTicker()

        // オンライン接続があればコメントも通常のページ同様に読み込む
        if (netMonitor?.currentState()?.networkType != "offline") {
            loadComments(videoId)
        } else {
            commentsAdapter.submit(emptyList())
        }
    }

    @OptIn(UnstableApi::class)
    private fun loadVideo(videoId: String, hintTitle: String) {
        cancelNextCountdown()
        currentVideoId = videoId
        currentTitle = hintTitle
        streamErrorRecoveryCount = 0
        isRecoveringStreamError = false
        chapters = emptyList()
        specialChapters = emptyList()
        binding.tvWatchTitle.text = hintTitle.ifBlank { "読み込み中..." }
        binding.btnWatchSkipIntro.visibility = View.GONE
        binding.hsvWatchChapters.visibility = View.GONE
        updateOfflineBtnLabel()

        lifecycleScope.launch {
            val bundle = api.getPlaybackBundle(videoId)
            if (isDestroyed || isFinishing) return@launch
            if (bundle == null) {
                Toast.makeText(this@WatchActivity, "動画の読み込みに失敗しました", Toast.LENGTH_SHORT).show()
                return@launch
            }
            if (bundle.optBoolean("requirePassword", false)) {
                Toast.makeText(this@WatchActivity, "この動画はパスワードで保護されています", Toast.LENGTH_LONG).show()
                finish()
                return@launch
            }

            val v = bundle.optJSONObject("video")
            val pb = bundle.optJSONObject("playback")
            if (v == null || pb == null) return@launch

            currentTitle = v.optString("title", hintTitle)
            currentUploader = v.optString("uploaderName", "")
            currentUploaderId = StreamCastApi.safeStr(v, "uploaderId", StreamCastApi.safeStr(v, "user_id"))
            currentThumbUrl = v.optString("thumbnailUrl", "")
            currentDurationSec = v.optDouble("duration", 0.0)
            val views = v.optLong("views", 0L)
            val desc = v.optString("description", "").trim()

            binding.tvWatchTitle.text = currentTitle
            binding.tvWatchNetCap.text = "$currentTitle · ${currentPolicy.displayBadge()}"
            binding.tvWatchMeta.text = listOfNotNull(
                currentUploader.takeIf { it.isNotBlank() },
                FormatUtils.views(views),
                FormatUtils.duration(currentDurationSec).takeIf { currentDurationSec > 0 }
            ).joinToString(" · ")

            if (desc.isNotBlank()) {
                val hasLegacyAi = desc.contains("AI によって自動生成されました") || desc.contains("--- AI による自動要約 ---")
                val cleanDesc = desc
                    .replace(Regex("(?m)^\\s*---\\s*AI\\s*による自動要約\\s*---\\s*$"), "")
                    .replace(Regex("(?m)^\\s*※この要約(?:・チャプター)?は\\s*AI\\s*によって自動生成されました。\\s*$"), "")
                    .replace(Regex("(?m)^\\s*チャプター:\\s*(?:\\n\\s*)+(?=\\d{1,2}:\\d{2}|$)"), "")
                    .replace(Regex("\\n{3,}"), "\n\n")
                    .trim()
                val hasAiNote = v.optInt("ai_generated", 0) == 1 || hasLegacyAi
                binding.boxDescription.visibility = if (cleanDesc.isNotBlank() || hasAiNote) View.VISIBLE else View.GONE
                binding.tvWatchAiNote.visibility = if (hasAiNote) View.VISIBLE else View.GONE
                ExternalLinkActivity.applyLinkifiedText(binding.tvWatchDesc, cleanDesc, prefs.serverUrl) {
                    descExpanded = !descExpanded
                    binding.tvWatchDesc.maxLines = if (descExpanded) 40 else 3
                }
            } else {
                binding.boxDescription.visibility = View.GONE
                binding.tvWatchAiNote.visibility = View.GONE
            }

            // チャプター一覧 + 概要欄タイムスタンプ自動解析マージ + OP/EDスキップ区間
            val chList = mutableListOf<ChapterEntry>()
            val chArr = bundle.optJSONArray("chapters")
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
            val mergedAll = mergeWithDescriptionChapters(chList, desc, currentDurationSec)
            specialChapters = mergedAll.filter { isOpEdChapter(it) && it.endSec > it.startSec + 5.0 && (it.endSec - it.startSec) <= 240.0 }
            chapters = mergedAll.filter { !isOpEdChapter(it) }
            renderChapterChips()

            // StreamGuard 認証済みヘッダー構築
            val hlsUrl = pb.optString("hlsMasterUrl", "")
            currentStreamSid = pb.optString("streamSid", "").ifBlank {
                Uri.parse(hlsUrl).getQueryParameter("st")?.substringBefore('.').orEmpty()
            }
            val headersObj = pb.optJSONObject("headers")
            val headerMap = mutableMapOf<String, String>()
            headerMap["X-SC-Client"] = "native_app"
            headerMap["User-Agent"] = StreamCastApi.ANDROID_UA
            headersObj?.keys()?.forEach { k -> headerMap[k] = headersObj.optString(k) }
            currentStreamHeaders = headerMap

            // フレーム同期カスタム字幕トラック読込
            val subItems = mutableListOf<SubtitleTrackItem>()
            val subs = bundle.optJSONArray("subtitles")
            if (subs != null) {
                for (i in 0 until subs.length()) {
                    val s = subs.optJSONObject(i) ?: continue
                    val u = s.optString("url", "")
                    if (u.isNotBlank()) {
                        val fn = StreamCastApi.safeStr(s, "filename", u.substringAfterLast('/').substringBefore('?'))
                        subItems.add(SubtitleTrackItem(s.optString("label", s.optString("lang", "字幕")), s.optString("lang", "ja"), fn, u))
                    }
                }
            }
            subEngine.setTracks(subItems)
            if (subItems.isNotEmpty() && prefs.defaultSubtitlesEnabled) {
                subEngine.selectTrack(0, headerMap)
            }
            updateAdminAiToolsVisibility()

            val okFactory = OkHttpDataSource.Factory(api.streamHttpClient)
                .setUserAgent(StreamCastApi.ANDROID_UA)
                .setDefaultRequestProperties(headerMap)
            val dsFactory = DefaultDataSource.Factory(this@WatchActivity, okFactory)
            val sourceFactory = DefaultMediaSourceFactory(dsFactory)

            val nextObj = bundle.optJSONObject("nextEpisode")
            nextVideoCandidate = if (nextObj != null && nextObj.optString("id").isNotBlank()) {
                nextObj.optString("id") to nextObj.optString("title", "")
            } else null

            val parked = reusedParkedPlayer
            reusedParkedPlayer = null

            loudnessEnhancer?.release()
            loudnessEnhancer = null
            releaseSystemMediaSession()
            if (parked == null) {
                player?.release()
                playerMediaReadyOnce = false
            }

            val seekMs = prefs.seekIncrementSec.coerceIn(5, 30) * 1000L
            val loadControl = if (prefs.lowBandwidthFastStart) {
                DefaultLoadControl.Builder().setBufferDurationsMs(15000, 45000, 1000, 2000).build()
            } else DefaultLoadControl()
            val audioAttrs = AudioAttributes.Builder()
                .setUsage(C.USAGE_MEDIA)
                .setContentType(C.AUDIO_CONTENT_TYPE_MOVIE)
                .build()

            val exo = parked ?: ExoPlayer.Builder(this@WatchActivity)
                .setAudioAttributes(audioAttrs, true)
                .setHandleAudioBecomingNoisy(true)
                .setSeekBackIncrementMs(seekMs)
                .setSeekForwardIncrementMs(seekMs)
                .setLoadControl(loadControl)
                .build()
            exo.repeatMode = if (repeatLoop) Player.REPEAT_MODE_ONE else Player.REPEAT_MODE_OFF
            exo.addListener(object : Player.Listener {
                override fun onVideoSizeChanged(videoSize: androidx.media3.common.VideoSize) {
                    if (videoSize.width > 0 && videoSize.height > 0) {
                        lastVideoWidth = videoSize.width
                        lastVideoHeight = videoSize.height
                        updatePlayerContainerAspectRatio(videoSize.width, videoSize.height)
                    }
                }
                override fun onIsPlayingChanged(isPlaying: Boolean) {
                    syncPlayPauseIcon()
                }
                override fun onPlayWhenReadyChanged(playWhenReady: Boolean, reason: Int) {
                    syncPlayPauseIcon()
                    // バッファリング中の瞬間的な isPlaying=false でループしないよう playWhenReady の実変更のみ送信
                    if (!applyingPartySync && watchPartyClient?.isHost == true) {
                        broadcastPartySyncIfHost(if (playWhenReady) "play" else "pause", force = true)
                    }
                }
                override fun onPlayerError(error: androidx.media3.common.PlaybackException) {
                    val httpCode = findHttpStatusCode(error)
                    val isRecoverableHttp = error.errorCode == androidx.media3.common.PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS ||
                        error.errorCode == androidx.media3.common.PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED ||
                        error.errorCode == androidx.media3.common.PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT ||
                        error.errorCode == androidx.media3.common.PlaybackException.ERROR_CODE_IO_UNSPECIFIED
                    if (!isOfflineMode && isRecoverableHttp && streamErrorRecoveryCount < 2 && !isRecoveringStreamError && !isDestroyed && !isFinishing) {
                        streamErrorRecoveryCount++
                        val resumeMs = exo.currentPosition.coerceAtLeast(0L)
                        val shouldPlay = exo.playWhenReady
                        recoverFromStreamError(resumeMs, shouldPlay, httpCode, error.errorCodeName)
                        return
                    }
                    val statusTag = if (httpCode > 0) " HTTP=$httpCode" else ""
                    com.streamcast.app.diag.AppDiagReporter.reportAsync(
                        this@WatchActivity,
                        "error",
                        "ExoPlayer error (${error.errorCodeName}$statusTag) video=$currentVideoId: ${error.message ?: ""}"
                    )
                    if (!isDestroyed && !isFinishing) {
                        Toast.makeText(this@WatchActivity, "再生エラー: ${error.errorCodeName}$statusTag", Toast.LENGTH_SHORT).show()
                    }
                }
                override fun onPlaybackStateChanged(playbackState: Int) {
                    if (playbackState == Player.STATE_READY) {
                        playerMediaReadyOnce = true
                        isRecoveringStreamError = false
                        val pending = pendingPartySync
                        if (pending != null && watchPartyClient?.isHost != true) {
                            pendingPartySync = null
                            applyIncomingPartySync(pending)
                        }
                    } else if (playbackState == Player.STATE_ENDED) {
                        if (sleepEndOfVideo) {
                            sleepEndOfVideo = false; sleepLabel = "OFF"
                            Toast.makeText(this@WatchActivity, "スリープタイマーで停止しました", Toast.LENGTH_SHORT).show()
                            return
                        }
                        if (prefs.autoPlayNext && !repeatLoop && !isPartyGuestLocked()) {
                            nextVideoCandidate?.let { (nid, ntitle) ->
                                if (!isDestroyed && !isFinishing) startNextCountdown(nid, ntitle)
                            }
                        }
                    }
                }
            })
            player = exo
            binding.watchPlayerView.player = exo

            if (parked == null) {
                val itemMeta = MediaMetadata.Builder()
                    .setTitle(currentTitle.ifBlank { "StreamCast" })
                    .setArtist(currentUploader.ifBlank { "StreamCast" })
                    .apply { if (currentThumbUrl.isNotBlank()) setArtworkUri(Uri.parse(currentThumbUrl)) }
                    .build()
                exo.setMediaSource(sourceFactory.createMediaSource(MediaItem.Builder().setUri(Uri.parse(hlsUrl)).setMediaMetadata(itemMeta).build()))
                exo.prepare()
                val resumeSec = bundle.optDouble("resumePositionSec", 0.0)
                val seekSec = if (initialStartSec > 0.0) initialStartSec else if (resumeSec > 3.0) resumeSec else 0.0
                initialStartSec = 0.0
                if (partyRoomId.isBlank() && seekSec > 0.0) {
                    exo.seekTo((seekSec * 1000).toLong())
                }
                exo.playbackParameters = PlaybackParameters(currentSpeed)
                applyQualityCapToPlayer()
                // パーティー参加時は初期同期(party_welcome)で再生/シークを確定させるため無駄な初期シーク競合を防ぐ
                if (partyRoomId.isBlank() || watchPartyClient?.isHost == true) {
                    exo.play()
                }
            } else {
                playerMediaReadyOnce = true
                val vs = exo.videoSize
                if (vs.width > 0 && vs.height > 0) {
                    lastVideoWidth = vs.width
                    lastVideoHeight = vs.height
                    updatePlayerContainerAspectRatio(vs.width, vs.height)
                }
                syncPlayPauseIcon()
            }
            attachSystemMediaSession(exo, currentTitle.ifBlank { "StreamCast" }, currentUploader.ifBlank { "StreamCast" }, currentThumbUrl)

            if (partyRoomId.isNotBlank()) {
                WatchPartySessionManager.joinOrReuse(
                    prefs = prefs,
                    deviceLabel = if (prefs.isTablet()) "タブレット" else "スマホ",
                    targetRoomId = partyRoomId,
                    targetVideoId = currentVideoId,
                    targetVideoTitle = currentTitle,
                    playing = exo.playWhenReady,
                    currentTimeSec = (exo.currentPosition.coerceAtLeast(0L)) / 1000.0,
                    playbackRate = currentSpeed,
                    streamSid = currentStreamSid
                )
                updatePartyGuestLockUi()
                updateWatchPartyBannerUi()
            }

            if (BackgroundAudioService.currentState.active) BackgroundAudioService.stop(this@WatchActivity)

            startProgressTicker()
            loadComments(videoId)
            loadRelated(videoId)
        }
    }

    private var lastHighlightedChapterIdx: Int = -2

    private fun isOpEdChapter(ch: ChapterEntry): Boolean {
        val k = ch.kind.trim().lowercase()
        if (k in listOf("op", "intro", "ed", "outro")) return true
        val t = ch.title.trim()
        if (t.isEmpty()) return false
        if (Regex("^(?:オープニング|エンディング|イントロ|アウトロ|主題歌|opテーマ|edテーマ|次回予告)(?:[\\s・\\-:：(（\\[【].*)?$", RegexOption.IGNORE_CASE).containsMatchIn(t)) return true
        if (Regex("(?:オープニング|エンディング)(?:テーマ|曲|映像)?\\s*(?:[\\(（\\[【]?(?:op|ed)[\\)）\\]】]?)?$", RegexOption.IGNORE_CASE).containsMatchIn(t)) return true
        if (Regex("^(?:[\\(（\\[【]?(?:op|ed|opening|ending|intro|outro)[\\)）\\]】]?)(?:[\\s\\-–—:：・]+(?:theme|song|credits?|sequence|title|オープニング|エンディング)?)?$", RegexOption.IGNORE_CASE).containsMatchIn(t)) return true
        return false
    }

    private fun parseDescriptionChapters(description: String, durationSec: Double): List<ChapterEntry> {
        if (description.isBlank()) return emptyList()
        val timeRe = Regex("(?:^|[\\s\\[\\(（【・•\\-])(\\d{1,2}):([0-5]\\d)(?::([0-5]\\d))?(?=[\\s\\]\\)）】\\-–—:|：・]|$)")
        val raw = mutableListOf<ChapterEntry>()
        for (line in description.lines()) {
            val trimmed = line.trim()
            if (trimmed.isBlank()) continue
            val m = timeRe.find(trimmed) ?: continue
            val g1 = m.groupValues[1].toIntOrNull() ?: continue
            val g2 = m.groupValues[2].toIntOrNull() ?: continue
            val g3 = m.groupValues[3].toIntOrNull()
            val sec = if (g3 != null) (g1 * 3600 + g2 * 60 + g3).toDouble() else (g1 * 60 + g2).toDouble()
            if (sec < 0.0 || (durationSec > 0.0 && sec >= durationSec - 1.0)) continue
            val tok = if (g3 != null) "${m.groupValues[1]}:${m.groupValues[2]}:${m.groupValues[3]}" else "${m.groupValues[1]}:${m.groupValues[2]}"
            val title = trimmed
                .replace(Regex("[\\[\\(（【]?${Regex.escape(tok)}[\\]\\)）】]?"), "")
                .trimStart(' ', '-', '–', '—', ':', '|', '：', '・', '•', '\t')
                .trimEnd(' ', '-', '–', '—', ':', '|', '：', '・', '•', '\t')
                .ifBlank { "チャプター ${raw.size + 1}" }
                .take(120)
            raw.add(ChapterEntry(title = title, startSec = sec, endSec = 0.0, kind = "chapter"))
        }
        return raw.sortedBy { it.startSec }
    }

    private fun mergeWithDescriptionChapters(baseList: List<ChapterEntry>, description: String, durationSec: Double): List<ChapterEntry> {
        val merged = baseList.toMutableList()
        for (dc in parseDescriptionChapters(description, durationSec)) {
            if (merged.none { kotlin.math.abs(it.startSec - dc.startSec) < 2.0 }) {
                merged.add(dc)
            }
        }
        merged.sortBy { it.startSec }
        return merged.mapIndexed { idx, ch ->
            val nextEnd = if (ch.endSec > ch.startSec) ch.endSec
            else if (idx + 1 < merged.size) merged[idx + 1].startSec
            else durationSec.coerceAtLeast(ch.startSec)
            ch.copy(endSec = nextEnd)
        }
    }

    private fun showChaptersListDialog() {
        if (chapters.isEmpty()) return
        val curSec = (player?.currentPosition ?: 0L) / 1000.0
        val activeIdx = chapters.indexOfLast { curSec >= it.startSec }
        val labels = chapters.mapIndexed { i, ch ->
            val mark = if (i == activeIdx) "▶ " else "    "
            "$mark${FormatUtils.duration(ch.startSec)}  ${ch.title}"
        }.toTypedArray()
        AlertDialog.Builder(this)
            .setTitle("チャプター一覧 (${chapters.size})")
            .setItems(labels) { _, which ->
                if (isPartyGuestLocked()) {
                    showGestureFeedback("同時視聴中: チャプター移動はホストのみ可能です")
                    return@setItems
                }
                val ch = chapters[which]
                player?.seekTo((ch.startSec * 1000).toLong())
                player?.play()
                broadcastPartySyncIfHost("seek", force = true, overridePosSec = ch.startSec)
                showGestureFeedback("${FormatUtils.duration(ch.startSec)} ${ch.title}")
            }
            .setNegativeButton("閉じる", null)
            .show()
    }

    private fun renderChapterChips() {
        binding.cgWatchChapters.removeAllViews()
        lastHighlightedChapterIdx = -2
        if (chapters.isEmpty()) {
            binding.hsvWatchChapters.visibility = View.GONE
            binding.tvHudChapter.setOnClickListener(null)
            renderSidebarChaptersList()
            updateSidebarTabsUi()
            return
        }
        binding.hsvWatchChapters.visibility = View.VISIBLE
        binding.tvHudChapter.setOnClickListener { showChaptersListDialog() }

        // 先頭に一覧モーダルを開くチャプターピルを配置（長尺動画でも素早く一覧ジャンプ可能）
        val listChip = Chip(this).apply {
            text = "一覧 (${chapters.size})"
            setChipBackgroundColorResource(R.color.sc_accent)
            setTextColor(0xFF060B14.toInt())
            textSize = 11f
            setOnClickListener { showChaptersListDialog() }
        }
        binding.cgWatchChapters.addView(listChip)

        chapters.forEachIndexed { idx, ch ->
            val chip = Chip(this).apply {
                tag = idx
                text = "${FormatUtils.duration(ch.startSec)} ${ch.title}"
                setChipBackgroundColorResource(R.color.sc_surface)
                setTextColor(0xFFE2E8F0.toInt())
                textSize = 11f
                setOnClickListener {
                    if (isPartyGuestLocked()) {
                        showGestureFeedback("同時視聴中: チャプター移動はホストのみ可能です")
                        return@setOnClickListener
                    }
                    player?.seekTo((ch.startSec * 1000).toLong())
                    player?.play()
                    broadcastPartySyncIfHost("seek", force = true, overridePosSec = ch.startSec)
                }
            }
            binding.cgWatchChapters.addView(chip)
        }
        renderSidebarChaptersList()
        updateSidebarTabsUi()
    }

    private fun renderSidebarChaptersList() {
        val list = binding.watchSidebarChaptersList
        list.removeAllViews()
        if (chapters.isEmpty()) return
        chapters.forEachIndexed { idx, ch ->
            val row = LinearLayout(this).apply {
                tag = idx
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(10), dp(9), dp(10), dp(9))
                background = getDrawable(R.drawable.bg_action_chip)
                layoutParams = LinearLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    ViewGroup.LayoutParams.WRAP_CONTENT
                ).apply { bottomMargin = dp(6) }
                setOnClickListener {
                    if (isPartyGuestLocked()) {
                        showGestureFeedback("同時視聴中: チャプター移動はホストのみ可能です")
                        return@setOnClickListener
                    }
                    player?.seekTo((ch.startSec * 1000).toLong())
                    player?.play()
                    broadcastPartySyncIfHost("seek", force = true, overridePosSec = ch.startSec)
                    showGestureFeedback("${FormatUtils.duration(ch.startSec)} ${ch.title}")
                }
            }
            val tvTime = TextView(this).apply {
                text = FormatUtils.duration(ch.startSec)
                setTextColor(0xFF38BDF8.toInt())
                textSize = 11.5f
                typeface = Typeface.MONOSPACE
                setPadding(0, 0, dp(10), 0)
            }
            val tvTitle = TextView(this).apply {
                text = ch.title
                setTextColor(0xFFE2E8F0.toInt())
                textSize = 12.5f
                maxLines = 2
                ellipsize = TextUtils.TruncateAt.END
                layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
            }
            row.addView(tvTime)
            row.addView(tvTitle)
            list.addView(row)
        }
    }

    private fun selectSidebarTab(tab: String) {
        sidebarActiveTab = if (tab == "chapters" && chapters.isNotEmpty()) "chapters" else "related"
        updateSidebarTabsUi()
    }

    private fun updateSidebarTabsUi() {
        val hasChapters = chapters.isNotEmpty()
        binding.btnSidebarTabChapters.visibility = if (hasChapters) View.VISIBLE else View.GONE
        if (hasChapters) {
            binding.btnSidebarTabChapters.text = "チャプター (${chapters.size})"
        }
        if (!hasChapters && sidebarActiveTab == "chapters") {
            sidebarActiveTab = "related"
        }
        val relActive = sidebarActiveTab != "chapters"
        binding.btnSidebarTabRelated.setBackgroundResource(if (relActive) R.drawable.bg_play_pill else R.drawable.bg_action_chip)
        binding.btnSidebarTabRelated.setTextColor(if (relActive) 0xFF080C14.toInt() else 0xFFCBD5E1.toInt())
        binding.btnSidebarTabChapters.setBackgroundResource(if (!relActive) R.drawable.bg_play_pill else R.drawable.bg_action_chip)
        binding.btnSidebarTabChapters.setTextColor(if (!relActive) 0xFF080C14.toInt() else 0xFFCBD5E1.toInt())
        binding.watchSidebarRelatedSlot.visibility = if (relActive) View.VISIBLE else View.GONE
        binding.watchSidebarChaptersList.visibility = if (!relActive) View.VISIBLE else View.GONE
    }

    private fun updateActiveChapterHighlight(posSec: Double) {
        if (chapters.isEmpty()) return
        val activeIdx = chapters.indexOfLast { posSec >= it.startSec }
        if (activeIdx == lastHighlightedChapterIdx) return
        lastHighlightedChapterIdx = activeIdx
        for (i in 0 until binding.cgWatchChapters.childCount) {
            val chip = binding.cgWatchChapters.getChildAt(i) as? Chip ?: continue
            val idx = chip.tag as? Int ?: continue
            val isAct = idx == activeIdx
            chip.setChipBackgroundColorResource(if (isAct) R.color.sc_accent else R.color.sc_surface)
            chip.setTextColor(if (isAct) 0xFF060B14.toInt() else 0xFFE2E8F0.toInt())
        }
        for (i in 0 until binding.watchSidebarChaptersList.childCount) {
            val row = binding.watchSidebarChaptersList.getChildAt(i) as? LinearLayout ?: continue
            val idx = row.tag as? Int ?: continue
            val isAct = idx == activeIdx
            row.setBackgroundResource(if (isAct) R.drawable.bg_play_pill else R.drawable.bg_action_chip)
            val tvTime = row.getChildAt(0) as? TextView
            val tvTitle = row.getChildAt(1) as? TextView
            tvTime?.setTextColor(if (isAct) 0xFF080C14.toInt() else 0xFF38BDF8.toInt())
            tvTitle?.setTextColor(if (isAct) 0xFF080C14.toInt() else 0xFFE2E8F0.toInt())
            tvTitle?.setTypeface(null, if (isAct) Typeface.BOLD else Typeface.NORMAL)
        }
    }

    private fun updateOfflineBtnLabel() {
        val ready = offlineRepo.getVideoFileIfReady(currentVideoId) != null
        binding.tvActOffline.text = if (ready) "保存済み" else "オフライン保存"
    }

    private fun currentUserIdAndRole(): Pair<Long, String> {
        val raw = prefs.cachedUserJson
        if (raw.isBlank()) return 0L to ""
        return try {
            val u = JSONObject(raw)
            val uid = u.optLong("id", u.optLong("userId", 0L))
            val role = u.optString("role", "")
            uid to role
        } catch (_: Exception) {
            0L to ""
        }
    }

    private fun setReplyTarget(threadRootId: Long, targetCommentId: Long, authorName: String, isNestedReply: Boolean) {
        replyParentId = threadRootId
        replyToCommentId = targetCommentId
        binding.tvReplyTarget.text = "@$authorName に返信中"
        binding.boxReplyTarget.visibility = View.VISIBLE
        if (isNestedReply && authorName.isNotBlank()) {
            val prefix = "@$authorName "
            val cur = binding.etCommentInput.text?.toString() ?: ""
            if (!cur.startsWith(prefix)) {
                val cleaned = cur.replace(Regex("^@\\S+\\s+"), "")
                binding.etCommentInput.setText(prefix + cleaned)
                binding.etCommentInput.setSelection(binding.etCommentInput.text.length)
            }
        }
        binding.etCommentInput.requestFocus()
    }

    private fun clearReplyTarget() {
        replyParentId = 0L
        replyToCommentId = 0L
        binding.boxReplyTarget.visibility = View.GONE
        binding.tvReplyTarget.text = ""
    }

    private fun loadComments(videoId: String) {
        lifecycleScope.launch {
            val arr = api.getComments(videoId)
            val all = mutableListOf<CommentItem>()
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                all.add(
                    CommentItem(
                        id = o.optLong("id", 0L),
                        username = o.optString("user_display_name", o.optString("username", "ユーザー")),
                        content = o.optString("content", ""),
                        createdAt = o.optString("created_at", "").take(16),
                        likesCount = o.optInt("likes_count", 0),
                        isPinned = o.optInt("is_pinned", 0) == 1,
                        userIconUrl = "",
                        userId = o.optLong("user_id", 0L),
                        parentId = o.optLong("parent_id", 0L)
                    )
                )
            }
            val topLevel = all.filter { it.parentId <= 0L }
            val repliesMap = all.filter { it.parentId > 0L }.groupBy { it.parentId }
            val ordered = mutableListOf<CommentItem>()
            for (t in topLevel) {
                ordered.add(t)
                repliesMap[t.id]?.forEach { ordered.add(it) }
            }
            // 親が削除済みの孤立返信があれば末尾へ
            val addedIds = ordered.map { it.id }.toHashSet()
            all.filter { it.id !in addedIds }.forEach { ordered.add(it) }

            binding.tvCommentsHeader.text = "コメント (${all.size})"
            commentsAdapter.submit(ordered)
        }
    }

    private fun loadRelated(videoId: String) {
        lifecycleScope.launch {
            val arr = api.getRecommendations(videoId)
            val list = mutableListOf<VideoCardItem>()
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val id = o.optString("id", "")
                if (id.isBlank() || id == videoId) continue
                list.add(
                    VideoCardItem(
                        id = id,
                        title = o.optString("title", "無題"),
                        thumbnailUrl = api.resolveImageUrl(id, o.optString("thumbnailUrl", o.optString("thumbnail", ""))),
                        durationSec = o.optDouble("duration", 0.0),
                        views = o.optLong("views", 0L),
                        uploaderName = o.optString("uploaderName", o.optString("uploader_name", ""))
                    )
                )
            }
            relatedAdapter.submit(list)
        }
    }

    private fun applyQualityCapToPlayer() {
        val exo = player ?: return
        val maxH = if (manualQualityCap >= 0) manualQualityCap else currentPolicy.maxQualityHeight
        val b = exo.trackSelectionParameters.buildUpon()
        if (maxH > 0) {
            b.setMaxVideoSize(Int.MAX_VALUE, maxH)
            binding.btnWatchQuality.text = "${maxH}p"
        } else {
            b.clearVideoSizeConstraints()
            binding.btnWatchQuality.text = "自動"
        }
        // ExoPlayer標準字幕はオフにしてフレーム同期カスタム字幕オーバーレイのみ表示
        b.setTrackTypeDisabled(C.TRACK_TYPE_TEXT, true)
        exo.trackSelectionParameters = b.build()
    }

    private fun showQualityDialog() {
        val labels = arrayOf("自動 (通信設定に従う)", "無制限 (最高画質)", "1080p", "720p", "480p", "360p")
        val caps = intArrayOf(-1, 0, 1080, 720, 480, 360)
        AlertDialog.Builder(this)
            .setTitle("画質上限")
            .setItems(labels) { _, which ->
                manualQualityCap = caps[which]
                applyQualityCapToPlayer()
            }
            .show()
    }

    private fun showSpeedDialog() {
        if (isPartyGuestLocked()) {
            showGestureFeedback("同時視聴中: 再生速度はホストのみ変更できます")
            return
        }
        val labels = arrayOf("0.5x", "0.75x", "1.0x (標準)", "1.25x", "1.5x", "1.75x", "2.0x")
        val speeds = floatArrayOf(0.5f, 0.75f, 1.0f, 1.25f, 1.5f, 1.75f, 2.0f)
        AlertDialog.Builder(this)
            .setTitle("再生速度")
            .setItems(labels) { _, which ->
                currentSpeed = speeds[which]
                player?.playbackParameters = PlaybackParameters(currentSpeed)
                binding.btnWatchSpeed.text = "${currentSpeed}x"
                broadcastPartySyncIfHost("rate", force = false)
            }
            .show()
    }

    private fun findHttpStatusCode(err: Throwable?): Int {
        var cur: Throwable? = err
        var depth = 0
        while (cur != null && depth < 8) {
            if (cur is androidx.media3.datasource.HttpDataSource.InvalidResponseCodeException) {
                return cur.responseCode
            }
            cur = cur.cause
            depth++
        }
        return 0
    }

    @OptIn(UnstableApi::class)
    private fun recoverFromStreamError(resumeMs: Long, shouldPlay: Boolean, httpCode: Int, errName: String) {
        isRecoveringStreamError = true
        val vid = currentVideoId
        showGestureFeedback("ストリーム再接続中...")
        lifecycleScope.launch {
            kotlinx.coroutines.delay(if (httpCode == 503 || httpCode == 502 || httpCode == 504) 1200L else 400L)
            if (isDestroyed || isFinishing || currentVideoId != vid) {
                isRecoveringStreamError = false
                return@launch
            }
            val bundle = api.getPlaybackBundle(vid)
            val pb = bundle?.optJSONObject("playback")
            val newHlsUrl = pb?.optString("hlsMasterUrl", "").orEmpty()
            val exo = player
            if (pb == null || newHlsUrl.isBlank() || exo == null) {
                isRecoveringStreamError = false
                com.streamcast.app.diag.AppDiagReporter.reportAsync(
                    this@WatchActivity,
                    "error",
                    "ExoPlayer recovery failed ($errName HTTP=$httpCode) video=$vid"
                )
                Toast.makeText(this@WatchActivity, "再生エラー: $errName", Toast.LENGTH_SHORT).show()
                return@launch
            }
            currentStreamSid = pb.optString("streamSid", "").ifBlank {
                Uri.parse(newHlsUrl).getQueryParameter("st")?.substringBefore('.').orEmpty()
            }
            val headersObj = pb.optJSONObject("headers")
            val headerMap = mutableMapOf<String, String>()
            headerMap["X-SC-Client"] = "native_app"
            headerMap["User-Agent"] = StreamCastApi.ANDROID_UA
            headersObj?.keys()?.forEach { k -> headerMap[k] = headersObj.optString(k) }
            currentStreamHeaders = headerMap

            val okFactory = OkHttpDataSource.Factory(api.streamHttpClient)
                .setUserAgent(StreamCastApi.ANDROID_UA)
                .setDefaultRequestProperties(headerMap)
            val dsFactory = DefaultDataSource.Factory(this@WatchActivity, okFactory)
            val sourceFactory = DefaultMediaSourceFactory(dsFactory)
            val itemMeta = MediaMetadata.Builder()
                .setTitle(currentTitle.ifBlank { "StreamCast" })
                .setArtist(currentUploader.ifBlank { "StreamCast" })
                .apply { if (currentThumbUrl.isNotBlank()) setArtworkUri(Uri.parse(currentThumbUrl)) }
                .build()
            exo.setMediaSource(sourceFactory.createMediaSource(MediaItem.Builder().setUri(Uri.parse(newHlsUrl)).setMediaMetadata(itemMeta).build()))
            exo.prepare()
            if (resumeMs > 1000L) exo.seekTo(resumeMs)
            exo.playbackParameters = PlaybackParameters(currentSpeed)
            applyQualityCapToPlayer()
            exo.playWhenReady = shouldPlay
            isRecoveringStreamError = false
        }
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()
    private fun isTabletScreen(): Boolean = resources.configuration.smallestScreenWidthDp >= 600
    private fun isTabletWideScreen(): Boolean = resources.configuration.screenWidthDp >= 840
    private fun isInPipSafe(): Boolean = Build.VERSION.SDK_INT >= Build.VERSION_CODES.N && isInPictureInPictureMode
    private fun isTabletTwoColumnActive(): Boolean = !isFullscreen && !isInPipSafe() && !tabletTheaterMode && isTabletWideScreen()

    private fun applyResponsiveTabletLayout() {
        val inPip = isInPipSafe()
        val tablet = isTabletScreen()
        val wide = isTabletWideScreen()
        val showHeader = tablet && !isFullscreen && !inPip
        val twoCol = !isFullscreen && !inPip && !tabletTheaterMode && wide

        binding.watchTabletHeader.visibility = if (showHeader) View.VISIBLE else View.GONE
        binding.watchTabletHeaderDivider.visibility = if (showHeader) View.VISIBLE else View.GONE
        binding.btnTabletTheater.visibility = if (showHeader && wide) View.VISIBLE else View.GONE
        if (showHeader && wide) {
            binding.btnTabletTheater.text = if (tabletTheaterMode) "2カラム" else "シアター"
            binding.btnTabletTheater.setBackgroundResource(if (tabletTheaterMode) R.drawable.bg_play_pill else R.drawable.bg_action_chip)
            binding.btnTabletTheater.setTextColor(if (tabletTheaterMode) 0xFF080C14.toInt() else 0xFFCBD5E1.toInt())
        }

        binding.watchMainSplit.orientation = if (twoCol) LinearLayout.HORIZONTAL else LinearLayout.VERTICAL

        val primLp = binding.watchPrimaryCol.layoutParams as LinearLayout.LayoutParams
        if (twoCol) {
            primLp.width = 0
            primLp.height = ViewGroup.LayoutParams.MATCH_PARENT
            primLp.weight = 1f
            binding.watchPrimaryCol.setPadding(0, 0, 0, 0)
        } else {
            primLp.width = ViewGroup.LayoutParams.MATCH_PARENT
            primLp.height = ViewGroup.LayoutParams.MATCH_PARENT
            primLp.weight = 0f
            binding.watchPrimaryCol.setPadding(0, 0, 0, 0)
        }
        binding.watchPrimaryCol.layoutParams = primLp

        // タブレット通常表示ではプレイヤーをスクロール領域内へ配置し、PCブラウザのようにスクロールで自然に流れるようにする
        val shouldScrollWithPage = showHeader
        if (shouldScrollWithPage != isPlayerInScrollSlot) {
            val group = binding.watchPlayerGroup
            (group.parent as? ViewGroup)?.removeView(group)
            val targetSlot = if (shouldScrollWithPage) binding.watchScrollPlayerSlot else binding.watchStickyPlayerSlot
            targetSlot.addView(group)
            isPlayerInScrollSlot = shouldScrollWithPage
        }
        binding.watchScrollPlayerSlot.visibility = if (shouldScrollWithPage) View.VISIBLE else View.GONE
        binding.watchStickyPlayerSlot.visibility = if (shouldScrollWithPage) View.GONE else View.VISIBLE
        val stickyLp = binding.watchStickyPlayerSlot.layoutParams
        stickyLp.height = if (isFullscreen || inPip) ViewGroup.LayoutParams.MATCH_PARENT else ViewGroup.LayoutParams.WRAP_CONTENT
        binding.watchStickyPlayerSlot.layoutParams = stickyLp
        val groupLp = binding.watchPlayerGroup.layoutParams
        groupLp.height = if (isFullscreen || inPip) ViewGroup.LayoutParams.MATCH_PARENT else ViewGroup.LayoutParams.WRAP_CONTENT
        binding.watchPlayerGroup.layoutParams = groupLp

        if (twoCol) {
            binding.watchDetailsInner.setPadding(dp(16), dp(12), dp(12), dp(24))
        } else if (showHeader) {
            binding.watchDetailsInner.setPadding(dp(16), dp(12), dp(16), dp(24))
        } else {
            binding.watchDetailsInner.setPadding(dp(14), dp(14), dp(14), dp(24))
        }

        // タブレット通常表示ではPCブラウザ風にプレイヤー角丸を適用
        if (showHeader) {
            val radiusPx = dp(14).toFloat()
            binding.playerContainer.outlineProvider = object : ViewOutlineProvider() {
                override fun getOutline(view: View, outline: Outline) {
                    outline.setRoundRect(0, 0, view.width, view.height, radiusPx)
                }
            }
            binding.playerContainer.clipToOutline = true
        } else {
            binding.playerContainer.clipToOutline = false
            binding.playerContainer.outlineProvider = ViewOutlineProvider.BACKGROUND
        }

        binding.tvWatchTitle.textSize = if (showHeader) 19f else 17f

        // 右サイドバー幅と表示切替
        binding.watchSidebarCol.visibility = if (twoCol) View.VISIBLE else View.GONE
        if (twoCol) {
            val swDp = resources.configuration.screenWidthDp
            val sidebarWidthDp = when {
                swDp >= 1180 -> 380
                swDp >= 960 -> 352
                else -> 316
            }
            val sideLp = binding.watchSidebarCol.layoutParams as LinearLayout.LayoutParams
            val targetSidePx = dp(sidebarWidthDp)
            if (sideLp.width != targetSidePx) {
                sideLp.width = targetSidePx
                binding.watchSidebarCol.layoutParams = sideLp
            }
        }

        // 関連動画セクションを「左カラム下部 ⇔ 右サイドバー」間で安全にドッキング移動
        if (twoCol != isRelatedInSidebar) {
            val section = binding.watchRelatedSection
            (section.parent as? ViewGroup)?.removeView(section)
            val targetSlot = if (twoCol) binding.watchSidebarRelatedSlot else binding.watchRelatedInlineSlot
            targetSlot.addView(section)
            isRelatedInSidebar = twoCol
        }
        binding.tvRelatedHeader.visibility = if (twoCol) View.GONE else View.VISIBLE

        // タブレット縦向き / シアターモードでは関連動画をPCシアター風2カラムグリッド表示
        val desiredSpan = if (!twoCol && tablet) 2 else 1
        if (desiredSpan != lastRelatedGridSpan) {
            lastRelatedGridSpan = desiredSpan
            binding.rvWatchRelated.layoutManager = if (desiredSpan > 1) {
                GridLayoutManager(this, desiredSpan)
            } else {
                LinearLayoutManager(this)
            }
        }

        updateSidebarTabsUi()
        updatePlayerContainerAspectRatio()
    }

    private fun updatePlayerContainerAspectRatio(videoW: Int = lastVideoWidth, videoH: Int = lastVideoHeight) {
        val lp = binding.playerContainer.layoutParams
        if (isFullscreen || isInPipSafe()) {
            binding.root.setPadding(0, 0, 0, 0)
            lp.height = ViewGroup.LayoutParams.MATCH_PARENT
            binding.playerContainer.layoutParams = lp
            return
        }
        val dm = resources.displayMetrics
        val isPortrait = resources.configuration.orientation == Configuration.ORIENTATION_PORTRAIT
        val twoCol = isTabletTwoColumnActive()
        val estimatedTwoColW = if (twoCol) {
            val swDp = resources.configuration.screenWidthDp
            val sideDp = when {
                swDp >= 1180 -> 380
                swDp >= 960 -> 352
                else -> 316
            }
            (dm.widthPixels - dp(sideDp + 44)).coerceAtLeast(dp(320))
        } else {
            dm.widthPixels
        }
        val rawW = binding.playerContainer.width.takeIf { it > 0 } ?: estimatedTwoColW
        // 全画面解除直後の横幅残存で縦画面の高さが膨らみ黒枠が出るのを完全防止
        val containerW = (if (isPortrait) minOf(rawW, minOf(dm.widthPixels, dm.heightPixels)) else rawW).coerceAtLeast(1)
        val availH = (if (isPortrait) maxOf(dm.widthPixels, dm.heightPixels) else minOf(dm.widthPixels, dm.heightPixels)).coerceAtLeast(1)
        val ratio = if (videoW > 0 && videoH > 0) videoH.toFloat() / videoW.toFloat() else (9f / 16f)
        val targetH = if (isPlayerInScrollSlot) {
            // タブレット通常表示はページごとスクロールするため、16:9 等の横長動画はコンテナ幅に対して厳密なアスペクト比で高さを確保し左右の黒帯を完全に無くす
            if (ratio <= 0.72f) {
                kotlin.math.round(containerW * ratio).toInt().coerceAtLeast(dp(180))
            } else {
                val maxTallH = (availH * 0.75f).toInt().coerceAtLeast(dp(240))
                kotlin.math.round(containerW * ratio).toInt().coerceIn(dp(180), maxTallH)
            }
        } else {
            // スマホ固定プレイヤー時は画面比率上限を保ちつつ安全に算出
            val maxRatio = if (isPortrait) 0.54f else 0.62f
            val maxH = (availH * maxRatio).toInt().coerceAtLeast(dp(180))
            val minH = (containerW * (9f / 21f)).toInt()
                .coerceAtLeast(dp(150))
                .coerceAtMost(maxH)
            kotlin.math.round(containerW * ratio).toInt().coerceIn(minH, maxH)
        }
        if (lp.height != targetH) {
            lp.height = targetH
            binding.playerContainer.layoutParams = lp
        }
    }

    override fun onConfigurationChanged(newConfig: Configuration) {
        super.onConfigurationChanged(newConfig)
        lastContainerWidthForAspect = 0
        applyResponsiveTabletLayout()
        binding.playerContainer.post { updatePlayerContainerAspectRatio() }
        binding.playerContainer.postDelayed({
            if (!isDestroyed && !isFinishing) updatePlayerContainerAspectRatio()
        }, 160L)
    }

    private fun toggleFullscreen() {
        isFullscreen = !isFullscreen
        val insets = WindowCompat.getInsetsController(window, window.decorView)
        if (isFullscreen) {
            requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            binding.watchDetailsScroll.visibility = View.GONE
            binding.watchPartyBanner.visibility = View.GONE
            applyResponsiveTabletLayout()
            insets.hide(WindowInsetsCompat.Type.systemBars())
            insets.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
        } else {
            requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            binding.watchDetailsScroll.visibility = View.VISIBLE
            updateWatchPartyBannerUi()
            insets.show(WindowInsetsCompat.Type.systemBars())
            binding.root.requestApplyInsets()
            lastContainerWidthForAspect = 0
            applyResponsiveTabletLayout()
            binding.playerContainer.post { updatePlayerContainerAspectRatio() }
            binding.playerContainer.postDelayed({
                if (!isDestroyed && !isFinishing) updatePlayerContainerAspectRatio()
            }, 180L)
            binding.playerContainer.postDelayed({
                if (!isDestroyed && !isFinishing) updatePlayerContainerAspectRatio()
            }, 420L)
        }
    }

    @OptIn(UnstableApi::class)
    private fun startProgressTicker() {
        tickJob?.cancel()
        tickJob = lifecycleScope.launch {
            var tick = 0
            while (isActive) {
                delay(120)
                val exo = player ?: continue
                val curMs = exo.currentPosition.coerceAtLeast(0L)
                val durMs = exo.duration.coerceAtLeast(0L)
                val posSec = curMs / 1000.0
                val durSec = durMs / 1000.0

                // フレーム同期カスタム字幕更新 (約8fps高精度同期)
                subEngine.renderAt(posSec, binding.tvCustomSubtitle, binding.playerContainer.height)

                if (!isSeekingUser && durMs > 0) {
                    binding.sbWatchSeek.progress = ((curMs * 1000L) / durMs).toInt().coerceIn(0, 1000)
                    binding.tvHudTime.text = "${FormatUtils.duration(posSec)} / ${FormatUtils.duration(durSec)}"
                }

                tick++
                if (tick % 8 == 0) {
                    // スリープタイマー確認
                    if (sleepEndAtMs > 0L && System.currentTimeMillis() >= sleepEndAtMs) {
                        sleepEndAtMs = 0L; sleepLabel = "OFF"
                        exo.pause()
                        Toast.makeText(this@WatchActivity, "スリープタイマーで一時停止しました", Toast.LENGTH_SHORT).show()
                    }
                    // 現在チャプター名表示 + アクティブチップ強調
                    val curCh = chapters.lastOrNull { posSec >= it.startSec }
                    binding.tvHudChapter.text = if (curCh != null) "▸ ${curCh.title}" else ""
                    updateActiveChapterHighlight(posSec)

                    // OP / ED スキップ判定 (Watch Party ゲスト時は非表示＆自動スキップ禁止)
                    val hit = if (isPartyGuestLocked()) null else specialChapters.firstOrNull { posSec >= it.startSec && posSec <= it.endSec - 1.5 }
                    if (hit != null) {
                        activeSkipEndSec = hit.endSec
                        val isEd = hit.kind.lowercase() in listOf("ed", "outro")
                        binding.btnWatchSkipIntro.text = if (isEd) "EDをスキップ" else "OPをスキップ"
                        if (prefs.autoSkipIntro) {
                            exo.seekTo((hit.endSec * 1000).toLong())
                            broadcastPartySyncIfHost("seek", force = true, overridePosSec = hit.endSec)
                            binding.btnWatchSkipIntro.visibility = View.GONE
                        } else {
                            binding.btnWatchSkipIntro.visibility = View.VISIBLE
                        }
                    } else {
                        binding.btnWatchSkipIntro.visibility = View.GONE
                    }

                    // Stats for Nerds 更新
                    if (statsVisible) {
                        val vf = exo.videoFormat
                        val res = if (vf != null) "${vf.width}x${vf.height}" else "--"
                        val bufSec = ((exo.bufferedPosition - exo.currentPosition).coerceAtLeast(0L)) / 1000.0
                        binding.tvStatsOverlay.text = "ID: $currentVideoId\nRes: $res  Spd: ${currentSpeed}x\nBuf: ${String.format("%.1fs", bufSec)}  Boost: ${arrayOf("OFF", "弱", "強")[dialogueBoostLevel]}"
                    }
                }
                if (tick % 40 == 0 && exo.isPlaying && posSec > 3.0) {
                    prefs.saveLocalProgress(currentVideoId, posSec, durSec)
                    if (!isOfflineMode) api.sendHeartbeat(currentVideoId, posSec, durSec)
                }
                // Watch Party 定期タイミング同期 (Windows と同等: ホスト定期心拍 + ゲスト定期ドリフト補正＆再同期)
                if (partyRoomId.isNotBlank() && watchPartyClient?.isJoined() == true) {
                    if (tick % 40 == 0) {
                        if (watchPartyClient?.isHost == true) {
                            broadcastPartySyncIfHost("heartbeat", force = false)
                        } else if (!applyingPartySync && playerMediaReadyOnce && exo.playbackState == Player.STATE_READY) {
                            val latest = WatchPartySessionManager.latestSync
                            if (latest != null && (latest.videoId.isBlank() || latest.videoId == currentVideoId)) {
                                applyIncomingPartySync(latest.copy(force = false, reason = "periodic_clock"))
                            }
                        }
                    }
                    if (tick % 100 == 0 && watchPartyClient?.isHost != true) {
                        watchPartyClient?.requestSync()
                    }
                }
            }
        }
    }

    override fun onUserLeaveHint() {
        super.onUserLeaveHint()
        if (handedOffToBgAudio) return
        val exo = player ?: return
        if (exo.isPlaying) {
            if (prefs.autoBackgroundAudio) {
                val posSec = exo.currentPosition / 1000.0
                exo.pause()
                BackgroundAudioService.startAudio(
                    context = this,
                    videoId = currentVideoId,
                    title = currentTitle.ifBlank { "音声再生" },
                    artist = currentUploader.ifBlank { "StreamCast" },
                    thumbUrl = currentThumbUrl,
                    positionSec = posSec,
                    token = prefs.authToken
                )
            } else if (prefs.pipEnabled && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                try {
                    enterPictureInPictureMode(PictureInPictureParams.Builder().setAspectRatio(Rational(16, 9)).build())
                } catch (_: Exception) {}
            }
        }
    }

    override fun onPictureInPictureModeChanged(isInPictureInPictureMode: Boolean, newConfig: Configuration) {
        super.onPictureInPictureModeChanged(isInPictureInPictureMode, newConfig)
        binding.watchDetailsScroll.visibility = if (isInPictureInPictureMode || isFullscreen) View.GONE else View.VISIBLE
        if (isInPictureInPictureMode) {
            setHudVisible(false)
            binding.root.setPadding(0, 0, 0, 0)
            applyResponsiveTabletLayout()
            binding.playerContainer.layoutParams.height = ViewGroup.LayoutParams.MATCH_PARENT
            binding.playerContainer.requestLayout()
        } else {
            binding.root.requestApplyInsets()
            applyResponsiveTabletLayout()
            binding.playerContainer.post { updatePlayerContainerAspectRatio() }
        }
    }

    override fun onResume() {
        super.onResume()
        netMonitor?.start()
        netMonitor?.emitCurrent()
        updateOfflineBtnLabel()
    }

    override fun onPause() {
        super.onPause()
        netMonitor?.stop()
        val exo = player
        if (isFinishing && !handedOffToBgAudio && exo != null && exo.isPlaying && !prefs.isTvDevice()) {
            // ホーム画面へ戻る際、再生中の ExoPlayer をそのままアプリ内ミニプレイヤーへ引き継ぐ
            handedOffToMiniPlayer = true
            binding.watchPlayerView.player = null
            MiniPlayerHolder.park(
                exo = exo,
                videoId = currentVideoId,
                title = currentTitle.ifBlank { "再生中" },
                uploader = currentUploader,
                thumbUrl = currentThumbUrl,
                durationSec = currentDurationSec,
                isOffline = isOfflineMode,
                partyRoomId = partyRoomId
            )
            return
        }
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.N || !isInPictureInPictureMode) {
            player?.pause()
        }
    }

    override fun onDestroy() {
        // Watch Party セッション自体はホーム画面へ戻っても維持し、リスナーのみ解除する
        WatchPartySessionManager.detachActivityListener(partyActivityListener)
        partyActivityListener = null
        tickJob?.cancel()
        nextCountdownJob?.cancel()
        handler.removeCallbacksAndMessages(null)
        loudnessEnhancer?.release()
        loudnessEnhancer = null
        releaseSystemMediaSession()
        if (!handedOffToMiniPlayer) {
            player?.release()
        }
        player = null
        super.onDestroy()
    }

    @OptIn(UnstableApi::class)
    private fun releaseSystemMediaSession() {
        try { mediaSession?.release() } catch (_: Exception) {}
        mediaSession = null
        try { NotificationManagerCompat.from(this).cancel(WATCH_MEDIA_NOTIF_ID) } catch (_: Exception) {}
    }

    /**
     * ロック画面・通知シェード・Bluetooth 等からシークバー操作＆再生制御できるシステム MediaSession を接続する。
     * Watch Party ゲスト時は OS ロック画面からも操作をブロックし、ホスト時はロック画面シークを即座に全員へ同期する。
     */
    @OptIn(UnstableApi::class)
    private fun attachSystemMediaSession(
        exo: ExoPlayer,
        title: String,
        artist: String,
        thumbUrl: String,
        localThumbFile: java.io.File? = null
    ) {
        releaseSystemMediaSession()
        val wrapped = object : ForwardingPlayer(exo) {
            override fun getAvailableCommands(): Player.Commands {
                val base = super.getAvailableCommands()
                return if (isPartyGuestLocked()) {
                    base.buildUpon()
                        .remove(Player.COMMAND_PLAY_PAUSE)
                        .remove(Player.COMMAND_SEEK_IN_CURRENT_MEDIA_ITEM)
                        .remove(Player.COMMAND_SEEK_BACK)
                        .remove(Player.COMMAND_SEEK_FORWARD)
                        .remove(Player.COMMAND_SET_SPEED_AND_PITCH)
                        .build()
                } else base
            }
            override fun play() {
                if (isPartyGuestLocked()) return
                super.play()
            }
            override fun pause() {
                if (isPartyGuestLocked()) return
                super.pause()
            }
            override fun setPlayWhenReady(playWhenReady: Boolean) {
                if (isPartyGuestLocked()) return
                super.setPlayWhenReady(playWhenReady)
            }
            override fun seekTo(positionMs: Long) {
                if (isPartyGuestLocked()) return
                val clamped = positionMs.coerceAtLeast(0L)
                super.seekTo(clamped)
                broadcastPartySyncIfHost("seek", force = true, overridePosSec = clamped / 1000.0)
            }
            override fun seekTo(mediaItemIndex: Int, positionMs: Long) {
                if (isPartyGuestLocked()) return
                val clamped = positionMs.coerceAtLeast(0L)
                super.seekTo(mediaItemIndex, clamped)
                broadcastPartySyncIfHost("seek", force = true, overridePosSec = clamped / 1000.0)
            }
            override fun seekBack() {
                if (isPartyGuestLocked()) return
                super.seekBack()
                broadcastPartySyncIfHost("seek", force = true, overridePosSec = (currentPosition.coerceAtLeast(0L)) / 1000.0)
            }
            override fun seekForward() {
                if (isPartyGuestLocked()) return
                super.seekForward()
                broadcastPartySyncIfHost("seek", force = true, overridePosSec = (currentPosition.coerceAtLeast(0L)) / 1000.0)
            }
        }
        val openIntent = Intent(this, WatchActivity::class.java).apply {
            putExtra(EXTRA_VIDEO_ID, currentVideoId)
            putExtra(EXTRA_TITLE, title)
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val contentPi = PendingIntent.getActivity(
            this,
            WATCH_MEDIA_NOTIF_ID,
            openIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val session = try {
            MediaSession.Builder(this, wrapped)
                .setId("sc_watch_${System.nanoTime()}")
                .setSessionActivity(contentPi)
                .build()
        } catch (_: Exception) {
            return
        }
        mediaSession = session

        fun postMediaNotif(artBmp: Bitmap?) {
            if (isDestroyed || isFinishing || mediaSession !== session) return
            try {
                val nb = NotificationCompat.Builder(this, StreamCastApp.CHANNEL_AUDIO)
                    .setSmallIcon(R.drawable.ic_play)
                    .setContentTitle(title.ifBlank { "StreamCast" })
                    .setContentText(artist.ifBlank { "StreamCast" })
                    .setContentIntent(contentPi)
                    .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
                    .setSilent(true)
                    .setOnlyAlertOnce(true)
                    .setStyle(MediaStyleNotificationHelper.MediaStyle(session))
                if (artBmp != null) nb.setLargeIcon(artBmp)
                NotificationManagerCompat.from(this).notify(WATCH_MEDIA_NOTIF_ID, nb.build())
            } catch (_: SecurityException) {
            } catch (_: Exception) {}
        }

        postMediaNotif(null)
        lifecycleScope.launch {
            val bmp: Bitmap? = withContext(Dispatchers.IO) {
                try {
                    if (localThumbFile != null && localThumbFile.exists()) {
                        BitmapFactory.decodeFile(localThumbFile.absolutePath)
                    } else if (thumbUrl.startsWith("http://") || thumbUrl.startsWith("https://")) {
                        val req = Request.Builder().url(thumbUrl).apply {
                            if (prefs.authToken.isNotBlank()) header("Authorization", "Bearer ${prefs.authToken}")
                        }.build()
                        api.httpClient.newCall(req).execute().use { res ->
                            if (res.isSuccessful) res.body?.bytes()?.let { BitmapFactory.decodeByteArray(it, 0, it.size) } else null
                        }
                    } else null
                } catch (_: Exception) { null }
            }
            if (bmp != null) postMediaNotif(bmp)
        }
    }

    inner class CommentsAdapter : RecyclerView.Adapter<CommentsAdapter.VH>() {
        private var items: List<CommentItem> = emptyList()
        fun submit(newItems: List<CommentItem>) { items = newItems; notifyDataSetChanged() }
        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int) =
            VH(ItemCommentBinding.inflate(LayoutInflater.from(parent.context), parent, false))
        override fun getItemCount() = items.size
        override fun onBindViewHolder(holder: VH, position: Int) {
            val c = items[position]
            val b = holder.binding
            val isReply = c.parentId > 0L
            val threadRootId = if (isReply) c.parentId else c.id
            b.viewReplyIndent.visibility = if (isReply) View.VISIBLE else View.GONE
            b.tvCommentUser.text = c.username
            b.tvCommentDate.text = c.createdAt
            b.tvCommentBody.text = c.content

            b.btnCommentReply.visibility = View.VISIBLE
            b.btnCommentReply.setOnClickListener {
                setReplyTarget(threadRootId, c.id, c.username, isReply)
            }

            val (myId, myRole) = currentUserIdAndRole()
            val isAuthor = myId > 0L && c.userId == myId
            val isVideoOwner = myId > 0L && currentUploaderId.toLongOrNull() == myId
            val canDelete = isAuthor || isVideoOwner || myRole == "admin"

            b.btnCommentEdit.visibility = if (isAuthor) View.VISIBLE else View.GONE
            b.btnCommentEdit.setOnClickListener {
                val input = EditText(this@WatchActivity).apply {
                    setText(c.content)
                    setSelection(text.length)
                }
                AlertDialog.Builder(this@WatchActivity)
                    .setTitle("コメントを編集")
                    .setView(input)
                    .setPositiveButton("保存") { _, _ ->
                        val next = input.text.toString().trim()
                        if (next.isNotBlank()) {
                            lifecycleScope.launch {
                                val (ok, msg) = api.editComment(c.id, next)
                                Toast.makeText(this@WatchActivity, msg, Toast.LENGTH_SHORT).show()
                                if (ok) loadComments(currentVideoId)
                            }
                        }
                    }
                    .setNegativeButton("キャンセル", null)
                    .show()
            }

            b.btnCommentDelete.visibility = if (canDelete) View.VISIBLE else View.GONE
            b.btnCommentDelete.setOnClickListener {
                AlertDialog.Builder(this@WatchActivity)
                    .setTitle("コメントを削除")
                    .setMessage("このコメントを削除しますか？")
                    .setPositiveButton("削除する") { _, _ ->
                        lifecycleScope.launch {
                            val (ok, msg) = api.deleteComment(c.id)
                            Toast.makeText(this@WatchActivity, msg, Toast.LENGTH_SHORT).show()
                            if (ok) loadComments(currentVideoId)
                        }
                    }
                    .setNegativeButton("キャンセル", null)
                    .show()
            }
        }
        inner class VH(val binding: ItemCommentBinding) : RecyclerView.ViewHolder(binding.root)
    }

    inner class RelatedAdapter : RecyclerView.Adapter<RelatedAdapter.VH>() {
        private var items: List<VideoCardItem> = emptyList()
        fun submit(newItems: List<VideoCardItem>) { items = newItems; notifyDataSetChanged() }
        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int) =
            VH(ItemRelatedVideoBinding.inflate(LayoutInflater.from(parent.context), parent, false))
        override fun getItemCount() = items.size
        override fun onBindViewHolder(holder: VH, position: Int) {
            val item = items[position]
            val b = holder.binding
            b.ivRelThumb.load(item.thumbnailUrl)
            b.tvRelDur.text = FormatUtils.duration(item.durationSec)
            b.tvRelTitle.text = item.title
            b.tvRelMeta.text = listOfNotNull(
                item.uploaderName.takeIf { it.isNotBlank() },
                FormatUtils.views(item.views)
            ).joinToString(" · ")
            b.root.setOnClickListener {
                if (isPartyGuestLocked()) {
                    val currentName = currentTitle.ifBlank { "視聴中の動画" }
                    AlertDialog.Builder(this@WatchActivity)
                        .setTitle("ウォッチパーティーに参加中です（操作権限なし）")
                        .setMessage("現在「$currentName」を同時視聴中です。\n別の動画を再生するにはウォッチパーティーから退出する必要があります。どうしますか？")
                        .setPositiveButton("ウォッチパーティーに戻る", null)
                        .setNegativeButton("抜けてこの動画を再生") { _, _ ->
                            WatchPartySessionManager.leaveActiveParty()
                            partyRoomId = ""
                            pendingPartySync = null
                            updatePartyGuestLockUi()
                            updateWatchPartyBannerUi()
                            if (isOfflineMode) loadOfflineVideo(item.id, item.title) else loadVideo(item.id, item.title)
                            binding.watchDetailsScroll.smoothScrollTo(0, 0)
                        }
                        .setNeutralButton("キャンセル", null)
                        .show()
                    return@setOnClickListener
                }
                if (isOfflineMode) loadOfflineVideo(item.id, item.title) else loadVideo(item.id, item.title)
                binding.watchDetailsScroll.smoothScrollTo(0, 0)
            }
        }
        inner class VH(val binding: ItemRelatedVideoBinding) : RecyclerView.ViewHolder(binding.root)
    }

    private fun isPartyGuestLocked(): Boolean {
        return partyRoomId.isNotBlank() && watchPartyClient?.isHost != true
    }

    private fun updatePartyGuestLockUi() {
        val locked = isPartyGuestLocked()
        binding.sbWatchSeek.isEnabled = !locked
        binding.sbWatchSeek.alpha = if (locked) 0.4f else 1.0f
        binding.btnHudPlayPause.alpha = if (locked) 0.35f else 1.0f
        binding.btnHudBack10.alpha = if (locked) 0.35f else 1.0f
        binding.btnHudFwd10.alpha = if (locked) 0.35f else 1.0f
        binding.btnWatchSpeed.alpha = if (locked) 0.35f else 1.0f
        if (locked) binding.btnWatchSkipIntro.visibility = View.GONE
    }

    private fun updateWatchPartyBannerUi() {
        val active = partyRoomId.isNotBlank() && WatchPartySessionManager.isActive()
        if (!active || isFullscreen) {
            binding.watchPartyBanner.visibility = View.GONE
        } else {
            val snap = WatchPartySessionManager.snapshot()
            val role = if (snap.isHost) "ホスト" else "ゲスト同期中"
            binding.tvWpStatus.text = "Watch Party · ${snap.memberCount}人 ($role)"
            binding.btnWpMembers.text = if (snap.isHost) "権限譲渡" else "参加者"
            binding.watchPartyBanner.visibility = View.VISIBLE
        }
        binding.tvActWatchParty.text = if (active) {
            "同時視聴 (${WatchPartySessionManager.snapshot().memberCount}人)"
        } else {
            "Watch Party"
        }
    }

    private fun showWatchPartyMembersDialog() {
        val snap = WatchPartySessionManager.snapshot()
        if (!snap.active) return
        val members = snap.members
        if (members.isEmpty()) {
            Toast.makeText(this, "参加メンバー情報を取得中です...", Toast.LENGTH_SHORT).show()
            return
        }
        val myId = snap.myMemberId
        if (snap.isHost) {
            val candidates = members.filter { !it.isHost && it.memberId.isNotBlank() && it.memberId != myId }
            if (candidates.isEmpty()) {
                val labels = members.map { m ->
                    buildString {
                        append(if (m.isHost) "★ [ホスト] " else "・")
                        append(m.name)
                        if (myId.isNotBlank() && m.memberId == myId) append(" (あなた)")
                    }
                }.toTypedArray()
                AlertDialog.Builder(this)
                    .setTitle("参加者一覧 (${snap.memberCount}人)")
                    .setItems(labels, null)
                    .setPositiveButton("QR/招待を表示") { _, _ -> showActiveWatchPartyQrDialog() }
                    .setNegativeButton("閉じる", null)
                    .show()
                return
            }
            val labels = candidates.map { "${it.name} にホスト権限を譲渡" }.toTypedArray()
            AlertDialog.Builder(this)
                .setTitle("ホスト権限を譲渡 (${snap.memberCount}人参加中)")
                .setItems(labels) { _, which ->
                    val target = candidates[which]
                    AlertDialog.Builder(this)
                        .setTitle("ホスト権限を譲渡しますか？")
                        .setMessage("「${target.name}」へ操作権限を譲渡すると、あなたはゲストに切り替わります。")
                        .setPositiveButton("譲渡する") { _, _ ->
                            WatchPartySessionManager.transferHost(target.memberId)
                            Toast.makeText(this, "${target.name} にホスト権限を譲渡しました", Toast.LENGTH_SHORT).show()
                        }
                        .setNegativeButton("キャンセル", null)
                        .show()
                }
                .setNeutralButton("QR/招待") { _, _ -> showActiveWatchPartyQrDialog() }
                .setNegativeButton("閉じる", null)
                .show()
        } else {
            val labels = members.map { m ->
                buildString {
                    append(if (m.isHost) "★ [ホスト] " else "・")
                    append(m.name)
                    if (myId.isNotBlank() && m.memberId == myId) append(" (あなた)")
                }
            }.toTypedArray()
            AlertDialog.Builder(this)
                .setTitle("参加者一覧 (${snap.memberCount}人)")
                .setItems(labels, null)
                .setPositiveButton("QR/招待") { _, _ -> showActiveWatchPartyQrDialog() }
                .setNegativeButton("閉じる", null)
                .show()
        }
    }

    private fun openWatchPartyMenu() {
        if (partyRoomId.isNotBlank() && WatchPartySessionManager.isActive()) {
            val snap = WatchPartySessionManager.snapshot()
            val items = if (snap.isHost) {
                arrayOf("QRコード / 招待URL を表示", "ホスト権限を譲渡・参加者一覧", "ルームチャットを送信", "Watch Party から退出")
            } else {
                arrayOf("QRコード / 招待URL を表示", "参加者一覧を表示", "ルームチャットを送信", "Watch Party から退出")
            }
            AlertDialog.Builder(this)
                .setTitle("Watch Party (${snap.memberCount}人参加中)")
                .setItems(items) { _, which ->
                    when (which) {
                        0 -> showActiveWatchPartyQrDialog()
                        1 -> showWatchPartyMembersDialog()
                        2 -> showWatchPartyChatDialog()
                        3 -> confirmLeaveWatchParty()
                    }
                }
                .setNegativeButton("閉じる", null)
                .show()
            return
        }
        if (isOfflineMode) {
            Toast.makeText(this, "オフライン再生中は Watch Party を開始できません", Toast.LENGTH_SHORT).show()
            return
        }
        val items = arrayOf(
            "この動画で Watch Party を作成する",
            "ルームID / 招待URL を入力して参加",
            "QRコードを読み取って参加"
        )
        AlertDialog.Builder(this)
            .setTitle("Watch Party（同時視聴）")
            .setItems(items) { _, which ->
                when (which) {
                    0 -> createAndStartWatchParty()
                    1 -> promptJoinWatchPartyByInput()
                    2 -> startActivity(Intent(this, QrScannerActivity::class.java))
                }
            }
            .setNegativeButton("キャンセル", null)
            .show()
    }

    private fun createAndStartWatchParty() {
        lifecycleScope.launch {
            val res = api.createWatchParty(currentVideoId)
            val rid = res?.optString("roomId", "")?.trim().orEmpty()
            if (rid.isBlank()) {
                Toast.makeText(this@WatchActivity, "Watch Party の作成に失敗しました（ログインを確認してください）", Toast.LENGTH_LONG).show()
                return@launch
            }
            partyRoomId = rid
            val exo = player
            WatchPartySessionManager.joinOrReuse(
                prefs = prefs,
                deviceLabel = if (prefs.isTablet()) "タブレット" else "スマホ",
                targetRoomId = rid,
                targetVideoId = currentVideoId,
                targetVideoTitle = currentTitle,
                playing = exo?.playWhenReady == true,
                currentTimeSec = (exo?.currentPosition?.coerceAtLeast(0L) ?: 0L) / 1000.0,
                playbackRate = currentSpeed,
                streamSid = currentStreamSid
            )
            updatePartyGuestLockUi()
            updateWatchPartyBannerUi()
            showActiveWatchPartyQrDialog()
        }
    }

    private fun promptJoinWatchPartyByInput() {
        val input = EditText(this).apply {
            hint = "wp_xxxxxxxx または招待URL"
            setSingleLine(true)
        }
        AlertDialog.Builder(this)
            .setTitle("Watch Party に参加")
            .setView(input)
            .setPositiveButton("参加") { _, _ ->
                val raw = input.text.toString().trim()
                if (raw.isBlank()) return@setPositiveButton
                var rid = raw
                var targetVid = ""
                if (raw.startsWith("http", ignoreCase = true) || raw.contains("party=")) {
                    try {
                        val u = Uri.parse(if (raw.startsWith("http", ignoreCase = true)) raw else "https://dummy.local/$raw")
                        rid = u.getQueryParameter("party")?.trim().orEmpty()
                        targetVid = u.getQueryParameter("id")?.trim().orEmpty()
                    } catch (_: Exception) {}
                } else {
                    rid = raw.replace(Regex("[^A-Za-z0-9_-]"), "")
                }
                if (rid.isBlank()) {
                    Toast.makeText(this, "有効なルームIDを入力してください", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                partyRoomId = rid
                if (targetVid.isNotBlank() && targetVid != currentVideoId) {
                    loadVideo(targetVid, "")
                } else {
                    val exo = player
                    WatchPartySessionManager.joinOrReuse(
                        prefs = prefs,
                        deviceLabel = if (prefs.isTablet()) "タブレット" else "スマホ",
                        targetRoomId = rid,
                        targetVideoId = currentVideoId,
                        targetVideoTitle = currentTitle,
                        playing = exo?.playWhenReady == true,
                        currentTimeSec = (exo?.currentPosition?.coerceAtLeast(0L) ?: 0L) / 1000.0,
                        playbackRate = currentSpeed,
                        streamSid = currentStreamSid
                    )
                }
                updatePartyGuestLockUi()
                updateWatchPartyBannerUi()
                Toast.makeText(this, "Watch Party ($rid) に接続中...", Toast.LENGTH_SHORT).show()
            }
            .setNegativeButton("キャンセル", null)
            .show()
    }

    private fun showActiveWatchPartyQrDialog() {
        val rid = partyRoomId.ifBlank { WatchPartySessionManager.roomId }
        if (rid.isBlank()) return
        val fullUrl = "${prefs.serverUrl.trimEnd('/')}/video/watch.html?id=${Uri.encode(currentVideoId)}&party=${Uri.encode(rid)}"
        TvQrHelper.showWatchPartyDialog(
            context = this,
            roomId = rid,
            fullUrl = fullUrl,
            videoTitle = currentTitle.ifBlank { "動画" },
            primaryActionLabel = "URLをコピー",
            onPrimaryAction = {
                val cm = getSystemService(Context.CLIPBOARD_SERVICE) as? ClipboardManager
                cm?.setPrimaryClip(ClipData.newPlainText("Watch Party URL", fullUrl))
                Toast.makeText(this, "招待URLをコピーしました", Toast.LENGTH_SHORT).show()
            },
            neutralActionLabel = "退出する",
            onNeutralAction = { confirmLeaveWatchParty() }
        )
    }

    private fun showWatchPartyChatDialog() {
        val input = EditText(this).apply {
            hint = "ルームチャットを入力..."
            setSingleLine(true)
        }
        AlertDialog.Builder(this)
            .setTitle("Watch Party チャット")
            .setView(input)
            .setPositiveButton("送信") { _, _ ->
                val msg = input.text.toString().trim()
                if (msg.isNotBlank()) {
                    WatchPartySessionManager.client?.sendChat(msg)
                }
            }
            .setNegativeButton("閉じる", null)
            .show()
    }

    private fun confirmLeaveWatchParty() {
        AlertDialog.Builder(this)
            .setTitle("Watch Party から退出")
            .setMessage("同時視聴ルームから退出しますか？")
            .setPositiveButton("退出する") { _, _ ->
                WatchPartySessionManager.leaveActiveParty()
                partyRoomId = ""
                pendingPartySync = null
                updatePartyGuestLockUi()
                updateWatchPartyBannerUi()
                Toast.makeText(this, "Watch Party から退出しました", Toast.LENGTH_SHORT).show()
            }
            .setNegativeButton("キャンセル", null)
            .show()
    }

    private fun initWatchPartyClient() {
        val listener = object : WatchPartySessionManager.ActivityListener {
            override fun onPartyJoined(rid: String, isHost: Boolean, initialSync: WatchPartySyncState) {
                partyRoomId = rid
                updatePartyGuestLockUi()
                updateWatchPartyBannerUi()
                showGestureFeedback(if (isHost) "同時視聴開始 (ホスト) · $rid" else "同時視聴に参加 (ホストが操作中)")
                if (!isHost) applyIncomingPartySync(initialSync)
            }

            override fun onPartySyncReceived(sync: WatchPartySyncState) {
                applyIncomingPartySync(sync)
            }

            override fun onPartyMembersUpdated(summary: WatchPartyMemberSummary) {
                updatePartyGuestLockUi()
                updateWatchPartyBannerUi()
                val role = if (watchPartyClient?.isHost == true) "ホスト" else "同期中"
                showGestureFeedback("同時視聴中 · ${summary.count}人 ($role)")
            }

            override fun onPartyRoleChanged(isHost: Boolean) {
                updatePartyGuestLockUi()
                updateWatchPartyBannerUi()
                showGestureFeedback(if (isHost) "ホストを引き継ぎました" else "ゲストに切替わりました (操作ロック)")
            }

            override fun onPartyChatReceived(name: String, message: String) {
                Toast.makeText(this@WatchActivity, "[$name] $message", Toast.LENGTH_SHORT).show()
            }
        }
        partyActivityListener = listener
        WatchPartySessionManager.attachActivityListener(listener)
    }

    private fun broadcastPartySyncIfHost(reason: String, force: Boolean = false, overridePosSec: Double? = null) {
        val wp = watchPartyClient ?: return
        if (applyingPartySync || !wp.isJoined() || !wp.isHost) return
        val exo = player ?: return
        val posSec = overridePosSec ?: ((exo.currentPosition.coerceAtLeast(0L)) / 1000.0)
        wp.sendSync(
            videoId = currentVideoId,
            playing = exo.playWhenReady,
            currentTimeSec = posSec,
            playbackRate = currentSpeed,
            reason = reason,
            force = force
        )
    }

    private fun applyIncomingPartySync(sync: WatchPartySyncState) {
        val wp = watchPartyClient ?: return
        if (wp.isHost) return
        if (sync.videoId.isNotBlank() && sync.videoId != currentVideoId) {
            pendingPartySync = sync
            loadVideo(sync.videoId, "")
            return
        }
        val exo = player ?: run {
            pendingPartySync = sync
            return
        }
        // 初回マニフェスト読込完了前 (STATE_IDLE または初回 STATE_READY 前) は STATE_READY 到達時に最新位置で1回だけ適用する
        if (!playerMediaReadyOnce || exo.playbackState == Player.STATE_IDLE) {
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

        // バッファリング中の定期時計同期でシークすると同一セグメントで無限ループするため絶対にスキップ
        if (exo.playbackState == Player.STATE_BUFFERING && !isExplicitForce) {
            return
        }

        val targetSec = wp.computeAuthoritativeTimeSec(sync)
        val curSec = (exo.currentPosition.coerceAtLeast(0L)) / 1000.0
        val driftSec = targetSec - curSec
        val absDrift = abs(driftSec)
        val targetRate = sync.playbackRate.coerceIn(0.25f, 4.0f)

        applyingPartySync = true
        partyApplyClearRunnable?.let { handler.removeCallbacks(it) }
        partyNudgeRestoreRunnable?.let { handler.removeCallbacks(it) }
        try {
            val nowElapsed = android.os.SystemClock.elapsedRealtime()
            val seekCooldownOk = (nowElapsed - lastRemotePartySeekElapsedMs) >= 4000L

            if (isExplicitForce) {
                if (sync.seq > lastAppliedPartyForceSeq) lastAppliedPartyForceSeq = sync.seq
                if (absDrift >= 0.70 || !sync.playing) {
                    exo.seekTo((targetSec * 1000.0).toLong().coerceAtLeast(0L))
                    lastRemotePartySeekElapsedMs = nowElapsed
                }
                currentSpeed = targetRate
                exo.playbackParameters = PlaybackParameters(currentSpeed)
                binding.btnWatchSpeed.text = "${currentSpeed}x"
            } else if (absDrift >= 2.3 && seekCooldownOk) {
                // 大きなズレのみクールダウン付きで単発ハードシーク
                exo.seekTo((targetSec * 1000.0).toLong().coerceAtLeast(0L))
                lastRemotePartySeekElapsedMs = nowElapsed
                currentSpeed = targetRate
                exo.playbackParameters = PlaybackParameters(currentSpeed)
                binding.btnWatchSpeed.text = "${currentSpeed}x"
            } else if (sync.playing && absDrift in 0.40..2.29) {
                // 中程度のズレはシークせず再生速度微調整 (±6%) でシームレス追従 (HLS再バッファ＆ループ完全防止)
                val nudgedRate = if (driftSec > 0) {
                    (targetRate * 1.06f).coerceAtMost(2.0f)
                } else {
                    (targetRate * 0.94f).coerceAtLeast(0.5f)
                }
                exo.playbackParameters = PlaybackParameters(nudgedRate)
                val holdMs = ((absDrift / 0.06) * 1000.0).toLong().coerceIn(700L, 2600L)
                val restore = Runnable {
                    val p = player ?: return@Runnable
                    if (watchPartyClient?.isHost != true) {
                        p.playbackParameters = PlaybackParameters(currentSpeed)
                    }
                }
                partyNudgeRestoreRunnable = restore
                handler.postDelayed(restore, holdMs)
            } else {
                // ズレが許容範囲内: 通常速度へ戻す
                if (abs(currentSpeed - targetRate) > 0.01f || abs(exo.playbackParameters.speed - targetRate) > 0.01f) {
                    currentSpeed = targetRate
                    exo.playbackParameters = PlaybackParameters(currentSpeed)
                    binding.btnWatchSpeed.text = "${currentSpeed}x"
                }
            }

            // isPlaying ではなく playWhenReady で比較 (バッファリング中の誤判定防止)
            if (sync.playing && !exo.playWhenReady) {
                exo.play()
            } else if (!sync.playing && exo.playWhenReady) {
                exo.pause()
            }
        } finally {
            val clear = Runnable { applyingPartySync = false }
            partyApplyClearRunnable = clear
            handler.postDelayed(clear, 900L)
        }
    }

    // ─── 管理者限定 Gemini AI ツール (動画質問・ハイライト・コメント要約・英語→日本語字幕翻訳) ───
    private fun findNonJapaneseSubtitleTrack(): SubtitleTrackItem? {
        val list = subEngine.tracks
        if (list.isEmpty()) return null
        val nonJa = list.filter { t ->
            val l = t.lang.lowercase()
            val f = t.filename.lowercase()
            !(l == "ja" || l.startsWith("ja-") || l.startsWith("ja_") || f.startsWith("ja.") || f.startsWith("ja_") || f.startsWith("ja-"))
        }
        if (nonJa.isEmpty()) return null
        return nonJa.firstOrNull { t ->
            val l = t.lang.lowercase()
            val f = t.filename.lowercase()
            l == "en" || l.startsWith("en-") || l.startsWith("en_") || f.startsWith("en.") || f.startsWith("en_") || f.startsWith("en-")
        } ?: nonJa.first()
    }

    private fun updateAdminAiToolsVisibility() {
        if (isOfflineMode) {
            binding.btnActAiTools.visibility = View.GONE
            return
        }
        val cfg = pluginConfig
        val isAdmin = cfg?.optBoolean("isAdmin", false) == true
        val g = if (isAdmin) cfg?.optJSONObject("gemini") else null
        val enabled = g?.optBoolean("enabled", false) == true
        val hasAny = enabled && (
            g?.optBoolean("watchQa", false) == true ||
            g?.optBoolean("highlights", false) == true ||
            g?.optBoolean("commentSummary", false) == true ||
            (g?.optBoolean("subTranslate", false) == true && findNonJapaneseSubtitleTrack() != null)
        )
        binding.btnActAiTools.visibility = if (hasAny) View.VISIBLE else View.GONE
    }

    private fun showAdminAiToolsMenu() {
        val cfg = pluginConfig ?: return
        if (!cfg.optBoolean("isAdmin", false)) return
        val g = cfg.optJSONObject("gemini") ?: return
        if (!g.optBoolean("enabled", false)) return

        val actions = mutableListOf<Pair<String, () -> Unit>>()
        val srcSub = if (g.optBoolean("subTranslate", false)) findNonJapaneseSubtitleTrack() else null
        if (srcSub != null) {
            val isEn = srcSub.lang.lowercase().startsWith("en") || srcSub.filename.lowercase().startsWith("en")
            val lbl = if (isEn) "英語字幕を日本語に翻訳 (AI)" else "外国語字幕を日本語に翻訳 (AI)"
            actions.add(lbl to { runAndroidAiSubtitleTranslateJa(srcSub) })
        }
        if (g.optBoolean("watchQa", false)) {
            actions.add("AI に動画について質問" to { promptAndroidAiQa() })
            actions.add("AI で3行要約" to { executeAndroidAiQa("この動画の要点を3行で分かりやすく要約してください") })
        }
        if (g.optBoolean("highlights", false)) {
            actions.add("AI 見どころハイライト抽出" to { runAndroidAiHighlights() })
        }
        if (g.optBoolean("commentSummary", false)) {
            actions.add("コメント欄を AI 要約" to { runAndroidAiCommentSummary() })
        }
        if (actions.isEmpty()) return

        AlertDialog.Builder(this)
            .setTitle("AI ツール (管理者限定)")
            .setItems(actions.map { it.first }.toTypedArray()) { _, which ->
                actions[which].second.invoke()
            }
            .setNegativeButton("閉じる", null)
            .show()
    }

    private fun promptAndroidAiQa() {
        val input = EditText(this).apply {
            hint = "例: 要点を3行で教えて"
            setTextColor(android.graphics.Color.WHITE)
            setHintTextColor(android.graphics.Color.parseColor("#94A3B8"))
            setPadding(36, 28, 36, 28)
        }
        AlertDialog.Builder(this)
            .setTitle("この動画について AI に質問")
            .setView(input)
            .setPositiveButton("質問する") { _, _ ->
                val q = input.text.toString().trim()
                if (q.isNotBlank()) executeAndroidAiQa(q)
            }
            .setNegativeButton("キャンセル", null)
            .show()
    }

    private fun executeAndroidAiQa(question: String) {
        Toast.makeText(this, "AI が回答を生成中...", Toast.LENGTH_SHORT).show()
        lifecycleScope.launch {
            val (ok, answer) = api.askVideoAi(currentVideoId, question)
            if (isDestroyed || isFinishing) return@launch
            AlertDialog.Builder(this@WatchActivity)
                .setTitle(if (ok) "AI 回答" else "AI エラー")
                .setMessage(answer)
                .setPositiveButton("閉じる", null)
                .show()
        }
    }

    private fun runAndroidAiHighlights() {
        Toast.makeText(this, "AI が見どころを抽出中...", Toast.LENGTH_SHORT).show()
        lifecycleScope.launch {
            val (arr, err) = api.getVideoAiHighlights(currentVideoId)
            if (isDestroyed || isFinishing) return@launch
            if (arr == null || arr.length() == 0) {
                Toast.makeText(this@WatchActivity, err.ifBlank { "ハイライトが見つかりませんでした" }, Toast.LENGTH_SHORT).show()
                return@launch
            }
            val items = mutableListOf<Pair<String, Double>>()
            for (i in 0 until arr.length()) {
                val o = arr.optJSONObject(i) ?: continue
                val sec = o.optDouble("timeSec", 0.0)
                val title = StreamCastApi.safeStr(o, "title", "ハイライト")
                val reason = StreamCastApi.safeStr(o, "reason")
                val label = "${FormatUtils.duration(sec)}  $title" + if (reason.isNotBlank()) "\n$reason" else ""
                items.add(label to sec)
            }
            AlertDialog.Builder(this@WatchActivity)
                .setTitle("AI 見どころハイライト（タップで移動）")
                .setItems(items.map { it.first }.toTypedArray()) { _, which ->
                    if (isPartyGuestLocked()) {
                        Toast.makeText(this@WatchActivity, "同時視聴中: シークはホストのみ可能です", Toast.LENGTH_SHORT).show()
                    } else {
                        player?.seekTo((items[which].second * 1000).toLong())
                        player?.play()
                    }
                }
                .setNegativeButton("閉じる", null)
                .show()
        }
    }

    private fun runAndroidAiCommentSummary() {
        Toast.makeText(this, "コメントを AI 要約中...", Toast.LENGTH_SHORT).show()
        lifecycleScope.launch {
            val (ok, summary) = api.summarizeVideoCommentsAi(currentVideoId)
            if (isDestroyed || isFinishing) return@launch
            AlertDialog.Builder(this@WatchActivity)
                .setTitle(if (ok) "コメント欄の AI 要約" else "AI エラー")
                .setMessage(summary)
                .setPositiveButton("閉じる", null)
                .show()
        }
    }

    private fun runAndroidAiSubtitleTranslateJa(srcSub: SubtitleTrackItem) {
        Toast.makeText(this, "英語字幕を日本語へ翻訳中...", Toast.LENGTH_LONG).show()
        lifecycleScope.launch {
            val (resObj, err) = api.translateSubtitleWithGemini(currentVideoId, "ja", srcSub.filename)
            if (isDestroyed || isFinishing) return@launch
            if (resObj == null) {
                Toast.makeText(this@WatchActivity, err.ifBlank { "字幕翻訳に失敗しました" }, Toast.LENGTH_LONG).show()
                return@launch
            }
            val filename = StreamCastApi.safeStr(resObj, "filename", "ja_gemini.vtt")
            val cueCount = resObj.optInt("cueCount", 0)
            val url = "${prefs.serverUrl}/video/stream/$currentVideoId/subtitles/$filename?v=${System.currentTimeMillis()}"
            val existingIdx = subEngine.tracks.indexOfFirst { it.filename == filename }
            val newTrack = SubtitleTrackItem("日本語 (AI翻訳)", "ja", filename, url)
            val targetIdx = if (existingIdx >= 0) {
                subEngine.tracks[existingIdx] = newTrack
                existingIdx
            } else {
                subEngine.tracks.add(newTrack)
                subEngine.tracks.lastIndex
            }
            subEngine.selectTrack(targetIdx, currentStreamHeaders)
            Toast.makeText(this@WatchActivity, "日本語字幕を作成して有効化しました (${cueCount}行)", Toast.LENGTH_LONG).show()
        }
    }

    companion object {
        private const val WATCH_MEDIA_NOTIF_ID = 4103
        const val EXTRA_VIDEO_ID = "video_id"
        const val EXTRA_TITLE = "title"
        const val EXTRA_PARTY_ROOM_ID = "party_room_id"
        const val EXTRA_OFFLINE_MODE = "offline_mode"
        const val EXTRA_START_SEC = "start_sec"

        fun open(context: Context, videoId: String, title: String = "", bypassPartyGuard: Boolean = false, startSec: Double = 0.0) {
            if (!bypassPartyGuard && maybePromptPartyGuard(context, videoId, title, offline = false)) return
            context.startActivity(Intent(context, WatchActivity::class.java).apply {
                putExtra(EXTRA_VIDEO_ID, videoId)
                putExtra(EXTRA_TITLE, title)
                if (startSec > 0.0) putExtra(EXTRA_START_SEC, startSec)
            })
        }

        fun openParty(context: Context, videoId: String, title: String = "", roomId: String) {
            context.startActivity(Intent(context, WatchActivity::class.java).apply {
                putExtra(EXTRA_VIDEO_ID, videoId)
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_PARTY_ROOM_ID, roomId)
            })
        }

        fun openOffline(context: Context, videoId: String, title: String = "", bypassPartyGuard: Boolean = false) {
            if (!bypassPartyGuard && maybePromptPartyGuard(context, videoId, title, offline = true)) return
            context.startActivity(Intent(context, WatchActivity::class.java).apply {
                putExtra(EXTRA_VIDEO_ID, videoId)
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_OFFLINE_MODE, true)
            })
        }

        private fun maybePromptPartyGuard(context: Context, targetVideoId: String, targetTitle: String, offline: Boolean): Boolean {
            val snap = WatchPartySessionManager.snapshot()
            if (!snap.active) return false
            if (snap.videoId == targetVideoId && !offline) {
                openParty(context, targetVideoId, targetTitle.ifBlank { snap.videoTitle }, snap.roomId)
                return true
            }
            val act = context as? Activity ?: return false
            if (act.isFinishing || act.isDestroyed) return false
            val currentName = snap.videoTitle.ifBlank { "視聴中の動画" }
            val dialogTitle = if (!snap.isHost) "ウォッチパーティーに参加中です（操作権限なし）" else "ウォッチパーティーに参加中です"
            val dialogMsg = if (!snap.isHost) {
                "現在「$currentName」を同時視聴中です。\n別の動画を再生するにはウォッチパーティーから退出する必要があります。どうしますか？"
            } else {
                "現在「$currentName」を同時視聴中です。\n別の動画を再生するとウォッチパーティーから退出します。どうしますか？"
            }
            AlertDialog.Builder(act)
                .setTitle(dialogTitle)
                .setMessage(dialogMsg)
                .setPositiveButton("ウォッチパーティーに戻る") { _, _ ->
                    openParty(act, snap.videoId, snap.videoTitle, snap.roomId)
                }
                .setNegativeButton("抜けてこの動画を再生") { _, _ ->
                    WatchPartySessionManager.leaveActiveParty()
                    MiniPlayerHolder.stopAndRelease()
                    if (offline) openOffline(act, targetVideoId, targetTitle, bypassPartyGuard = true)
                    else open(act, targetVideoId, targetTitle, bypassPartyGuard = true)
                }
                .setNeutralButton("キャンセル", null)
                .show()
            return true
        }
    }
}
