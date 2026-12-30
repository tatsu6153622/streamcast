package com.streamcast.app.tv

import android.animation.ObjectAnimator
import android.content.Intent
import android.content.res.ColorStateList
import android.graphics.Typeface
import android.os.Bundle
import android.view.Gravity
import android.view.KeyEvent
import android.view.LayoutInflater
import android.view.View
import android.view.animation.DecelerateInterpolator
import android.view.inputmethod.EditorInfo
import android.widget.EditText
import android.widget.HorizontalScrollView
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import coil.load
import com.streamcast.app.R
import com.streamcast.app.databinding.ActivityTvMainBinding
import com.streamcast.app.databinding.ItemTvCardBinding
import com.streamcast.app.model.FormatUtils
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.player.CustomSubtitleEngine
import com.streamcast.app.prefs.AppPrefs
import com.streamcast.app.ui.LaunchSplashHelper
import com.streamcast.app.ui.LiveActivity
import com.streamcast.app.update.AppUpdater
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

/**
 * Android TV 専用ホーム画面 (Windows TV版スタイル完全準拠・Web版全視聴機能搭載)
 *
 * - 左サイドレール (アイコン上・ラベル下) + 右フルワイドシネマティックヒーロー + 番組棚2段以上同時表示
 * - 全棚・全カード・シリーズ全話に視聴進捗バー＋「残りXX:XX」「✓ 視聴済み」バッジを表示
 * - 動画検索 + 字幕セリフ検索(タイムスタンプ直ジャンプ) / ショート連続視聴 / ライブ / シリーズ(シーズン別) /
 *   履歴・リスト / チャンネル閲覧・登録 / いいね・コメント・マイリスト・ウォッチパーティー /
 *   プロフィール切替 / TV設定・字幕見た目同期 / アプリ自動アップデートに対応（アップロード機能は除外）
 */
class TvMainActivity : AppCompatActivity() {

    private data class RailItem(
        val key: String,
        val container: View,
        val icon: ImageView,
        val label: TextView
    )

    private data class TvCardData(
        val id: String,
        val title: String,
        val description: String,
        val uploader: String,
        val uploaderId: String = "",
        val category: String = "",
        val rating: String = "",
        val views: Long = 0L,
        val durationSec: Double,
        val thumbUrl: String,
        val resumeSec: Double = 0.0,
        val progressRatio: Float = 0f,
        val watched: Boolean = false,
        val isLive: Boolean = false,
        val isSeries: Boolean = false,
        val isShort: Boolean = false,
        val viewerCount: Int = 0,
        val videoCount: Int = 0,
        val firstVideoId: String = "",
        val matchSnippet: String = ""
    )

    private data class ShelfRow(
        val title: String,
        val items: List<TvCardData>,
        val views: List<View>,
        val hScroll: HorizontalScrollView,
        val anchorView: View
    )

    private lateinit var binding: ActivityTvMainBinding
    private lateinit var prefs: AppPrefs
    private lateinit var api: StreamCastApi
    private lateinit var remoteClient: TvRemoteSocketClient
    private var launchSplash: LaunchSplashHelper? = null

    private var cachedHomeData: JSONObject? = null
    private var cachedWatchHistory: JSONArray = JSONArray()
    private var cachedShorts: List<TvCardData> = emptyList()
    private var cachedProfiles: JSONArray = JSONArray()
    private val progressLookup = mutableMapOf<String, Pair<Double, Double>>() // videoId -> (posSec, durSec)

    private var currentTab: String = "home"
    private var searchTranscriptMode: Boolean = false
    private var activeChannelId: String = ""
    private var activeChannelName: String = ""
    private var activeChannelSubscribed: Boolean = false

    private lateinit var railItems: List<RailItem>
    private var zone: Int = ZONE_SHELF
    private var railIdx: Int = 1
    private val shelves = mutableListOf<ShelfRow>()
    private val rowCols = mutableListOf<Int>()
    private var shelfIdx: Int = 0
    private var colIdx: Int = 0
    private var lastDpadTimeMs: Long = 0L
    private var lastDpadDir: String = ""
    private var hasLoadedOnce: Boolean = false

    // 60fps 滑らかフォーカス・スクロール・ヒーロー背景フェード制御
    private var prevFocusedCard: View? = null
    private var hScrollAnim: ObjectAnimator? = null
    private var vScrollAnim: ObjectAnimator? = null
    private var heroBgJob: Job? = null
    private var lastHeroThumbUrl: String = ""
    private var lastFocusedCardData: TvCardData? = null
    private val smoothDecel = DecelerateInterpolator(1.8f)

    private val playerLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        val openChId = res.data?.getStringExtra("open_channel_id")
        val openChName = res.data?.getStringExtra("open_channel_name") ?: ""
        if (!openChId.isNullOrBlank()) {
            openChannelView(openChId, openChName)
        } else {
            // 再生から戻ったら即座に視聴進捗（どこまで見たか）を反映
            loadTvHome(silent = true)
        }
    }

    private fun dp(value: Int): Int = (value * resources.displayMetrics.density).toInt()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityTvMainBinding.inflate(layoutInflater)
        setContentView(binding.root)
        launchSplash = LaunchSplashHelper.attach(this, isTv = true)

        prefs = AppPrefs(this)
        api = StreamCastApi(prefs)

        railItems = listOf(
            RailItem("search", binding.tvRailSearch, binding.ivRailSearch, binding.tvLblSearch),
            RailItem("home", binding.tvRailHome, binding.ivRailHome, binding.tvLblHome),
            RailItem("shorts", binding.tvRailShorts, binding.ivRailShorts, binding.tvLblShorts),
            RailItem("live", binding.tvRailLive, binding.ivRailLive, binding.tvLblLive),
            RailItem("series", binding.tvRailSeries, binding.ivRailSeries, binding.tvLblSeries),
            RailItem("watchlist", binding.tvRailWatchlist, binding.ivRailWatchlist, binding.tvLblWatchlist),
            RailItem("party", binding.tvRailParty, binding.ivRailParty, binding.tvLblParty),
            RailItem("settings", binding.tvRailSettings, binding.ivRailSettings, binding.tvLblSettings),
            RailItem("qr", binding.tvRailQr, binding.ivRailQr, binding.tvLblQr)
        )
        railItems.forEachIndexed { idx, item ->
            item.container.setOnClickListener {
                zone = ZONE_RAIL
                railIdx = idx
                activateCurrentSelection()
            }
        }
        updateLoginLabel()

        binding.btnTvSearchMode.setOnClickListener {
            searchTranscriptMode = !searchTranscriptMode
            binding.btnTvSearchMode.text = if (searchTranscriptMode) "字幕セリフ検索" else "動画検索"
            binding.etTvSearch.hint = if (searchTranscriptMode) "字幕セリフを入力（該当秒数へジャンプ）" else "作品名・タグを入力（スマホリモコン入力対応）"
            val cur = binding.etTvSearch.text.toString().trim()
            if (cur.isNotBlank()) runTvSearch(cur)
        }
        binding.btnTvSearchGo.setOnClickListener { runTvSearch(binding.etTvSearch.text.toString()) }
        binding.etTvSearch.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_SEARCH) {
                runTvSearch(binding.etTvSearch.text.toString())
                true
            } else false
        }
        binding.btnTvChannelSub.setOnClickListener {
            if (activeChannelId.isBlank()) return@setOnClickListener
            lifecycleScope.launch {
                val (ok, msg) = api.toggleSubscribe(activeChannelId)
                Toast.makeText(this@TvMainActivity, msg, Toast.LENGTH_SHORT).show()
                if (ok) {
                    activeChannelSubscribed = !activeChannelSubscribed
                    binding.btnTvChannelSub.text = if (activeChannelSubscribed) "登録済み ✓" else "チャンネル登録"
                }
            }
        }
        binding.tvPinPill.setOnClickListener {
            if (prefs.authToken.isBlank()) startQrLoginFlow()
            else Toast.makeText(this, "スマホの「TVリモコン」からこのPINで接続できます", Toast.LENGTH_SHORT).show()
        }

        remoteClient = TvRemoteSocketClient(
            prefs = prefs,
            onPinUpdated = { connected, pin ->
                if (prefs.authToken.isBlank()) {
                    binding.tvPinDot.setBackgroundResource(R.drawable.bg_dot_offline)
                    binding.tvPinBadge.text = "未ログイン（左メニューからログイン）"
                    binding.tvPinCode.visibility = View.GONE
                } else if (connected) {
                    binding.tvPinDot.setBackgroundResource(R.drawable.bg_dot_online)
                    binding.tvPinBadge.text = "TV待機中 / PIN:"
                    binding.tvPinCode.text = pin
                    binding.tvPinCode.visibility = View.VISIBLE
                } else {
                    binding.tvPinDot.setBackgroundResource(R.drawable.bg_dot_offline)
                    binding.tvPinBadge.text = "TV接続中..."
                    binding.tvPinCode.visibility = View.GONE
                }
            },
            onCommandReceived = { action, value, payload ->
                when (action) {
                    "cast_play" -> {
                        val vid = payload?.optString("videoId", "") ?: ""
                        if (vid.isNotBlank()) openTvPlayer(vid, payload?.optDouble("startSec", -2.0) ?: -2.0)
                    }
                    "text_input" -> {
                        val q = value?.toString()?.trim().orEmpty()
                        if (q.isNotBlank()) {
                            binding.tvSearchBox.visibility = View.VISIBLE
                            binding.etTvSearch.setText(q)
                            runTvSearch(q)
                        }
                    }
                    "dpad" -> handleDpadCommand(value?.toString().orEmpty())
                    "toggle_play", "play" -> handleDpadCommand("select")
                }
            }
        )

        loadTvHome(silent = false)
        AppUpdater.checkAndPrompt(this, lifecycleScope, silentIfUpToDate = true)
    }

    private fun updateLoginLabel() {
        val loggedIn = prefs.authToken.isNotBlank()
        val pName = prefs.activeProfileName
        binding.tvLblQr.text = when {
            !loggedIn -> "ログイン"
            pName.isNotBlank() -> pName.take(5)
            else -> "アカウント"
        }
        if (!loggedIn) {
            binding.tvPinDot.setBackgroundResource(R.drawable.bg_dot_offline)
            binding.tvPinBadge.text = "未ログイン（左メニューからログイン）"
            binding.tvPinCode.visibility = View.GONE
        }
    }

    override fun onStart() {
        super.onStart()
        remoteClient.connect()
        remoteClient.publishState("home")
    }

    override fun onResume() {
        super.onResume()
        if (hasLoadedOnce) {
            // ローカル最新進捗を即時反映
            refreshProgressLookup()
        }
    }

    override fun onStop() {
        super.onStop()
        remoteClient.disconnect()
    }

    override fun dispatchKeyEvent(event: KeyEvent): Boolean {
        val code = event.keyCode
        val isDpadKey = code == KeyEvent.KEYCODE_DPAD_UP ||
            code == KeyEvent.KEYCODE_DPAD_DOWN ||
            code == KeyEvent.KEYCODE_DPAD_LEFT ||
            code == KeyEvent.KEYCODE_DPAD_RIGHT ||
            code == KeyEvent.KEYCODE_DPAD_CENTER ||
            code == KeyEvent.KEYCODE_ENTER ||
            code == KeyEvent.KEYCODE_MENU ||
            code == KeyEvent.KEYCODE_INFO ||
            code == KeyEvent.KEYCODE_BOOKMARK

        if (isDpadKey && binding.tvSearchBox.visibility == View.VISIBLE && binding.etTvSearch.hasFocus()) {
            if (code == KeyEvent.KEYCODE_DPAD_DOWN && event.action == KeyEvent.ACTION_DOWN) {
                binding.etTvSearch.clearFocus()
                if (shelves.isNotEmpty()) {
                    zone = ZONE_SHELF
                    applyFocusUi()
                }
                return true
            }
            return super.dispatchKeyEvent(event)
        }

        if (isDpadKey) {
            if (event.action == KeyEvent.ACTION_DOWN) {
                when (code) {
                    KeyEvent.KEYCODE_DPAD_UP -> handleDpadCommand("up")
                    KeyEvent.KEYCODE_DPAD_DOWN -> handleDpadCommand("down")
                    KeyEvent.KEYCODE_DPAD_LEFT -> handleDpadCommand("left")
                    KeyEvent.KEYCODE_DPAD_RIGHT -> handleDpadCommand("right")
                    KeyEvent.KEYCODE_MENU, KeyEvent.KEYCODE_INFO, KeyEvent.KEYCODE_BOOKMARK -> openFocusedItemOptions()
                    KeyEvent.KEYCODE_DPAD_CENTER, KeyEvent.KEYCODE_ENTER -> {
                        if (event.repeatCount >= 4 && zone == ZONE_SHELF) {
                            openFocusedItemOptions()
                        } else if (event.repeatCount == 0) {
                            handleDpadCommand("select")
                        }
                    }
                }
            }
            return true
        }
        return super.dispatchKeyEvent(event)
    }

    private fun handleDpadCommand(dir: String) {
        val now = System.currentTimeMillis()
        if (dir == lastDpadDir && (now - lastDpadTimeMs) < 38L) return
        lastDpadDir = dir
        lastDpadTimeMs = now

        when (dir) {
            "home" -> {
                binding.tvSearchBox.visibility = View.GONE
                binding.tvChannelBar.visibility = View.GONE
                renderTab("home")
                return
            }
            "back" -> {
                if (binding.tvSearchBox.visibility == View.VISIBLE) {
                    binding.tvSearchBox.visibility = View.GONE
                    zone = if (shelves.isNotEmpty()) ZONE_SHELF else ZONE_RAIL
                    applyFocusUi()
                } else if (binding.tvChannelBar.visibility == View.VISIBLE || currentTab != "home") {
                    binding.tvChannelBar.visibility = View.GONE
                    renderTab("home")
                } else if (zone == ZONE_SHELF) {
                    zone = ZONE_RAIL
                    applyFocusUi()
                } else {
                    onBackPressedDispatcher.onBackPressed()
                }
                return
            }
            "select" -> {
                activateCurrentSelection()
                return
            }
        }

        if (zone == ZONE_RAIL) {
            when (dir) {
                "up" -> railIdx = (railIdx - 1).coerceAtLeast(0)
                "down" -> railIdx = (railIdx + 1).coerceAtMost(railItems.lastIndex)
                "right" -> if (shelves.isNotEmpty()) zone = ZONE_SHELF
            }
            applyFocusUi()
            return
        }

        if (shelves.isEmpty()) {
            zone = ZONE_RAIL
            applyFocusUi()
            return
        }
        when (dir) {
            "left" -> {
                if (colIdx > 0) colIdx-- else zone = ZONE_RAIL
            }
            "right" -> {
                val maxCol = shelves[shelfIdx].items.lastIndex
                if (colIdx < maxCol) colIdx++
            }
            "up" -> {
                if (shelfIdx > 0) {
                    shelfIdx--
                    colIdx = rowCols[shelfIdx].coerceIn(0, shelves[shelfIdx].items.lastIndex)
                }
            }
            "down" -> {
                if (shelfIdx < shelves.lastIndex) {
                    shelfIdx++
                    colIdx = rowCols[shelfIdx].coerceIn(0, shelves[shelfIdx].items.lastIndex)
                }
            }
        }
        applyFocusUi()
    }

    private fun applyFocusUi(animateScroll: Boolean = true) {
        railItems.forEachIndexed { idx, item ->
            val isAct = (item.key == currentTab)
            val isSel = (zone == ZONE_RAIL && idx == railIdx)
            val wasSel = item.container.isSelected
            item.container.isActivated = isAct
            item.container.isSelected = isSel
            val tint = when {
                isSel -> 0xFF050A14.toInt()
                isAct -> 0xFF00A8E1.toInt()
                else -> 0xFF94A3B8.toInt()
            }
            item.label.setTextColor(tint)
            item.icon.imageTintList = ColorStateList.valueOf(tint)
            if (isSel != wasSel) {
                val targetScale = if (isSel) 1.05f else 1.0f
                item.container.animate()
                    .scaleX(targetScale)
                    .scaleY(targetScale)
                    .setDuration(120L)
                    .setInterpolator(smoothDecel)
                    .start()
            }
        }

        val elevFocused = dp(10).toFloat()
        val newCardView: View? = if (zone == ZONE_SHELF && shelfIdx in shelves.indices) {
            val row = shelves[shelfIdx]
            colIdx = colIdx.coerceIn(0, row.items.lastIndex)
            rowCols[shelfIdx] = colIdx
            row.views[colIdx]
        } else null

        // O(1) 差分フォーカス更新: 前回フォーカスしていた1枚と今回フォーカスする1枚だけ滑らかにアニメ
        if (prevFocusedCard !== newCardView) {
            prevFocusedCard?.let { oldV ->
                oldV.isSelected = false
                oldV.elevation = 0f
                oldV.animate()
                    .scaleX(1.0f)
                    .scaleY(1.0f)
                    .translationZ(0f)
                    .setDuration(130L)
                    .setInterpolator(smoothDecel)
                    .start()
            }
            newCardView?.let { v ->
                v.isSelected = true
                v.elevation = elevFocused
                v.animate()
                    .scaleX(1.045f)
                    .scaleY(1.045f)
                    .translationZ(elevFocused)
                    .setDuration(155L)
                    .setInterpolator(smoothDecel)
                    .start()
            }
            prevFocusedCard = newCardView
        }

        if (zone == ZONE_SHELF && shelfIdx in shelves.indices && newCardView != null) {
            val row = shelves[shelfIdx]
            val cardData = row.items[colIdx]
            lastFocusedCardData = cardData
            updateHeroPreview(cardData)

            row.hScroll.post {
                val targetX = if (colIdx == 0) {
                    0
                } else {
                    (newCardView.left - (row.hScroll.width - newCardView.width) / 2).coerceAtLeast(0)
                }
                if (animateScroll && kotlin.math.abs(row.hScroll.scrollX - targetX) > 2) {
                    hScrollAnim?.cancel()
                    hScrollAnim = ObjectAnimator.ofInt(row.hScroll, "scrollX", row.hScroll.scrollX, targetX).apply {
                        duration = 180L
                        interpolator = smoothDecel
                        start()
                    }
                } else {
                    row.hScroll.scrollTo(targetX, 0)
                }
            }
            binding.tvVerticalScroll.post {
                val targetY = (row.anchorView.top - dp(4)).coerceAtLeast(0)
                if (animateScroll && kotlin.math.abs(binding.tvVerticalScroll.scrollY - targetY) > 2) {
                    vScrollAnim?.cancel()
                    vScrollAnim = ObjectAnimator.ofInt(binding.tvVerticalScroll, "scrollY", binding.tvVerticalScroll.scrollY, targetY).apply {
                        duration = 210L
                        interpolator = smoothDecel
                        start()
                    }
                } else {
                    binding.tvVerticalScroll.scrollTo(0, targetY)
                }
            }
        }
    }

    private fun updateHeroPreview(item: TvCardData) {
        // 連打時のコマ落ちを防ぐため背景画像のみ軽くデバウンス＋クロスフェード切替
        if (item.thumbUrl.isNotBlank() && item.thumbUrl != lastHeroThumbUrl) {
            val targetUrl = item.thumbUrl
            heroBgJob?.cancel()
            heroBgJob = lifecycleScope.launch {
                delay(85L)
                lastHeroThumbUrl = targetUrl
                binding.ivTvHeroBg.load(targetUrl) {
                    crossfade(220)
                }
            }
        }

        binding.tvHeroBadge.text = when {
            item.isLive -> "LIVE配信中 · ${item.viewerCount}人視聴中"
            item.isSeries -> "シリーズ · 全${item.videoCount}話"
            else -> listOfNotNull(
                item.category.uppercase().takeIf { it.isNotBlank() },
                item.rating.takeIf { it.isNotBlank() },
                if (item.durationSec > 0) FormatUtils.duration(item.durationSec) else null,
                item.uploader.takeIf { it.isNotBlank() }
            ).joinToString(" · ").ifBlank { "STREAMCAST TV" }
        }
        binding.tvHeroTitle.text = item.title

        // 視聴進捗インジケータ（どこまで見たかをヒーローでも一目で表示）
        if (!item.isLive && !item.isSeries && (item.watched || item.progressRatio > 0.01f || item.resumeSec > 3.0)) {
            binding.tvHeroProgWrap.visibility = View.VISIBLE
            val pct = if (item.watched) 100 else (item.progressRatio * 100).toInt().coerceIn(2, 99)
            binding.pbTvHeroProg.progress = pct
            binding.tvHeroProgText.text = when {
                item.watched -> "✓ 視聴済み"
                item.durationSec > 0 -> {
                    val rem = (item.durationSec - item.resumeSec).coerceAtLeast(0.0)
                    "${FormatUtils.duration(item.resumeSec)} / ${FormatUtils.duration(item.durationSec)}（残り ${FormatUtils.duration(rem)}）"
                }
                else -> "${FormatUtils.duration(item.resumeSec)} まで視聴"
            }
        } else {
            binding.tvHeroProgWrap.visibility = View.GONE
        }

        binding.tvHeroDesc.text = when {
            item.matchSnippet.isNotBlank() -> "「${item.matchSnippet}」"
            item.description.isNotBlank() -> item.description
            item.uploader.isNotBlank() -> item.uploader
            else -> "StreamCast"
        }
    }

    private fun activateCurrentSelection() {
        if (zone == ZONE_RAIL) {
            val key = railItems[railIdx].key
            when (key) {
                "search" -> {
                    binding.tvChannelBar.visibility = View.GONE
                    binding.tvSearchBox.visibility = View.VISIBLE
                    binding.etTvSearch.requestFocus()
                }
                "shorts" -> {
                    binding.tvSearchBox.visibility = View.GONE
                    binding.tvChannelBar.visibility = View.GONE
                    loadAndShowShorts()
                }
                "party" -> showWatchPartyLauncher()
                "settings" -> showTvSettingsDialog()
                "qr" -> showAccountOrLoginDialog()
                else -> {
                    binding.tvSearchBox.visibility = View.GONE
                    binding.tvChannelBar.visibility = View.GONE
                    renderTab(key)
                }
            }
            return
        }

        if (shelfIdx !in shelves.indices) return
        val row = shelves[shelfIdx]
        val item = row.items.getOrNull(colIdx) ?: return
        when {
            item.isLive -> LiveActivity.open(this, item.id, item.title)
            item.isSeries -> openSeriesEpisodes(item)
            item.isShort -> openShortsPlayer(row.items, colIdx)
            else -> {
                // 字幕検索ヒットは該当秒数へ直ジャンプ、通常動画は途中なら続きから・視聴済みなら最初から
                val start = when {
                    item.matchSnippet.isNotBlank() && item.resumeSec > 0 -> item.resumeSec
                    item.watched -> -1.0
                    item.resumeSec > 3.0 -> item.resumeSec
                    else -> -2.0
                }
                openTvPlayer(item.id, start)
            }
        }
    }

    private fun openFocusedItemOptions() {
        if (zone != ZONE_SHELF || shelfIdx !in shelves.indices) return
        val item = shelves[shelfIdx].items.getOrNull(colIdx) ?: return
        if (item.isLive) {
            LiveActivity.open(this, item.id, item.title)
            return
        }
        if (item.isSeries) {
            openSeriesEpisodes(item)
            return
        }

        val actions = mutableListOf<Pair<String, () -> Unit>>()
        if (!item.watched && item.resumeSec > 3.0) {
            actions.add("▶ 続きから再生 (${FormatUtils.duration(item.resumeSec)})" to { openTvPlayer(item.id, item.resumeSec) })
            actions.add("↺ 最初から再生" to { openTvPlayer(item.id, -1.0) })
        } else {
            actions.add("▶ 再生する" to { openTvPlayer(item.id, -1.0) })
        }
        actions.add("同時視聴を開始" to {
            launchWatchPartyForVideo(item.id, item.title)
        })
        actions.add("マイリストに追加 / 削除" to {
            lifecycleScope.launch {
                val (_, msg) = api.toggleWatchlist(item.id)
                Toast.makeText(this@TvMainActivity, msg, Toast.LENGTH_SHORT).show()
                loadTvHome(silent = true)
            }
        })
        actions.add("高評価" to {
            lifecycleScope.launch {
                val (_, msg) = api.rateVideo(item.id, "like")
                Toast.makeText(this@TvMainActivity, msg, Toast.LENGTH_SHORT).show()
            }
        })
        actions.add("コメント" to { showVideoCommentsDialog(item.id, item.title) })
        if (item.uploaderId.isNotBlank()) {
            actions.add("チャンネルを開く" to {
                openChannelView(item.uploaderId, item.uploader)
            })
        }

        AlertDialog.Builder(this)
            .setTitle(item.title)
            .setItems(actions.map { it.first }.toTypedArray()) { _, which -> actions[which].second() }
            .setNegativeButton("閉じる", null)
            .show()
    }

    private fun showVideoCommentsDialog(videoId: String, title: String) {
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
            AlertDialog.Builder(this@TvMainActivity)
                .setTitle("コメント: $title")
                .setItems(lines.toTypedArray()) { _, which ->
                    if (which == 0) {
                        val et = EditText(this@TvMainActivity).apply { hint = "コメントを入力..." }
                        AlertDialog.Builder(this@TvMainActivity)
                            .setTitle("コメント投稿")
                            .setView(et)
                            .setPositiveButton("投稿") { _, _ ->
                                val txt = et.text.toString().trim()
                                if (txt.isNotBlank()) {
                                    lifecycleScope.launch {
                                        val (_, msg) = api.postComment(videoId, txt)
                                        Toast.makeText(this@TvMainActivity, msg, Toast.LENGTH_SHORT).show()
                                    }
                                }
                            }
                            .setNegativeButton("キャンセル", null)
                            .show()
                    }
                }
                .setNegativeButton("閉じる", null)
                .show()
        }
    }

    private fun openChannelView(channelId: String, fallbackName: String = "") {
        lifecycleScope.launch {
            val ch = api.getChannel(channelId)
            val vids = api.getChannelVideos(channelId)
            val pls = api.getChannelPlaylists(channelId)

            activeChannelId = channelId
            activeChannelName = StreamCastApi.safeStr(ch, "display_name", StreamCastApi.safeStr(ch, "username", fallbackName.ifBlank { "チャンネル" }))
            activeChannelSubscribed = ch?.optBoolean("is_subscribed", false) ?: false
            val subs = ch?.optInt("subscriber_count", 0) ?: 0
            val vCount = ch?.optInt("video_count", vids.length()) ?: vids.length()

            currentTab = "channel"
            binding.tvSearchBox.visibility = View.GONE
            binding.tvSectionLabel.text = "チャンネル: $activeChannelName"
            binding.tvChannelBar.visibility = View.VISIBLE
            binding.tvChannelInfo.text = "$activeChannelName  ·  登録者 ${subs}人  ·  動画 ${vCount}本"
            binding.btnTvChannelSub.text = if (activeChannelSubscribed) "登録済み ✓" else "チャンネル登録"

            clearShelves()
            addShelf("${activeChannelName} の動画", parseVideoCards(vids))
            addShelf("${activeChannelName} のシリーズ", parseSeriesCards(pls))
            if (shelves.isEmpty()) {
                addEmptyMessage("このチャンネルに動画がありません")
                zone = ZONE_RAIL
            } else {
                zone = ZONE_SHELF
                shelfIdx = 0
                colIdx = 0
            }
            binding.tvRowsContainer.post { applyFocusUi(animateScroll = false) }
        }
    }

    private fun loadAndShowShorts() {
        lifecycleScope.launch {
            val res = api.getShorts(limit = 30)
            val arr = res?.optJSONArray("items") ?: res?.optJSONArray("videos") ?: res?.optJSONArray("shorts")
            val list = parseVideoCards(arr).map { it.copy(isShort = true) }
            cachedShorts = list
            currentTab = "shorts"
            binding.tvSectionLabel.text = "ショート"
            clearShelves()
            if (list.isEmpty()) {
                addEmptyMessage("表示できるショート動画がありません")
                zone = ZONE_RAIL
            } else {
                // 2棚に分けて表示密度を上げる
                val chunk = list.chunked(15)
                addShelf("おすすめショート（決定で上下連続再生）", chunk[0])
                if (chunk.size > 1) addShelf("もっと見るショート", chunk[1])
                zone = ZONE_SHELF
                shelfIdx = 0
                colIdx = 0
            }
            binding.tvRowsContainer.post { applyFocusUi(animateScroll = false) }
        }
    }

    private fun openSeriesEpisodes(series: TvCardData) {
        lifecycleScope.launch {
            val details = api.getPlaylistDetails(series.id)
            val seasons = details?.optJSONArray("seasons")
            currentTab = "series"
            binding.tvChannelBar.visibility = View.GONE
            binding.tvSectionLabel.text = series.title
            clearShelves()

            var totalEps = 0
            if (seasons != null && seasons.length() > 0) {
                for (s in 0 until seasons.length()) {
                    val so = seasons.optJSONObject(s) ?: continue
                    val sTitle = StreamCastApi.safeStr(so, "title", "シーズン ${so.optInt("seasonNumber", s + 1)}")
                    val arr = so.optJSONArray("episodes") ?: so.optJSONArray("videos") ?: continue
                    val eps = parseVideoCards(arr)
                    if (eps.isNotEmpty()) {
                        val watchedCnt = eps.count { it.watched }
                        val header = if (watchedCnt > 0) "$sTitle（全${eps.size}話 · ${watchedCnt}話視聴済み）" else "$sTitle（全${eps.size}話）"
                        addShelf(header, eps)
                        totalEps += eps.size
                    }
                }
            }
            if (totalEps > 0) {
                zone = ZONE_SHELF
                shelfIdx = 0
                colIdx = 0
                binding.tvRowsContainer.post { applyFocusUi(animateScroll = false) }
            } else if (series.firstVideoId.isNotBlank()) {
                openTvPlayer(series.firstVideoId, -2.0)
            } else {
                addEmptyMessage("エピソードがありません")
                zone = ZONE_RAIL
                applyFocusUi()
            }
        }
    }

    private fun refreshProgressLookup() {
        progressLookup.clear()
        // 1. ローカル保存済みの最新進捗
        progressLookup.putAll(prefs.getLocalProgressMap())
        // 2. サーバー /api/user/watch-history
        for (i in 0 until cachedWatchHistory.length()) {
            val o = cachedWatchHistory.optJSONObject(i) ?: continue
            val id = StreamCastApi.safeStr(o, "id")
            val pos = o.optDouble("position", 0.0)
            val dur = o.optDouble("duration", 0.0)
            if (id.isNotBlank() && pos > 2.0) {
                val prev = progressLookup[id]
                if (prev == null || pos > prev.first) progressLookup[id] = pos to dur
            }
        }
        // 3. /api/app/tv/home の continueWatching / watchHistory
        val home = cachedHomeData
        if (home != null) {
            listOf("continueWatching", "watchHistory", "featured", "recent", "watchlist").forEach { key ->
                val arr = home.optJSONArray(key) ?: return@forEach
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i) ?: continue
                    val id = StreamCastApi.safeStr(o, "id")
                    val pos = o.optDouble("progressSec", 0.0)
                    val dur = o.optDouble("duration", 0.0)
                    if (id.isNotBlank() && pos > 2.0) {
                        val prev = progressLookup[id]
                        if (prev == null || pos > prev.first) progressLookup[id] = pos to dur
                    }
                }
            }
        }
    }

    private fun loadTvHome(silent: Boolean = false) {
        lifecycleScope.launch {
            val data = api.getTvHome()
            if (prefs.authToken.isNotBlank()) {
                val boot = api.getBootstrap()
                if (boot != null && !boot.optBoolean("authenticated", false)) {
                    prefs.authToken = ""
                    prefs.cachedUserJson = ""
                    cachedWatchHistory = JSONArray()
                    cachedProfiles = JSONArray()
                    com.streamcast.app.network.PresenceSessionManager.disconnect()
                    updateLoginLabel()
                    Toast.makeText(this@TvMainActivity, "セッションの有効期限が切れました。再ログインしてください", Toast.LENGTH_LONG).show()
                } else {
                    cachedWatchHistory = api.getWatchHistory(false)
                    boot?.optJSONArray("profiles")?.let { cachedProfiles = it }
                    boot?.optJSONObject("activeProfile")?.let { ap ->
                        val apName = StreamCastApi.safeStr(ap, "name")
                        if (apName.isNotBlank()) {
                            prefs.activeProfileName = apName
                            updateLoginLabel()
                        }
                    }
                }
            } else {
                cachedWatchHistory = JSONArray()
                cachedProfiles = JSONArray()
            }
            cachedHomeData = data
            hasLoadedOnce = true
            refreshProgressLookup()
            if (!silent) launchSplash?.dismiss(800L)

            if (data == null) {
                clearShelves()
                addEmptyMessage("サーバー (${prefs.serverUrl}) に接続できませんでした")
                zone = ZONE_RAIL
                applyFocusUi()
                return@launch
            }
            if (currentTab != "channel" && currentTab != "search" && currentTab != "shorts") {
                renderTab(currentTab)
            }
        }
    }

    private fun renderTab(tab: String) {
        currentTab = tab
        binding.tvChannelBar.visibility = View.GONE
        binding.tvSectionLabel.text = when (tab) {
            "live" -> "ライブ配信"
            "series" -> "シリーズ"
            "watchlist" -> "履歴・マイリスト"
            "shorts" -> "ショート"
            "search" -> "検索結果"
            else -> "ホーム"
        }
        val data = cachedHomeData ?: return
        refreshProgressLookup()
        clearShelves()

        when (tab) {
            "home" -> {
                addShelf("続けて観る", parseVideoCards(data.optJSONArray("continueWatching")))
                addShelf("ライブ配信中", parseLiveCards(data.optJSONArray("liveStreams")))
                val recCards = parseVideoCards(data.optJSONArray("recommended"))
                val featCards = parseVideoCards(data.optJSONArray("featured"))
                addShelf("あなたへのおすすめ", if (recCards.isNotEmpty()) recCards else featCards)
                addShelf("新着タイトル", parseVideoCards(data.optJSONArray("recent")))
                addShelf("マイリスト", parseVideoCards(data.optJSONArray("watchlist")))
                addShelf("シリーズ", parseSeriesCards(data.optJSONArray("series")))
                val cats = data.optJSONArray("categoryRows")
                if (cats != null) {
                    for (i in 0 until cats.length()) {
                        val cat = cats.optJSONObject(i) ?: continue
                        addShelf(cat.optString("name", "カテゴリ"), parseVideoCards(cat.optJSONArray("items")))
                    }
                }
            }
            "live" -> {
                addShelf("配信中のライブ", parseLiveCards(data.optJSONArray("liveStreams")))
                // ライブアーカイブがあれば合わせて表示
                val cats = data.optJSONArray("categoryRows")
                if (cats != null) {
                    for (i in 0 until cats.length()) {
                        val cat = cats.optJSONObject(i) ?: continue
                        if (cat.optString("slug") == "live" || cat.optString("name").contains("ライブ")) {
                            addShelf(cat.optString("name", "ライブアーカイブ"), parseVideoCards(cat.optJSONArray("items")))
                        }
                    }
                }
            }
            "series" -> addShelf("シリーズ・プレイリスト", parseSeriesCards(data.optJSONArray("series")))
            "watchlist" -> {
                addShelf("続けて観る", parseVideoCards(data.optJSONArray("continueWatching")))
                val histCards = parseVideoCards(data.optJSONArray("watchHistory")).ifEmpty { parseHistoryCards(cachedWatchHistory) }
                addShelf("視聴履歴（視聴済み含む）", histCards)
                addShelf("マイリスト", parseVideoCards(data.optJSONArray("watchlist")))
            }
        }

        if (shelves.isEmpty()) {
            addEmptyMessage(
                if (tab == "watchlist" && prefs.authToken.isBlank())
                    "左メニューの「ログイン」からログインすると視聴履歴・マイリストが表示されます"
                else
                    "表示できる作品がありません"
            )
            zone = ZONE_RAIL
            railIdx = railItems.indexOfFirst { it.key == tab }.coerceAtLeast(1)
        } else {
            zone = ZONE_SHELF
            shelfIdx = 0
            colIdx = 0
        }
        binding.tvRowsContainer.post { applyFocusUi(animateScroll = false) }
    }

    private fun runTvSearch(query: String) {
        val q = query.trim()
        if (q.isBlank()) {
            binding.tvSearchBox.visibility = View.GONE
            renderTab("home")
            return
        }
        lifecycleScope.launch {
            currentTab = "search"
            binding.tvChannelBar.visibility = View.GONE
            binding.tvSectionLabel.text = if (searchTranscriptMode) "字幕セリフ検索: $q" else "検索: $q"
            clearShelves()

            val list = if (searchTranscriptMode) {
                val arr = api.searchTranscript(q)
                parseTranscriptSearchCards(arr)
            } else {
                val data = api.searchVideos(q)
                parseVideoCards(data?.optJSONArray("videos") ?: data?.optJSONArray("items"))
            }

            if (list.isEmpty()) {
                addEmptyMessage("「$q」に一致する動画はありません")
                zone = ZONE_RAIL
            } else {
                val label = if (searchTranscriptMode) "字幕セリフ「$q」のヒット (${list.size}件・決定でその場面から再生)" else "「$q」の検索結果 (${list.size}件)"
                addShelf(label, list)
                zone = ZONE_SHELF
                shelfIdx = 0
                colIdx = 0
            }
            binding.etTvSearch.clearFocus()
            binding.tvRowsContainer.post { applyFocusUi(animateScroll = false) }
        }
    }

    private fun clearShelves() {
        hScrollAnim?.cancel()
        vScrollAnim?.cancel()
        prevFocusedCard = null
        binding.tvRowsContainer.removeAllViews()
        shelves.clear()
        rowCols.clear()
        shelfIdx = 0
        colIdx = 0
    }

    private fun addEmptyMessage(msg: String) {
        val tv = TextView(this).apply {
            text = msg
            textSize = 14f
            setTextColor(0xFF94A3B8.toInt())
            setPadding(dp(22), dp(28), dp(22), dp(28))
        }
        binding.tvRowsContainer.addView(tv)
    }

    private fun enrichWithProgress(id: String, durSec: Double, rawPos: Double, rawRatio: Float, rawWatched: Boolean): Triple<Double, Float, Boolean> {
        val local = progressLookup[id]
        val pos = maxOf(rawPos, local?.first ?: 0.0)
        val dur = if (durSec > 0) durSec else (local?.second ?: 0.0)
        val ratio = when {
            dur > 0 && pos > 0 -> (pos / dur).toFloat().coerceIn(0f, 1f)
            rawRatio > 0f -> rawRatio.coerceIn(0f, 1f)
            else -> 0f
        }
        val watched = rawWatched || (dur > 0 && (ratio >= 0.90f || pos >= (dur - 15.0).coerceAtLeast(10.0)))
        return Triple(pos, ratio, watched)
    }

    private fun parseVideoCards(arr: JSONArray?): List<TvCardData> {
        if (arr == null) return emptyList()
        val out = mutableListOf<TvCardData>()
        for (i in 0 until arr.length()) {
            val v = arr.optJSONObject(i) ?: continue
            val id = StreamCastApi.safeStr(v, "id")
            if (id.isBlank()) continue
            val dur = v.optDouble("duration", 0.0)
            val rawPos = v.optDouble("progressSec", v.optDouble("position", 0.0))
            val rawRatio = v.optDouble("progressRatio", 0.0).toFloat()
            val rawWatched = v.optBoolean("watched", v.optBoolean("is_completed", false))
            val (pos, ratio, watched) = enrichWithProgress(id, dur, rawPos, rawRatio, rawWatched)
            out.add(
                TvCardData(
                    id = id,
                    title = StreamCastApi.safeStr(v, "title", "無題"),
                    description = StreamCastApi.safeStr(v, "description"),
                    uploader = StreamCastApi.safeStr(v, "uploaderName", StreamCastApi.safeStr(v, "uploader_name")),
                    uploaderId = StreamCastApi.safeStr(v, "uploaderId", StreamCastApi.safeStr(v, "uploader_id")),
                    category = StreamCastApi.safeStr(v, "category", "movie"),
                    rating = StreamCastApi.safeStr(v, "rating", "G"),
                    views = v.optLong("views", 0L),
                    durationSec = dur,
                    thumbUrl = api.resolveImageUrl(id, StreamCastApi.safeStr(v, "thumbnailUrl", StreamCastApi.safeStr(v, "thumbnail"))),
                    resumeSec = pos,
                    progressRatio = ratio,
                    watched = watched
                )
            )
        }
        return out
    }

    private fun parseHistoryCards(arr: JSONArray?): List<TvCardData> = parseVideoCards(arr)

    private fun parseTranscriptSearchCards(arr: JSONArray?): List<TvCardData> {
        if (arr == null) return emptyList()
        val out = mutableListOf<TvCardData>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val id = StreamCastApi.safeStr(o, "video_id", StreamCastApi.safeStr(o, "id"))
            if (id.isBlank()) continue
            val startSec = o.optDouble("start_sec", o.optDouble("startSec", 0.0))
            val snippet = StreamCastApi.safeStr(o, "text", StreamCastApi.safeStr(o, "snippet"))
            val dur = o.optDouble("duration", 0.0)
            out.add(
                TvCardData(
                    id = id,
                    title = StreamCastApi.safeStr(o, "title", "動画"),
                    description = snippet,
                    uploader = StreamCastApi.safeStr(o, "uploader_name", StreamCastApi.safeStr(o, "uploaderName")),
                    uploaderId = StreamCastApi.safeStr(o, "uploader_id", StreamCastApi.safeStr(o, "uploaderId")),
                    durationSec = dur,
                    thumbUrl = api.resolveImageUrl(id, StreamCastApi.safeStr(o, "thumbnailUrl", StreamCastApi.safeStr(o, "thumbnail"))),
                    resumeSec = startSec,
                    progressRatio = if (dur > 0) (startSec / dur).toFloat().coerceIn(0f, 1f) else 0f,
                    matchSnippet = snippet
                )
            )
        }
        return out
    }

    private fun parseLiveCards(arr: JSONArray?): List<TvCardData> {
        if (arr == null) return emptyList()
        val out = mutableListOf<TvCardData>()
        for (i in 0 until arr.length()) {
            val l = arr.optJSONObject(i) ?: continue
            val id = StreamCastApi.safeStr(l, "id")
            if (id.isBlank()) continue
            out.add(
                TvCardData(
                    id = id,
                    title = StreamCastApi.safeStr(l, "title", "ライブ配信"),
                    description = StreamCastApi.safeStr(l, "description"),
                    uploader = StreamCastApi.safeStr(l, "uploaderName", StreamCastApi.safeStr(l, "username")),
                    durationSec = 0.0,
                    thumbUrl = api.resolveImageUrl(id, StreamCastApi.safeStr(l, "thumbnailUrl", StreamCastApi.safeStr(l, "thumbnail"))),
                    isLive = true,
                    viewerCount = l.optInt("viewerCount", l.optInt("viewers", 0))
                )
            )
        }
        return out
    }

    private fun parseSeriesCards(arr: JSONArray?): List<TvCardData> {
        if (arr == null) return emptyList()
        val out = mutableListOf<TvCardData>()
        for (i in 0 until arr.length()) {
            val s = arr.optJSONObject(i) ?: continue
            val id = StreamCastApi.safeStr(s, "id")
            if (id.isBlank()) continue
            val firstVid = StreamCastApi.safeStr(s, "firstVideoId", StreamCastApi.safeStr(s, "first_video_id"))
            out.add(
                TvCardData(
                    id = id,
                    title = StreamCastApi.safeStr(s, "title", "シリーズ"),
                    description = StreamCastApi.safeStr(s, "description"),
                    uploader = "シリーズ",
                    durationSec = 0.0,
                    thumbUrl = api.resolveImageUrl(firstVid.ifBlank { id }, StreamCastApi.safeStr(s, "thumbnailUrl", StreamCastApi.safeStr(s, "thumbnail"))),
                    isSeries = true,
                    videoCount = s.optInt("videoCount", s.optInt("video_count", 0)),
                    firstVideoId = firstVid
                )
            )
        }
        return out
    }

    private fun addShelf(title: String, items: List<TvCardData>) {
        if (items.isEmpty()) return

        val heading = TextView(this).apply {
            text = title
            textSize = 14f
            setTypeface(null, Typeface.BOLD)
            setTextColor(0xFFF8FAFC.toInt())
            setPadding(dp(20), dp(6), dp(16), dp(0))
        }
        binding.tvRowsContainer.addView(heading)

        val scroll = HorizontalScrollView(this).apply {
            isHorizontalScrollBarEnabled = false
            clipChildren = true
            clipToPadding = false
            descendantFocusability = HorizontalScrollView.FOCUS_BLOCK_DESCENDANTS
        }
        val row = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            clipChildren = false
            clipToPadding = false
            setPadding(dp(20), dp(10), dp(22), dp(12))
        }

        val myShelfIdx = shelves.size
        val cardViews = mutableListOf<View>()
        val inflater = LayoutInflater.from(this)
        items.forEachIndexed { idx, item ->
            val card = ItemTvCardBinding.inflate(inflater, row, false)
            card.root.isFocusable = false
            card.root.isFocusableInTouchMode = false
            card.tvCardTitle.text = item.title

            val meta = when {
                item.matchSnippet.isNotBlank() -> "${FormatUtils.duration(item.resumeSec)} · ${item.matchSnippet}"
                item.isLive -> "${item.uploader} · 配信中"
                item.isSeries -> "シリーズ · 全${item.videoCount}話"
                item.watched -> listOfNotNull("視聴済み", item.uploader.takeIf { it.isNotBlank() }).joinToString(" · ")
                item.resumeSec > 3.0 -> listOfNotNull("${FormatUtils.duration(item.resumeSec)}まで視聴", item.uploader.takeIf { it.isNotBlank() }).joinToString(" · ")
                else -> listOfNotNull(
                    item.uploader.takeIf { it.isNotBlank() },
                    if (item.views > 0) "${item.views}回視聴" else null
                ).joinToString(" · ").ifBlank { "StreamCast" }
            }
            card.tvCardMeta.text = meta

            // 右下バッジ (時間 / LIVE / 全○話)
            when {
                item.isLive -> {
                    card.tvCardBadge.text = "LIVE · ${item.viewerCount}人"
                    card.tvCardBadge.setBackgroundResource(R.drawable.bg_badge_live)
                    card.tvCardBadge.visibility = View.VISIBLE
                }
                item.isSeries -> {
                    card.tvCardBadge.text = "全${item.videoCount}話"
                    card.tvCardBadge.setBackgroundResource(R.drawable.bg_badge_dark)
                    card.tvCardBadge.visibility = View.VISIBLE
                }
                item.durationSec > 0 -> {
                    card.tvCardBadge.text = FormatUtils.duration(item.durationSec)
                    card.tvCardBadge.setBackgroundResource(R.drawable.bg_badge_dark)
                    card.tvCardBadge.visibility = View.VISIBLE
                }
                else -> card.tvCardBadge.visibility = View.GONE
            }

            // 左上視聴状態バッジ + 下端シアン進捗バー (どこまで見たか一目瞭然!)
            when {
                item.matchSnippet.isNotBlank() -> {
                    card.tvCardWatchState.text = "セリフ ${FormatUtils.duration(item.resumeSec)}"
                    card.tvCardWatchState.setBackgroundResource(R.drawable.bg_tv_badge_resume)
                    card.tvCardWatchState.visibility = View.VISIBLE
                    card.pbTvCardProg.visibility = View.GONE
                }
                !item.isLive && !item.isSeries && item.watched -> {
                    card.tvCardWatchState.text = "✓ 視聴済み"
                    card.tvCardWatchState.setBackgroundResource(R.drawable.bg_tv_badge_watched)
                    card.tvCardWatchState.visibility = View.VISIBLE
                    card.pbTvCardProg.visibility = View.VISIBLE
                    card.pbTvCardProg.progress = 100
                }
                !item.isLive && !item.isSeries && (item.progressRatio > 0.01f || item.resumeSec > 3.0) -> {
                    val rem = if (item.durationSec > item.resumeSec) FormatUtils.duration(item.durationSec - item.resumeSec) else ""
                    card.tvCardWatchState.text = if (rem.isNotBlank()) "残り $rem" else "${(item.progressRatio * 100).toInt()}%"
                    card.tvCardWatchState.setBackgroundResource(R.drawable.bg_tv_badge_resume)
                    card.tvCardWatchState.visibility = View.VISIBLE
                    card.pbTvCardProg.visibility = View.VISIBLE
                    card.pbTvCardProg.progress = (item.progressRatio * 100).toInt().coerceIn(4, 99)
                }
                else -> {
                    card.tvCardWatchState.visibility = View.GONE
                    card.pbTvCardProg.visibility = View.GONE
                }
            }

            if (item.thumbUrl.isNotBlank()) {
                card.ivTvThumb.load(item.thumbUrl) {
                    crossfade(140)
                }
            }

            card.root.setOnClickListener {
                zone = ZONE_SHELF
                shelfIdx = myShelfIdx
                colIdx = idx
                applyFocusUi()
                activateCurrentSelection()
            }
            card.root.setOnLongClickListener {
                zone = ZONE_SHELF
                shelfIdx = myShelfIdx
                colIdx = idx
                applyFocusUi()
                openFocusedItemOptions()
                true
            }
            cardViews.add(card.root)
            row.addView(card.root)
        }

        scroll.addView(row)
        binding.tvRowsContainer.addView(scroll)
        shelves.add(ShelfRow(title, items, cardViews, scroll, heading))
        rowCols.add(0)
    }

    private fun openTvPlayer(
        videoId: String,
        startSec: Double = -2.0,
        partyRoomId: String = "",
        partyUrl: String = "",
        showPartyQr: Boolean = false
    ) {
        playerLauncher.launch(Intent(this, TvPlayerActivity::class.java).apply {
            putExtra("video_id", videoId)
            putExtra("start_sec", startSec)
            if (partyRoomId.isNotBlank()) putExtra("party_room_id", partyRoomId)
            if (partyUrl.isNotBlank()) putExtra("party_url", partyUrl)
            if (showPartyQr) putExtra("show_party_qr", true)
        })
    }

    private fun openShortsPlayer(items: List<TvCardData>, startIndex: Int) {
        val ids = ArrayList(items.map { it.id })
        playerLauncher.launch(Intent(this, TvPlayerActivity::class.java).apply {
            putExtra("video_id", items[startIndex].id)
            putExtra("start_sec", -1.0)
            putStringArrayListExtra("shorts_ids", ids)
            putExtra("shorts_index", startIndex)
        })
    }

    // ─── ウォッチパーティー（左レール1発アクセス・QRコード＋ルームコード両対応） ───

    private fun showWatchPartyLauncher() {
        val focused = lastFocusedCardData?.takeIf { !it.isLive && !it.isSeries && it.id.isNotBlank() }
        val options = mutableListOf<Pair<String, () -> Unit>>()
        if (focused != null) {
            options.add("「${focused.title}」で同時視聴ルームを作成（QR表示）" to {
                launchWatchPartyForVideo(focused.id, focused.title)
            })
        }
        options.add("動画を選んで同時視聴ルームを作成（QR表示）" to {
            showVideoPickerForWatchParty()
        })
        options.add("ルームコードから参加（手入力）" to {
            promptJoinWatchPartyByCode()
        })

        AlertDialog.Builder(this)
            .setTitle("ウォッチパーティー（同時視聴）")
            .setItems(options.map { it.first }.toTypedArray()) { _, which -> options[which].second() }
            .setNegativeButton("閉じる", null)
            .show()
    }

    private fun showVideoPickerForWatchParty() {
        val candidates = mutableListOf<TvCardData>()
        shelves.forEach { sh ->
            sh.items.forEach { it ->
                if (!it.isLive && !it.isSeries && candidates.none { c -> c.id == it.id }) {
                    candidates.add(it)
                }
            }
        }
        val list = candidates.take(20)
        if (list.isEmpty()) {
            Toast.makeText(this, "選択できる動画がありません", Toast.LENGTH_SHORT).show()
            return
        }
        AlertDialog.Builder(this)
            .setTitle("同時視聴する動画を選択")
            .setItems(list.map { it.title }.toTypedArray()) { _, which ->
                val v = list[which]
                launchWatchPartyForVideo(v.id, v.title)
            }
            .setNegativeButton("戻る", null)
            .show()
    }

    private fun launchWatchPartyForVideo(videoId: String, videoTitle: String) {
        lifecycleScope.launch {
            val res = api.createWatchParty(videoId)
            val roomId = StreamCastApi.safeStr(res, "roomId")
            val relUrl = StreamCastApi.safeStr(res, "url")
            if (roomId.isBlank()) {
                Toast.makeText(this@TvMainActivity, "ウォッチパーティーの作成に失敗しました", Toast.LENGTH_SHORT).show()
                return@launch
            }
            val fullUrl = if (relUrl.startsWith("http")) relUrl else "${prefs.serverUrl}$relUrl"
            // TVプレイヤーを即起動してホストとしてルームに正式参加しながらQRコードを表示！
            // （これによりスマホがQRを読み込んだ瞬間に2人参加＋即リアルタイム同期される）
            openTvPlayer(
                videoId = videoId,
                startSec = -2.0,
                partyRoomId = roomId,
                partyUrl = fullUrl,
                showPartyQr = true
            )
        }
    }

    private fun promptJoinWatchPartyByCode() {
        val et = EditText(this).apply {
            hint = "例: wp_xxxxxxxxxxxx または 招待URL"
            setSingleLine(true)
        }
        AlertDialog.Builder(this)
            .setTitle("ルームコードまたはURLで参加")
            .setView(et)
            .setPositiveButton("同時視聴に参加") { _, _ ->
                val raw = et.text.toString().trim()
                if (raw.isBlank()) return@setPositiveButton
                val vidMatch = Regex("[?&]id=([A-Za-z0-9_-]+)").find(raw)
                val partyMatch = Regex("[?&]party=([A-Za-z0-9_-]+)").find(raw)
                val vid = vidMatch?.groupValues?.get(1) ?: (lastFocusedCardData?.takeIf { !it.isLive && !it.isSeries }?.id ?: "")
                val roomId = partyMatch?.groupValues?.get(1) ?: raw
                if (vid.isNotBlank()) {
                    val fullUrl = "${prefs.serverUrl}/video/watch.html?id=$vid&party=$roomId"
                    openTvPlayer(
                        videoId = vid,
                        startSec = -2.0,
                        partyRoomId = roomId,
                        partyUrl = fullUrl,
                        showPartyQr = false
                    )
                } else {
                    Toast.makeText(this, "先に動画を1つ選択するか、動画ID付きのURLを入力してください", Toast.LENGTH_LONG).show()
                }
            }
            .setNegativeButton("キャンセル", null)
            .show()
    }

    // ─── TV 設定・字幕見た目・アップデート確認 (Web版相当・リモコン完結) ───

    private fun showTvSettingsDialog() {
        val qLabel = if (prefs.wifiMaxQualityHeight > 0) "${prefs.wifiMaxQualityHeight}p まで" else "自動 (最高画質)"
        val items = arrayOf(
            "データ最新化 (ホームを再読み込み)",
            "アプリのアップデートを確認",
            "最大再生画質: $qLabel",
            "デフォルト再生速度: ${prefs.defaultPlaybackSpeed}x",
            "シーク送り/戻し秒数: ${prefs.seekIncrementSec}秒",
            "次の動画・次話を自動再生: ${if (prefs.autoPlayNext) "ON" else "OFF"}",
            "OP/ED自動スキップ: ${if (prefs.autoSkipIntro) "ON" else "OFF"}",
            "デフォルト字幕表示: ${if (prefs.defaultSubtitlesEnabled) "ON" else "OFF"}",
            "字幕の見た目・サイズ・色・高さ設定 (アカウント同期)",
            "低速回線クイック再生: ${if (prefs.lowBandwidthFastStart) "ON" else "OFF"}",
            "サーバーURL変更 (${prefs.serverUrl})"
        )
        AlertDialog.Builder(this)
            .setTitle("TV 設定・アップデート")
            .setItems(items) { _, which ->
                when (which) {
                    0 -> {
                        loadTvHome(silent = true)
                        Toast.makeText(this, "最新データを読み込み中...", Toast.LENGTH_SHORT).show()
                    }
                    1 -> AppUpdater.checkAndPrompt(this, lifecycleScope, silentIfUpToDate = false)
                    2 -> {
                        val opts = arrayOf("自動 (最高画質)", "1080p まで", "720p まで", "480p まで", "360p まで")
                        val vals = intArrayOf(0, 1080, 720, 480, 360)
                        AlertDialog.Builder(this).setTitle("最大再生画質").setItems(opts) { _, w ->
                            prefs.wifiMaxQualityHeight = vals[w]
                            Toast.makeText(this, "画質上限: ${opts[w]}", Toast.LENGTH_SHORT).show()
                        }.show()
                    }
                    3 -> {
                        val opts = arrayOf("0.75x", "1.0x (標準)", "1.25x", "1.5x", "1.75x", "2.0x")
                        val vals = floatArrayOf(0.75f, 1.0f, 1.25f, 1.5f, 1.75f, 2.0f)
                        AlertDialog.Builder(this).setTitle("デフォルト再生速度").setItems(opts) { _, w ->
                            prefs.defaultPlaybackSpeed = vals[w]
                            Toast.makeText(this, "再生速度: ${opts[w]}", Toast.LENGTH_SHORT).show()
                        }.show()
                    }
                    4 -> {
                        val opts = arrayOf("5秒", "10秒 (標準)", "15秒", "30秒")
                        val vals = intArrayOf(5, 10, 15, 30)
                        AlertDialog.Builder(this).setTitle("シーク秒数").setItems(opts) { _, w ->
                            prefs.seekIncrementSec = vals[w]
                            Toast.makeText(this, "シーク秒数: ${opts[w]}", Toast.LENGTH_SHORT).show()
                        }.show()
                    }
                    5 -> {
                        prefs.autoPlayNext = !prefs.autoPlayNext
                        Toast.makeText(this, "自動次話再生: ${if (prefs.autoPlayNext) "ON" else "OFF"}", Toast.LENGTH_SHORT).show()
                    }
                    6 -> {
                        prefs.autoSkipIntro = !prefs.autoSkipIntro
                        Toast.makeText(this, "OP/ED自動スキップ: ${if (prefs.autoSkipIntro) "ON" else "OFF"}", Toast.LENGTH_SHORT).show()
                    }
                    7 -> {
                        prefs.defaultSubtitlesEnabled = !prefs.defaultSubtitlesEnabled
                        Toast.makeText(this, "デフォルト字幕: ${if (prefs.defaultSubtitlesEnabled) "ON" else "OFF"}", Toast.LENGTH_SHORT).show()
                    }
                    8 -> {
                        val engine = CustomSubtitleEngine(this, api)
                        lifecycleScope.launch {
                            engine.syncFromServer()
                            engine.showStyleDialog(this@TvMainActivity, lifecycleScope) {}
                        }
                    }
                    9 -> {
                        prefs.lowBandwidthFastStart = !prefs.lowBandwidthFastStart
                        Toast.makeText(this, "低速回線クイック再生: ${if (prefs.lowBandwidthFastStart) "ON" else "OFF"}", Toast.LENGTH_SHORT).show()
                    }
                    10 -> {
                        val et = EditText(this).apply { setText(prefs.serverUrl) }
                        AlertDialog.Builder(this)
                            .setTitle("サーバーURL")
                            .setView(et)
                            .setPositiveButton("保存") { _, _ ->
                                val u = et.text.toString().trim()
                                if (u.startsWith("http")) {
                                    prefs.serverUrl = u
                                    loadTvHome(silent = true)
                                }
                            }
                            .setNegativeButton("キャンセル", null)
                            .show()
                    }
                }
            }
            .setNegativeButton("閉じる", null)
            .show()
    }

    // ─── アカウント・プロフィール切替・TVかんたんログイン ───

    private fun showAccountOrLoginDialog() {
        if (prefs.authToken.isBlank()) {
            startQrLoginFlow()
            return
        }
        val items = mutableListOf<Pair<String, () -> Unit>>()
        if (cachedProfiles.length() > 0) {
            items.add("プロフィールを切り替え（現在: ${prefs.activeProfileName.ifBlank { "標準" }}）" to { showProfilePickerDialog() })
        }
        items.add("別アカウントでログイン（TV認証コード発行）" to { startQrLoginFlow() })
        items.add("ログアウト" to {
            prefs.clearSession()
            updateLoginLabel()
            remoteClient.disconnect()
            loadTvHome(silent = true)
            Toast.makeText(this, "ログアウトしました", Toast.LENGTH_SHORT).show()
        })
        AlertDialog.Builder(this)
            .setTitle("アカウント・プロフィール")
            .setItems(items.map { it.first }.toTypedArray()) { _, w -> items[w].second() }
            .setNegativeButton("閉じる", null)
            .show()
    }

    private fun showProfilePickerDialog() {
        val list = mutableListOf<Triple<Int, String, Boolean>>()
        for (i in 0 until cachedProfiles.length()) {
            val p = cachedProfiles.optJSONObject(i) ?: continue
            list.add(Triple(p.optInt("id", 0), StreamCastApi.safeStr(p, "name", "プロフィール"), p.optInt("is_kids", 0) == 1))
        }
        if (list.isEmpty()) {
            Toast.makeText(this, "利用可能なプロフィールがありません", Toast.LENGTH_SHORT).show()
            return
        }
        val labels = list.map { (id, name, kids) ->
            val mark = if (id == prefs.activeProfileId) "✓ " else ""
            val tag = if (kids) " [キッズ]" else ""
            "$mark$name$tag"
        }.toTypedArray()
        AlertDialog.Builder(this)
            .setTitle("プロフィールを選択")
            .setItems(labels) { _, w ->
                val (id, name, _) = list[w]
                prefs.activeProfileId = id
                prefs.activeProfileName = name
                updateLoginLabel()
                Toast.makeText(this, "プロフィールを「$name」に切り替えました", Toast.LENGTH_SHORT).show()
                loadTvHome(silent = true)
            }
            .setNegativeButton("キャンセル", null)
            .show()
    }

    private fun startQrLoginFlow() {
        lifecycleScope.launch {
            val res = api.createTvLoginCode()
            val deviceCode = StreamCastApi.safeStr(res, "deviceCode")
            val userCode = StreamCastApi.safeStr(res, "userCode")
            val verifyUrl = StreamCastApi.safeStr(res, "verificationUrl", "${prefs.serverUrl}/video/tv-activate.html")

            if (deviceCode.isBlank() || userCode.isBlank()) {
                Toast.makeText(this@TvMainActivity, "ログインコードの取得に失敗しました (${prefs.serverUrl})", Toast.LENGTH_LONG).show()
                return@launch
            }

            val qrTargetUrl = if (verifyUrl.contains("code=")) verifyUrl else "${verifyUrl.substringBefore("?")}?code=$userCode"
            val qrView = TvQrHelper.buildTvQrContentView(
                context = this@TvMainActivity,
                qrUrl = qrTargetUrl,
                codeLabel = "認証コード（手入力でもログイン可能）",
                codeValue = userCode,
                subtitle = "スマホのカメラでQRコードを読み込むか、\n下記URLを開いて認証コードを入力してください。",
                footerNote = "承認されると自動的にログインが完了します..."
            )

            val dlg = AlertDialog.Builder(this@TvMainActivity)
                .setTitle("TV かんたんログイン（QR / コード対応）")
                .setView(qrView)
                .setNegativeButton("閉じる", null)
                .show()

            repeat(120) {
                if (!dlg.isShowing || isDestroyed || isFinishing) return@launch
                delay(3000L)
                val poll = api.pollTvLoginCode(deviceCode) ?: return@repeat
                val status = StreamCastApi.safeStr(poll, "status")
                if (status == "approved") {
                    val tok = StreamCastApi.safeStr(poll, "token")
                    if (tok.isNotBlank()) {
                        prefs.authToken = tok
                        poll.optJSONObject("user")?.let { prefs.cachedUserJson = it.toString() }
                        dlg.dismiss()
                        updateLoginLabel()
                        Toast.makeText(this@TvMainActivity, "ログインしました", Toast.LENGTH_SHORT).show()
                        remoteClient.disconnect()
                        remoteClient.connect()
                        loadTvHome(silent = true)
                        return@launch
                    }
                } else if (status == "expired") {
                    dlg.dismiss()
                    Toast.makeText(this@TvMainActivity, "認証コードの有効期限が切れました。もう一度お試しください", Toast.LENGTH_LONG).show()
                    return@launch
                }
            }
        }
    }

    companion object {
        private const val ZONE_RAIL = 0
        private const val ZONE_SHELF = 1
    }
}
