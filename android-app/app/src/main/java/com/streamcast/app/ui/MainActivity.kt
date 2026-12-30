package com.streamcast.app.ui

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.LayoutInflater
import android.view.MotionEvent
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.SeekBar
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.annotation.OptIn
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackParameters
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.recyclerview.widget.GridLayoutManager
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.PagerSnapHelper
import androidx.recyclerview.widget.RecyclerView
import coil.load
import com.google.android.material.bottomsheet.BottomSheetDialog
import com.google.android.material.chip.Chip
import com.streamcast.app.R
import com.streamcast.app.audio.AudioDspEngine
import com.streamcast.app.audio.BackgroundAudioService
import com.streamcast.app.audio.MusicPlayerActivity
import com.streamcast.app.databinding.ActivityMainBinding
import com.streamcast.app.databinding.DialogLoginBinding
import com.streamcast.app.databinding.DialogShortsCommentsBinding
import com.streamcast.app.databinding.ItemCommentBinding
import com.streamcast.app.databinding.ItemHeroCardBinding
import com.streamcast.app.databinding.ItemHomeSectionBinding
import com.streamcast.app.databinding.ItemOfflineVideoBinding
import com.streamcast.app.databinding.ItemShortPageBinding
import com.streamcast.app.databinding.ItemVideoCardBinding
import com.streamcast.app.model.CommentItem
import com.streamcast.app.model.FormatUtils
import com.streamcast.app.model.HomeSection
import com.streamcast.app.model.UserProfileInfo
import com.streamcast.app.model.VideoCardItem
import com.streamcast.app.network.NetworkPolicyMonitor
import com.streamcast.app.network.NetworkPolicyState
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.network.WatchPartySessionManager
import com.streamcast.app.offline.OfflineDownloadManager
import com.streamcast.app.offline.OfflinePlayerActivity
import com.streamcast.app.offline.OfflineRepository
import com.streamcast.app.offline.OfflineVideoItem
import com.streamcast.app.player.MiniPlayerHolder
import com.streamcast.app.prefs.AppPrefs
import com.streamcast.app.tv.TvMainActivity
import com.streamcast.app.update.AppUpdater
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

/**
 * スマホ・タブレット向け 100% ネイティブ Material 3 アプリケーション。
 * ホーム・ショート・オフライン・ライブラリ・アカウント・検索・動画再生をすべてネイティブUI＋Media3 ExoPlayerで構成し、
 * タブレット (sw600dp以上) では自動的に NavigationRail とマルチカラムレイアウトへ最適化します。
 */
class MainActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMainBinding
    private lateinit var prefs: AppPrefs
    private lateinit var api: StreamCastApi
    private lateinit var offlineRepo: OfflineRepository
    private lateinit var offlineManager: OfflineDownloadManager
    private var netMonitor: NetworkPolicyMonitor? = null
    private var launchSplash: LaunchSplashHelper? = null

    private var currentPolicy: NetworkPolicyState = NetworkPolicyState("wifi", 0, false)
    private var currentTabId: Int = R.id.nav_home
    private var userInfo: UserProfileInfo = UserProfileInfo()

    // Home state
    private var allHomeSections: List<HomeSection> = emptyList()
    private var selectedCategorySlug: String = "all"
    private val heroAdapter = HeroAdapter()
    private val homeSectionAdapter = HomeSectionAdapter()
    private val librarySectionAdapter = HomeSectionAdapter()

    // Offline tab state
    private val offlineTabAdapter = OfflineTabAdapter()

    // Shorts native ExoPlayer state
    private val shortsAdapter = ShortsAdapter()
    private var shortsPlayer: ExoPlayer? = null
    private var shortsItems: MutableList<VideoCardItem> = mutableListOf()
    private var activeShortPos: Int = -1
    private var shortsSeekJob: Job? = null
    private var shortsLoadedOnce: Boolean = false

    private val dlListener: () -> Unit = {
        runOnUiThread { if (!isDestroyed && !isFinishing) reloadOfflineTab() }
    }

    private val bgAudioListener: (BackgroundAudioService.BgAudioState) -> Unit = { st ->
        runOnUiThread {
            if (isDestroyed || isFinishing) return@runOnUiThread
            if (st.active) {
                binding.bgAudioMiniBar.visibility = View.VISIBLE
                binding.bgAudioTitle.text = st.title
                val fmt = st.formatLabel.ifBlank { if (st.isPlaying) "音楽再生中" else "一時停止" }
                binding.bgAudioSub.text = "${st.artist} · $fmt"
                binding.bgAudioToggle.setImageResource(if (st.isPlaying) R.drawable.ic_pause else R.drawable.ic_play)
            } else {
                binding.bgAudioMiniBar.visibility = View.GONE
            }
        }
    }

    private val notifPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) {}

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = AppPrefs(this)

        // Android TV 端末は TV 専用 Leanback リモコン画面へ自動ルーティング
        if (prefs.isTvDevice()) {
            startActivity(Intent(this, TvMainActivity::class.java))
            finish()
            return
        }

        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)
        launchSplash = LaunchSplashHelper.attach(this, isTv = false)
        WindowInsetsHelper.applySystemBarPadding(binding.topAppBar, applyTop = true, applyBottom = false)
        WindowInsetsHelper.applySystemBarPadding(binding.bottomNav, applyTop = false, applyBottom = true)
        WindowInsetsHelper.applySystemBarPadding(binding.tabletNavRail, applyTop = true, applyBottom = true, applyLeft = true, applyRight = false)

        api = StreamCastApi(prefs)
        offlineRepo = OfflineRepository(this)
        offlineManager = OfflineDownloadManager(this, prefs, api, offlineRepo)

        setupAdaptiveNavigation()
        setupTopAppBar()
        setupHomeViews()
        setupShortsViews()
        setupOfflineTabViews()
        setupLibraryTabViews()
        setupAccountTabViews()
        setupMiniAudioDock()
        requestNotifPermissionIfNeeded()
        restoreCachedUser()

        netMonitor = NetworkPolicyMonitor(this, prefs) { policy ->
            currentPolicy = policy
            runOnUiThread {
                if (isDestroyed || isFinishing) return@runOnUiThread
                updateNetworkPill(policy)
                applyShortsQualityCap()
            }
        }

        if (netMonitor?.currentState()?.networkType == "offline") {
            selectTab(R.id.nav_offline)
            launchSplash?.dismiss(750L)
            Toast.makeText(this, "オフラインのため保存済みライブラリを表示します", Toast.LENGTH_SHORT).show()
        } else {
            loadBootstrapAndHome()
            AppUpdater.checkAndPrompt(this, lifecycleScope, silentIfUpToDate = true)
        }
        handleDeepLinkIntent(intent)
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleDeepLinkIntent(intent)
    }

    private var pendingGoogleBridgeCode: String = ""
    private var pendingGoogleBridgeSecret: String = ""
    private var activeLoginDialog: AlertDialog? = null

    private fun handleDeepLinkIntent(inIntent: Intent?) {
        val uri = inIntent?.data ?: return
        inIntent.data = null
        routeDeepLinkUri(uri)
    }

    private fun routeDeepLinkUri(uri: Uri) {
        val scheme = uri.scheme?.lowercase().orEmpty()
        if (scheme == "streamcast") {
            val action = uri.host?.lowercase().orEmpty().ifBlank {
                uri.pathSegments.firstOrNull()?.lowercase().orEmpty()
            }
            when (action) {
                "auth-done" -> {
                    val code = pendingGoogleBridgeCode
                    val secret = pendingGoogleBridgeSecret
                    if (code.isNotBlank() && secret.isNotBlank()) {
                        lifecycleScope.launch {
                            val poll = api.pollNativeAuthBridge(code, secret)
                            val tok = StreamCastApi.safeStr(poll, "accessToken")
                            if (StreamCastApi.safeStr(poll, "status") == "ready" && tok.isNotBlank()) {
                                prefs.authToken = tok
                                pendingGoogleBridgeCode = ""
                                pendingGoogleBridgeSecret = ""
                                try { activeLoginDialog?.dismiss() } catch (_: Exception) {}
                                activeLoginDialog = null
                                Toast.makeText(this@MainActivity, "Google アカウントでログインしました", Toast.LENGTH_SHORT).show()
                                loadBootstrapAndHome()
                            } else {
                                loadBootstrapAndHome()
                            }
                        }
                    } else {
                        loadBootstrapAndHome()
                    }
                    return
                }
                "open" -> {
                    val inner = uri.getQueryParameter("url")?.trim().orEmpty()
                    if (inner.startsWith("http", ignoreCase = true)) {
                        try { routeDeepLinkUri(Uri.parse(inner)) } catch (_: Exception) {}
                    }
                    return
                }
                "watch" -> {
                    val vid = uri.getQueryParameter("id")?.trim().orEmpty()
                    val party = uri.getQueryParameter("party")?.trim().orEmpty()
                    if (vid.isNotBlank()) {
                        launchSplash?.dismiss(0L)
                        if (party.isNotBlank()) WatchActivity.openParty(this, vid, "", party)
                        else WatchActivity.open(this, vid, "")
                    }
                    return
                }
                "channel" -> {
                    val cid = uri.getQueryParameter("id")?.trim().orEmpty()
                    if (cid.isNotBlank()) {
                        launchSplash?.dismiss(0L)
                        ChannelActivity.open(this, cid, "")
                    }
                    return
                }
                "playlist" -> {
                    val pid = uri.getQueryParameter("id")?.trim().orEmpty()
                    if (pid.isNotBlank()) {
                        launchSplash?.dismiss(0L)
                        PlaylistActivity.open(this, pid, "")
                    }
                    return
                }
                "live" -> {
                    val lid = uri.getQueryParameter("id")?.trim().orEmpty()
                    launchSplash?.dismiss(0L)
                    if (lid.isNotBlank()) LiveActivity.open(this, lid, "")
                    else startActivity(Intent(this, LiveActivity::class.java))
                    return
                }
                "shorts" -> {
                    launchSplash?.dismiss(0L)
                    selectTab(R.id.nav_shorts)
                    return
                }
                "search" -> {
                    launchSplash?.dismiss(0L)
                    startActivity(Intent(this, SearchActivity::class.java))
                    return
                }
                "home", "" -> {
                    selectTab(R.id.nav_home)
                    return
                }
            }
            return
        }

        if (scheme == "http" || scheme == "https") {
            // ?noapp=1 / ?web=1 / ?browser=1 / ?stay=1 が付いている場合はアプリ起動を抑止して外部ブラウザへ戻す
            val stayWeb = listOf("noapp", "web", "no_app", "browser", "stay").any { key ->
                val raw = uri.getQueryParameter(key)
                if (raw != null) {
                    val v = raw.trim().lowercase()
                    v != "0" && v != "false" && v != "off"
                } else {
                    uri.queryParameterNames.contains(key)
                }
            }
            if (stayWeb) {
                try {
                    val probe = Intent(Intent.ACTION_VIEW, Uri.parse("https://example.com"))
                    val browserPkg = packageManager.queryIntentActivities(probe, 0)
                        .mapNotNull { it.activityInfo?.packageName }
                        .firstOrNull { it != packageName }
                    val webIntent = Intent(Intent.ACTION_VIEW, uri).apply {
                        addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
                        if (!browserPkg.isNullOrBlank()) setPackage(browserPkg)
                    }
                    startActivity(webIntent)
                    finish()
                    return
                } catch (_: Exception) {}
            }
            val path = uri.path.orEmpty()
            when {
                path.endsWith("/watch.html") -> {
                    val vid = uri.getQueryParameter("id")?.trim().orEmpty()
                    val party = uri.getQueryParameter("party")?.trim().orEmpty()
                    if (vid.isNotBlank()) {
                        launchSplash?.dismiss(0L)
                        if (party.isNotBlank()) WatchActivity.openParty(this, vid, "", party)
                        else WatchActivity.open(this, vid, "")
                    }
                }
                path.endsWith("/channel.html") -> {
                    val cid = uri.getQueryParameter("id")?.trim().orEmpty()
                    if (cid.isNotBlank()) {
                        launchSplash?.dismiss(0L)
                        ChannelActivity.open(this, cid, "")
                    }
                }
                path.endsWith("/playlist.html") -> {
                    val pid = uri.getQueryParameter("id")?.trim().orEmpty()
                    if (pid.isNotBlank()) {
                        launchSplash?.dismiss(0L)
                        PlaylistActivity.open(this, pid, "")
                    }
                }
                path.endsWith("/live.html") -> {
                    val lid = uri.getQueryParameter("id")?.trim().orEmpty()
                    launchSplash?.dismiss(0L)
                    if (lid.isNotBlank()) LiveActivity.open(this, lid, "")
                    else startActivity(Intent(this, LiveActivity::class.java))
                }
                path.endsWith("/shorts.html") -> {
                    launchSplash?.dismiss(0L)
                    selectTab(R.id.nav_shorts)
                }
                path.endsWith("/search.html") -> {
                    launchSplash?.dismiss(0L)
                    startActivity(Intent(this, SearchActivity::class.java))
                }
                else -> {
                    selectTab(R.id.nav_home)
                }
            }
        }
    }

    private var miniProgressJob: Job? = null

    private val wpSessionListener: (WatchPartySessionManager.Snapshot) -> Unit = { snap ->
        runOnUiThread {
            if (isDestroyed || isFinishing) return@runOnUiThread
            if (snap.active) {
                val role = if (snap.isHost) "ホスト" else "ゲスト"
                val titlePart = snap.videoTitle.takeIf { it.isNotBlank() }?.let { " · $it" } ?: ""
                binding.tvHomeWpStatus.text = "Watch Party 参加中 (${snap.memberCount}人/$role)$titlePart"
                binding.homeWatchPartyBar.visibility = View.VISIBLE
            } else {
                binding.homeWatchPartyBar.visibility = View.GONE
            }
        }
    }

    private val miniPlayerListener: (MiniPlayerHolder.State) -> Unit = { st ->
        runOnUiThread {
            if (isDestroyed || isFinishing) return@runOnUiThread
            if (st.active) {
                binding.homeMiniPlayerBar.visibility = View.VISIBLE
                binding.tvMiniVideoTitle.text = st.title.ifBlank { "再生中" }
                val wpPrefix = if (WatchPartySessionManager.isActive()) "Watch Party · " else ""
                val stateLabel = if (st.isPlaying) "再生中" else "一時停止中"
                binding.tvMiniVideoSub.text = "${wpPrefix}${st.uploader.ifBlank { "StreamCast" }} · $stateLabel"
                val liveExo = MiniPlayerHolder.getPlayer()
                if (binding.pvMiniVideo.player !== liveExo) {
                    binding.pvMiniVideo.player = liveExo
                }
                binding.btnMiniVideoToggle.setImageResource(if (st.isPlaying) R.drawable.ic_pause else R.drawable.ic_play)
                val prog = if (st.durationMs > 0L) ((st.positionMs * 1000L) / st.durationMs).toInt().coerceIn(0, 1000) else 0
                binding.pbMiniVideo.progress = prog
                startMiniProgressTicker()
            } else {
                binding.pvMiniVideo.player = null
                binding.homeMiniPlayerBar.visibility = View.GONE
                miniProgressJob?.cancel()
                miniProgressJob = null
            }
        }
    }

    private fun startMiniProgressTicker() {
        if (miniProgressJob?.isActive == true) return
        miniProgressJob = lifecycleScope.launch {
            while (isActive && MiniPlayerHolder.isActive()) {
                val st = MiniPlayerHolder.currentState()
                if (st.durationMs > 0L) {
                    binding.pbMiniVideo.progress = ((st.positionMs * 1000L) / st.durationMs).toInt().coerceIn(0, 1000)
                }
                delay(500L)
            }
        }
    }

    override fun onResume() {
        super.onResume()
        netMonitor?.start()
        netMonitor?.emitCurrent()
        OfflineDownloadManager.addListener(dlListener)
        BackgroundAudioService.addStateListener(bgAudioListener)
        WatchPartySessionManager.addStateListener(wpSessionListener)
        MiniPlayerHolder.addListener(miniPlayerListener)
        reloadOfflineTab()
        refreshBootstrapOnly()
        AudioDspEngine.syncFromServerAsync(api, prefs)
        if (currentTabId == R.id.nav_shorts && shortsItems.isNotEmpty() && activeShortPos in shortsItems.indices) {
            playShortAt(activeShortPos)
        }
    }

    override fun onPause() {
        super.onPause()
        netMonitor?.stop()
        OfflineDownloadManager.removeListener(dlListener)
        BackgroundAudioService.removeStateListener(bgAudioListener)
        WatchPartySessionManager.removeStateListener(wpSessionListener)
        MiniPlayerHolder.removeListener(miniPlayerListener)
        binding.pvMiniVideo.player = null
        miniProgressJob?.cancel()
        miniProgressJob = null
        releaseShortsPlayer()
    }

    override fun onDestroy() {
        releaseShortsPlayer()
        super.onDestroy()
    }

    override fun onConfigurationChanged(newConfig: android.content.res.Configuration) {
        super.onConfigurationChanged(newConfig)
        setupAdaptiveNavigation()
        selectTab(currentTabId, syncNavBar = true)
    }

    private fun setupAdaptiveNavigation() {
        val isTab = prefs.isTablet()
        if (isTab) {
            binding.tabletNavRail.visibility = View.VISIBLE
            binding.bottomNav.visibility = View.GONE
            binding.tabletNavRail.setOnItemSelectedListener { item ->
                selectTab(item.itemId, syncNavBar = false)
                true
            }
        } else {
            binding.tabletNavRail.visibility = View.GONE
            binding.bottomNav.visibility = View.VISIBLE
            binding.bottomNav.setOnItemSelectedListener { item ->
                selectTab(item.itemId, syncNavBar = false)
                true
            }
        }
    }

    private fun selectTab(tabId: Int, syncNavBar: Boolean = true) {
        if (syncNavBar) {
            if (prefs.isTablet()) {
                if (binding.tabletNavRail.selectedItemId != tabId) {
                    binding.tabletNavRail.selectedItemId = tabId
                    return
                }
            } else {
                if (binding.bottomNav.selectedItemId != tabId) {
                    binding.bottomNav.selectedItemId = tabId
                    return
                }
            }
        }
        currentTabId = tabId
        binding.tabHome.visibility = if (tabId == R.id.nav_home) View.VISIBLE else View.GONE
        binding.tabShorts.visibility = if (tabId == R.id.nav_shorts) View.VISIBLE else View.GONE
        binding.tabOffline.visibility = if (tabId == R.id.nav_offline) View.VISIBLE else View.GONE
        binding.tabLibrary.visibility = if (tabId == R.id.nav_library) View.VISIBLE else View.GONE
        binding.tabAccount.visibility = if (tabId == R.id.nav_account) View.VISIBLE else View.GONE

        // ショートタブは全画面没入のため上部AppBarを隠す
        binding.topAppBar.visibility = if (tabId == R.id.nav_shorts) View.GONE else View.VISIBLE

        if (tabId == R.id.nav_shorts) {
            if (!shortsLoadedOnce) loadShortsFeed(append = false)
            else if (shortsItems.isNotEmpty()) playShortAt(activeShortPos.coerceAtLeast(0))
        } else {
            releaseShortsPlayer()
        }

        if (tabId == R.id.nav_offline) {
            reloadOfflineTab()
        }
    }

    private fun setupTopAppBar() {
        binding.btnTopQr.setOnClickListener {
            startActivity(Intent(this, QrScannerActivity::class.java))
        }
        binding.btnTopSearch.setOnClickListener {
            startActivity(Intent(this, SearchActivity::class.java))
        }
        binding.btnTopCast.setOnClickListener {
            RemoteActivity.open(this)
        }
        binding.btnTopSettings.setOnClickListener {
            startActivity(Intent(this, SettingsActivity::class.java))
        }
        binding.tvNetPill.setOnClickListener {
            startActivity(Intent(this, SettingsActivity::class.java))
        }
    }

    private fun updateNetworkPill(policy: NetworkPolicyState) {
        if (policy.networkType == "wifi" && policy.maxQualityHeight == 0) {
            binding.tvNetPill.visibility = View.GONE
        } else {
            binding.tvNetPill.visibility = View.VISIBLE
            binding.tvNetPill.text = policy.displayBadge()
        }
    }

    private fun setupMiniAudioDock() {
        binding.bgAudioMiniBar.setOnClickListener {
            MusicPlayerActivity.open(this)
        }
        binding.bgAudioToggle.setOnClickListener { BackgroundAudioService.toggle(this) }
        binding.bgAudioStop.setOnClickListener { BackgroundAudioService.stop(this) }

        // Watch Party 参加中バー (戻る / 退出)
        val returnToParty = {
            val snap = WatchPartySessionManager.snapshot()
            if (snap.active && snap.videoId.isNotBlank()) {
                WatchActivity.openParty(this, snap.videoId, snap.videoTitle, snap.roomId)
            }
        }
        binding.homeWatchPartyBar.setOnClickListener { returnToParty() }
        binding.btnHomeWpReturn.setOnClickListener { returnToParty() }
        binding.btnHomeWpLeave.setOnClickListener {
            AlertDialog.Builder(this)
                .setTitle("Watch Party から退出")
                .setMessage("同時視聴ルームから退出しますか？")
                .setPositiveButton("退出する") { _, _ ->
                    WatchPartySessionManager.leaveActiveParty()
                    MiniPlayerHolder.stopAndRelease()
                    Toast.makeText(this, "Watch Party から退出しました", Toast.LENGTH_SHORT).show()
                }
                .setNegativeButton("キャンセル", null)
                .show()
        }

        // アプリ内下部動画ミニプレイヤーバー
        binding.homeMiniPlayerBar.setOnClickListener {
            val st = MiniPlayerHolder.currentState()
            if (!st.active) return@setOnClickListener
            if (st.partyRoomId.isNotBlank() && WatchPartySessionManager.isActive()) {
                WatchActivity.openParty(this, st.videoId, st.title, st.partyRoomId)
            } else if (st.isOffline) {
                WatchActivity.openOffline(this, st.videoId, st.title)
            } else {
                WatchActivity.open(this, st.videoId, st.title)
            }
        }
        binding.btnMiniVideoToggle.setOnClickListener {
            if (WatchPartySessionManager.isActive() && !WatchPartySessionManager.isHost) {
                Toast.makeText(this, "同時視聴中: 操作はホストのみ可能です", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            MiniPlayerHolder.togglePlayPause()
        }
        binding.btnMiniVideoClose.setOnClickListener {
            MiniPlayerHolder.stopAndRelease()
        }
    }

    private fun openVideoWithPartyGuard(videoId: String, title: String, offline: Boolean = false) {
        if (offline) WatchActivity.openOffline(this, videoId, title)
        else WatchActivity.open(this, videoId, title)
    }

    // ─── 1. HOME TAB ─────────────────────────────────────────────

    private fun setupHomeViews() {
        binding.rvHero.layoutManager = LinearLayoutManager(this, LinearLayoutManager.HORIZONTAL, false)
        binding.rvHero.adapter = heroAdapter
        PagerSnapHelper().attachToRecyclerView(binding.rvHero)

        binding.rvHomeSections.layoutManager = LinearLayoutManager(this)
        binding.rvHomeSections.adapter = homeSectionAdapter

        binding.tabHome.setColorSchemeColors(0xFF00A8E1.toInt())
        binding.tabHome.setProgressBackgroundColorSchemeColor(0xFF141E33.toInt())
        binding.tabHome.setOnRefreshListener { loadBootstrapAndHome() }

        binding.btnHomeGoOffline.setOnClickListener { selectTab(R.id.nav_offline) }
    }

    private fun loadBootstrapAndHome() {
        binding.tabHome.isRefreshing = true
        binding.homeStatusBox.visibility = View.GONE
        lifecycleScope.launch {
            refreshBootstrapSuspended()
            val home = api.getTvHome()
            binding.tabHome.isRefreshing = false
            launchSplash?.dismiss(850L)
            if (home == null) {
                binding.homeStatusBox.visibility = View.VISIBLE
                binding.tvHomeStatus.text = "サーバーに接続できません (${prefs.serverUrl})"
                binding.btnHomeGoOffline.visibility = View.VISIBLE
                return@launch
            }
            applyHomeData(home)
        }
    }

    private fun refreshBootstrapOnly() {
        lifecycleScope.launch { refreshBootstrapSuspended() }
    }

    private fun restoreCachedUser() {
        if (prefs.authToken.isBlank()) return
        val raw = prefs.cachedUserJson
        if (raw.isBlank()) return
        try {
            val u = JSONObject(raw)
            userInfo = UserProfileInfo(
                authenticated = true,
                id = u.optLong("id", 0L),
                username = StreamCastApi.safeStr(u, "username"),
                displayName = StreamCastApi.safeStr(u, "display_name", StreamCastApi.safeStr(u, "username")),
                role = StreamCastApi.safeStr(u, "role", "user"),
                iconUrl = StreamCastApi.safeStr(u, "iconUrl")
            )
            renderAccountHeader()
        } catch (_: Exception) {}
    }

    private suspend fun refreshBootstrapSuspended() {
        val boot = api.getBootstrap() ?: return
        if (isDestroyed || isFinishing) return
        val authed = boot.optBoolean("authenticated", false)
        val u = boot.optJSONObject("user")
        if (authed && u != null) {
            prefs.cachedUserJson = u.toString()
            userInfo = UserProfileInfo(
                authenticated = true,
                id = u.optLong("id", 0L),
                username = StreamCastApi.safeStr(u, "username"),
                displayName = StreamCastApi.safeStr(u, "display_name", StreamCastApi.safeStr(u, "username")),
                role = StreamCastApi.safeStr(u, "role", "user"),
                iconUrl = StreamCastApi.safeStr(u, "iconUrl")
            )
        } else {
            val hadToken = prefs.authToken.isNotBlank()
            if (hadToken) {
                prefs.authToken = ""
                prefs.cachedUserJson = ""
                com.streamcast.app.network.PresenceSessionManager.disconnect()
                Toast.makeText(this, "セッションの有効期限が切れました。再ログインしてください", Toast.LENGTH_LONG).show()
            }
            userInfo = UserProfileInfo(authenticated = false)
        }
        renderAccountHeader()
    }

    private fun applyHomeData(home: JSONObject) {
        val featured = parseVideoList(home.optJSONArray("featured"))
        heroAdapter.submit(featured)
        binding.rvHero.visibility = if (featured.isNotEmpty()) View.VISIBLE else View.GONE

        val sections = mutableListOf<HomeSection>()
        val libSections = mutableListOf<HomeSection>()

        val liveList = parseLiveList(home.optJSONArray("liveStreams"))
        if (liveList.isNotEmpty()) {
            val sec = HomeSection("live", "ライブ配信中", liveList)
            sections.add(sec)
            libSections.add(sec)
        }

        val cont = parseVideoList(home.optJSONArray("continueWatching"))
        if (cont.isNotEmpty()) {
            val sec = HomeSection("continue", "続けて視聴", cont)
            sections.add(sec)
            libSections.add(sec)
        }

        val rec = parseVideoList(home.optJSONArray("recommended"))
        if (rec.isNotEmpty()) {
            sections.add(HomeSection("recommended", "あなたへのおすすめ", rec))
        }

        val wl = parseVideoList(home.optJSONArray("watchlist"))
        if (wl.isNotEmpty()) {
            val sec = HomeSection("watchlist", "マイリスト", wl)
            sections.add(sec)
            libSections.add(sec)
        }

        val recent = parseVideoList(home.optJSONArray("recent"))
        if (recent.isNotEmpty()) {
            sections.add(HomeSection("recent", "新着タイトル", recent))
        }

        val series = parseSeriesList(home.optJSONArray("series"))
        if (series.isNotEmpty()) {
            val sec = HomeSection("series", "シリーズ・プレイリスト", series)
            sections.add(sec)
            libSections.add(sec)
        }

        val catRows = home.optJSONArray("categoryRows")
        val chipItems = mutableListOf("all" to "すべて")
        if (catRows != null) {
            for (i in 0 until catRows.length()) {
                val c = catRows.optJSONObject(i) ?: continue
                val slug = c.optString("slug", "")
                val name = c.optString("name", slug)
                val items = parseVideoList(c.optJSONArray("items"))
                if (items.isNotEmpty()) {
                    sections.add(HomeSection("cat:$slug", name, items))
                    chipItems.add("cat:$slug" to name)
                }
            }
        }

        allHomeSections = sections
        renderCategoryChips(chipItems)
        applyCategoryFilter()
        librarySectionAdapter.submit(libSections)
    }

    private fun renderCategoryChips(chips: List<Pair<String, String>>) {
        binding.chipGroupCategories.removeAllViews()
        chips.forEach { (key, label) ->
            val chip = Chip(this).apply {
                text = label
                isCheckable = true
                isChecked = (key == selectedCategorySlug)
                setChipBackgroundColorResource(R.color.sc_surface)
                setTextColor(0xFFE2E8F0.toInt())
                setOnClickListener {
                    selectedCategorySlug = key
                    applyCategoryFilter()
                }
            }
            binding.chipGroupCategories.addView(chip)
        }
    }

    private fun applyCategoryFilter() {
        val filtered = if (selectedCategorySlug == "all") {
            allHomeSections
        } else {
            allHomeSections.filter { it.key == selectedCategorySlug }
        }
        homeSectionAdapter.submit(filtered)
    }

    private fun parseVideoList(arr: JSONArray?): List<VideoCardItem> {
        if (arr == null) return emptyList()
        val list = mutableListOf<VideoCardItem>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val id = o.optString("id", "")
            if (id.isBlank()) continue
            list.add(
                VideoCardItem(
                    id = id,
                    title = o.optString("title", "無題"),
                    description = o.optString("description", ""),
                    thumbnailUrl = api.resolveImageUrl(id, o.optString("thumbnailUrl", o.optString("thumbnail", ""))),
                    durationSec = o.optDouble("duration", 0.0),
                    views = o.optLong("views", 0L),
                    category = o.optString("category", "movie"),
                    rating = o.optString("rating", "G"),
                    uploaderName = o.optString("uploaderName", o.optString("uploader_name", "")),
                    progressSec = o.optDouble("progressSec", 0.0),
                    progressRatio = o.optDouble("progressRatio", 0.0).toFloat()
                )
            )
        }
        return list
    }

    private fun parseLiveList(arr: JSONArray?): List<VideoCardItem> {
        if (arr == null) return emptyList()
        val list = mutableListOf<VideoCardItem>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val id = o.optString("id", "")
            if (id.isBlank()) continue
            list.add(
                VideoCardItem(
                    id = id,
                    title = o.optString("title", "ライブ配信"),
                    thumbnailUrl = o.optString("thumbnailUrl", ""),
                    uploaderName = o.optString("uploaderName", ""),
                    isLive = true,
                    viewerCount = o.optInt("viewerCount", 0)
                )
            )
        }
        return list
    }

    private fun parseSeriesList(arr: JSONArray?): List<VideoCardItem> {
        if (arr == null) return emptyList()
        val list = mutableListOf<VideoCardItem>()
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            val sid = o.optString("id", "")
            val firstVid = o.optString("firstVideoId", "")
            if (sid.isBlank()) continue
            list.add(
                VideoCardItem(
                    id = firstVid.ifBlank { sid },
                    title = o.optString("title", "シリーズ"),
                    thumbnailUrl = o.optString("thumbnailUrl", ""),
                    isSeries = true,
                    seriesId = sid,
                    episodeCount = o.optInt("videoCount", 0)
                )
            )
        }
        return list
    }

    private fun openCard(item: VideoCardItem) {
        when {
            item.isLive -> LiveActivity.open(this, item.id, item.title)
            item.isSeries -> PlaylistActivity.open(this, item.seriesId, item.title)
            else -> openVideoWithPartyGuard(item.id, item.title)
        }
    }

    // ─── 2. SHORTS TAB (100% Native Vertical ExoPlayer) ──────────

    private fun ensureShortsPlayer(): ExoPlayer? {
        if (shortsPlayer != null) return shortsPlayer
        return try {
            ExoPlayer.Builder(this).build().apply {
                repeatMode = Player.REPEAT_MODE_ONE
            }.also { shortsPlayer = it }
        } catch (_: Exception) {
            null
        }
    }

    private fun releaseShortsPlayer() {
        shortsSeekJob?.cancel()
        shortsSeekJob = null
        shortsAdapter.detachAllPlayers()
        try { shortsPlayer?.release() } catch (_: Exception) {}
        shortsPlayer = null
    }

    private fun setupShortsViews() {
        val lm = LinearLayoutManager(this, LinearLayoutManager.VERTICAL, false)
        binding.rvShorts.layoutManager = lm
        binding.rvShorts.adapter = shortsAdapter
        val snap = PagerSnapHelper()
        snap.attachToRecyclerView(binding.rvShorts)

        binding.rvShorts.addOnScrollListener(object : RecyclerView.OnScrollListener() {
            override fun onScrollStateChanged(recyclerView: RecyclerView, newState: Int) {
                if (newState == RecyclerView.SCROLL_STATE_IDLE) {
                    val snapped = snap.findSnapView(lm) ?: return
                    val pos = lm.getPosition(snapped)
                    if (pos != RecyclerView.NO_POSITION && pos != activeShortPos) {
                        playShortAt(pos)
                    }
                    if (pos >= shortsItems.size - 3) {
                        loadShortsFeed(append = true)
                    }
                }
            }
        })
    }

    private fun loadShortsFeed(append: Boolean) {
        if (!append) {
            binding.tvShortsStatus.visibility = View.VISIBLE
            binding.tvShortsStatus.text = "ショートを読み込み中..."
        }
        lifecycleScope.launch {
            val exclude = if (append) shortsItems.map { it.id } else emptyList()
            val obj = api.getShorts(limit = 20, excludeIds = exclude)
            val arr = obj?.optJSONArray("items") ?: obj?.optJSONArray("videos")
            val parsed = parseVideoList(arr)
            if (!append) {
                shortsItems.clear()
                activeShortPos = -1
            }
            val existingIds = shortsItems.map { it.id }.toHashSet()
            val added = parsed.filter { it.id !in existingIds }
            shortsItems.addAll(added)
            shortsAdapter.notifyDataSetChanged()
            shortsLoadedOnce = true

            if (shortsItems.isEmpty()) {
                binding.tvShortsStatus.visibility = View.VISIBLE
                binding.tvShortsStatus.text = "表示できるショート動画がありません"
            } else {
                binding.tvShortsStatus.visibility = View.GONE
                if (!append && currentTabId == R.id.nav_shorts) {
                    binding.rvShorts.post { playShortAt(0) }
                }
            }
        }
    }

    @OptIn(UnstableApi::class)
    private fun playShortAt(position: Int) {
        if (isDestroyed || isFinishing || position !in shortsItems.indices) return
        activeShortPos = position
        val item = shortsItems[position]
        val exo = ensureShortsPlayer() ?: return
        exo.stop()

        val vh = binding.rvShorts.findViewHolderForAdapterPosition(position) as? ShortsAdapter.VH
        shortsAdapter.detachAllPlayers()
        vh?.binding?.shortPlayerView?.player = exo
        vh?.binding?.ivShortPaused?.visibility = View.GONE
        vh?.binding?.tvShortSpeedPill?.visibility = View.GONE

        lifecycleScope.launch {
            val bundle = api.getPlaybackBundle(item.id) ?: return@launch
            if (isDestroyed || isFinishing || activeShortPos != position || currentTabId != R.id.nav_shorts) return@launch
            val pb = bundle.optJSONObject("playback") ?: return@launch
            val hlsUrl = StreamCastApi.safeStr(pb, "hlsMasterUrl")
            if (hlsUrl.isBlank()) return@launch
            val headersObj = pb.optJSONObject("headers")
            val headerMap = mutableMapOf<String, String>()
            headerMap["X-SC-Client"] = "native_app"
            headerMap["User-Agent"] = StreamCastApi.ANDROID_UA
            headersObj?.keys()?.forEach { k -> headerMap[k] = headersObj.optString(k) }

            val okFactory = OkHttpDataSource.Factory(api.httpClient)
                .setUserAgent(StreamCastApi.ANDROID_UA)
                .setDefaultRequestProperties(headerMap)
            val dsFactory = DefaultDataSource.Factory(this@MainActivity, okFactory)
            val sourceFactory = DefaultMediaSourceFactory(dsFactory)

            val curExo = shortsPlayer ?: return@launch
            curExo.setMediaSource(sourceFactory.createMediaSource(MediaItem.fromUri(Uri.parse(hlsUrl))))
            curExo.playbackParameters = PlaybackParameters(1.0f)
            applyShortsQualityCap()
            curExo.prepare()
            curExo.play()
            if (BackgroundAudioService.currentState.active) {
                BackgroundAudioService.stop(this@MainActivity)
            }
            startShortSeekUpdater(position)
        }
    }

    private fun applyShortsQualityCap() {
        val exo = shortsPlayer ?: return
        val maxH = currentPolicy.maxQualityHeight
        val b = exo.trackSelectionParameters.buildUpon()
        if (maxH > 0) b.setMaxVideoSize(Int.MAX_VALUE, maxH) else b.clearVideoSizeConstraints()
        exo.trackSelectionParameters = b.build()
    }

    private fun startShortSeekUpdater(position: Int) {
        shortsSeekJob?.cancel()
        shortsSeekJob = lifecycleScope.launch {
            while (isActive && activeShortPos == position && currentTabId == R.id.nav_shorts) {
                val exo = shortsPlayer
                val vh = binding.rvShorts.findViewHolderForAdapterPosition(position) as? ShortsAdapter.VH
                if (exo != null && vh != null && exo.duration > 0) {
                    val cur = exo.currentPosition.coerceAtLeast(0L)
                    val dur = exo.duration.coerceAtLeast(1L)
                    vh.binding.sbShortSeek.progress = ((cur * 1000L) / dur).toInt()
                    vh.binding.tvShortTime.text = "${FormatUtils.duration(cur / 1000.0)} / ${FormatUtils.duration(dur / 1000.0)}"
                }
                delay(120)
            }
        }
    }

    private fun showShortCommentsSheet(item: VideoCardItem) {
        val dialog = BottomSheetDialog(this)
        val sheetBinding = DialogShortsCommentsBinding.inflate(layoutInflater)
        dialog.setContentView(sheetBinding.root)
        sheetBinding.tvSheetTitle.text = "コメント · ${item.title}"

        val comments = mutableListOf<CommentItem>()
        val commentAdapter = object : RecyclerView.Adapter<RecyclerView.ViewHolder>() {
            override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): RecyclerView.ViewHolder {
                val b = ItemCommentBinding.inflate(LayoutInflater.from(parent.context), parent, false)
                return object : RecyclerView.ViewHolder(b.root) { val binding = b }
            }
            override fun getItemCount() = comments.size
            override fun onBindViewHolder(holder: RecyclerView.ViewHolder, position: Int) {
                val b = ItemCommentBinding.bind(holder.itemView)
                val c = comments[position]
                b.tvCommentUser.text = c.username
                b.tvCommentDate.text = c.createdAt
                b.tvCommentBody.text = c.content
                b.btnCommentReply.visibility = View.GONE
                b.btnCommentEdit.visibility = View.GONE
                b.btnCommentDelete.visibility = View.GONE
            }
        }
        sheetBinding.rvSheetComments.layoutManager = LinearLayoutManager(this)
        sheetBinding.rvSheetComments.adapter = commentAdapter

        fun reload() {
            lifecycleScope.launch {
                val arr = api.getComments(item.id)
                comments.clear()
                for (i in 0 until arr.length()) {
                    val o = arr.optJSONObject(i) ?: continue
                    comments.add(
                        CommentItem(
                            id = o.optLong("id", 0L),
                            username = o.optString("user_display_name", o.optString("username", "ユーザー")),
                            content = o.optString("content", ""),
                            createdAt = o.optString("created_at", "").take(16),
                            likesCount = o.optInt("likes_count", 0),
                            isPinned = o.optInt("is_pinned", 0) == 1,
                            userIconUrl = ""
                        )
                    )
                }
                sheetBinding.tvSheetTitle.text = "コメント (${comments.size})"
                commentAdapter.notifyDataSetChanged()
            }
        }

        sheetBinding.btnSheetSend.setOnClickListener {
            val txt = sheetBinding.etSheetComment.text.toString().trim()
            if (txt.isBlank()) return@setOnClickListener
            lifecycleScope.launch {
                val (ok, msg) = api.postComment(item.id, txt)
                Toast.makeText(this@MainActivity, msg, Toast.LENGTH_SHORT).show()
                if (ok) {
                    sheetBinding.etSheetComment.setText("")
                    reload()
                }
            }
        }

        reload()
        dialog.show()
    }

    // ─── 3. OFFLINE TAB (Phone & Tablet Exclusive) ───────────────

    private fun setupOfflineTabViews() {
        binding.rvOfflineTab.layoutManager = if (prefs.isTablet()) {
            GridLayoutManager(this, 2)
        } else {
            LinearLayoutManager(this)
        }
        binding.rvOfflineTab.adapter = offlineTabAdapter
        binding.btnOfflineMusicPlayer.setOnClickListener {
            MusicPlayerActivity.open(this)
        }
        binding.btnOfflineQualitySettings.setOnClickListener {
            startActivity(Intent(this, SettingsActivity::class.java))
        }
    }

    private fun reloadOfflineTab() {
        val items = offlineRepo.listAll()
        offlineTabAdapter.submit(items)
        binding.tvOfflineEmptyTab.visibility = if (items.isEmpty()) View.VISIBLE else View.GONE
        val bytes = offlineRepo.totalUsedBytes()
        val mb = bytes / (1024.0 * 1024.0)
        val sizeStr = if (mb >= 1024) String.format("%.2f GB", mb / 1024.0) else String.format("%.1f MB", mb)
        val audioCount = items.count { it.mediaType == "audio" }
        binding.tvOfflineSummary.text = if (audioCount > 0) "${items.size}件 (音楽 ${audioCount}件) · $sizeStr" else "${items.size}件 · $sizeStr"
    }

    // ─── 4. LIBRARY TAB ──────────────────────────────────────────

    private fun setupLibraryTabViews() {
        binding.rvLibrarySections.layoutManager = LinearLayoutManager(this)
        binding.rvLibrarySections.adapter = librarySectionAdapter
        binding.cardLibLive.setOnClickListener {
            LiveActivity.open(this)
        }
        binding.cardLibPlaylists.setOnClickListener {
            PlaylistActivity.open(this)
        }
    }

    // ─── 5. ACCOUNT & TOOLS TAB ──────────────────────────────────

    private fun setupAccountTabViews() {
        binding.btnAccountAuth.setOnClickListener {
            if (userInfo.authenticated) {
                prefs.clearSession()
                userInfo = UserProfileInfo(authenticated = false)
                renderAccountHeader()
                loadBootstrapAndHome()
                Toast.makeText(this, "ログアウトしました", Toast.LENGTH_SHORT).show()
            } else {
                showNativeLoginDialog()
            }
        }
        binding.rowAccAppSettings.setOnClickListener {
            startActivity(Intent(this, SettingsActivity::class.java))
        }
        binding.rowToolStudio.setOnClickListener {
            StudioActivity.open(this)
        }
        binding.rowToolFriends.setOnClickListener {
            FriendsActivity.open(this)
        }
        binding.rowToolRemote.setOnClickListener {
            RemoteActivity.open(this)
        }
        binding.rowToolMypage.setOnClickListener {
            showAccountManageMenu()
        }
        binding.rowToolLiveBroadcast.setOnClickListener {
            LiveActivity.open(this, openObs = true)
        }
        renderAccountHeader()
    }

    private fun showAccountManageMenu() {
        if (!userInfo.authenticated) {
            showNativeLoginDialog()
            return
        }
        val bioRegistered = prefs.biometricCredentialId.isNotBlank()
        val bioLabel = if (bioRegistered) "生体認証ログインを解除" else "生体認証（指紋・顔）ログインを登録"
        val items = arrayOf("プロフィールを編集", "自分のチャンネルを表示", bioLabel, "パスワードを変更", "アプリのアップデートを確認")
        AlertDialog.Builder(this)
            .setTitle(userInfo.displayName.ifBlank { userInfo.username })
            .setItems(items) { _, which ->
                when (which) {
                    0 -> showEditProfileDialog()
                    1 -> ChannelActivity.open(this, userInfo.id.toString(), userInfo.displayName)
                    2 -> {
                        if (bioRegistered) {
                            com.streamcast.app.auth.BiometricAuthHelper.clearLocalRegistration(prefs)
                            Toast.makeText(this, "この端末の生体認証登録を解除しました", Toast.LENGTH_SHORT).show()
                        } else {
                            com.streamcast.app.auth.BiometricAuthHelper.registerBiometric(this, api, prefs, userInfo.username) { _, msg ->
                                Toast.makeText(this@MainActivity, msg, Toast.LENGTH_SHORT).show()
                            }
                        }
                    }
                    3 -> showChangePasswordDialog()
                    4 -> AppUpdater.checkAndPrompt(this, lifecycleScope, silentIfUpToDate = false)
                }
            }
            .show()
    }

    private fun showEditProfileDialog() {
        lifecycleScope.launch {
            val profile = api.getMyProfile()
            val pad = (16 * resources.displayMetrics.density).toInt()
            val box = android.widget.LinearLayout(this@MainActivity).apply {
                orientation = android.widget.LinearLayout.VERTICAL
                setPadding(pad, pad, pad, pad)
            }
            val etName = EditText(this@MainActivity).apply {
                hint = "表示名"
                setText(StreamCastApi.safeStr(profile, "display_name", userInfo.displayName))
            }
            val etBio = EditText(this@MainActivity).apply {
                hint = "自己紹介"
                setText(StreamCastApi.safeStr(profile, "bio"))
            }
            box.addView(etName)
            box.addView(etBio)
            AlertDialog.Builder(this@MainActivity)
                .setTitle("プロフィール編集")
                .setView(box)
                .setPositiveButton("保存") { _, _ ->
                    lifecycleScope.launch {
                        val ok = api.updateMyProfile(etName.text.toString().trim(), etBio.text.toString().trim())
                        Toast.makeText(this@MainActivity, if (ok) "プロフィールを更新しました" else "更新に失敗しました", Toast.LENGTH_SHORT).show()
                        if (ok) refreshBootstrapOnly()
                    }
                }
                .setNegativeButton("キャンセル", null)
                .show()
        }
    }

    private fun showChangePasswordDialog() {
        val pad = (16 * resources.displayMetrics.density).toInt()
        val box = android.widget.LinearLayout(this).apply {
            orientation = android.widget.LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad)
        }
        val etCur = EditText(this).apply {
            hint = "現在のパスワード"
            inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD
        }
        val etNew = EditText(this).apply {
            hint = "新しいパスワード"
            inputType = android.text.InputType.TYPE_CLASS_TEXT or android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD
        }
        box.addView(etCur)
        box.addView(etNew)
        AlertDialog.Builder(this)
            .setTitle("パスワード変更")
            .setView(box)
            .setPositiveButton("変更") { _, _ ->
                val cur = etCur.text.toString()
                val nw = etNew.text.toString()
                if (cur.isBlank() || nw.length < 4) {
                    Toast.makeText(this, "現在のパスワードと新しいパスワードを入力してください", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                lifecycleScope.launch {
                    val (_, msg) = api.changePassword(cur, nw)
                    Toast.makeText(this@MainActivity, msg, Toast.LENGTH_SHORT).show()
                }
            }
            .setNegativeButton("キャンセル", null)
            .show()
    }

    private fun renderAccountHeader() {
        if (userInfo.authenticated) {
            binding.tvUserName.text = userInfo.displayName.ifBlank { userInfo.username }
            binding.tvUserSub.text = "@${userInfo.username} · ${if (userInfo.role == "admin") "管理者" else "メンバー"}"
            binding.btnAccountAuth.text = "ログアウト"
            if (userInfo.iconUrl.isNotBlank()) {
                binding.ivUserAvatar.setPadding(0, 0, 0, 0)
                binding.ivUserAvatar.imageTintList = null
                binding.ivUserAvatar.load(userInfo.iconUrl)
            }
        } else {
            binding.tvUserName.text = "ゲスト"
            binding.tvUserSub.text = "ログインすると視聴履歴・マイリスト・投稿が使えます"
            binding.btnAccountAuth.text = "ログイン"
            binding.ivUserAvatar.setImageResource(R.drawable.ic_person)
        }
    }

    private fun showNativeLoginDialog() {
        val dlgBinding = DialogLoginBinding.inflate(layoutInflater)
        val dialog = AlertDialog.Builder(this)
            .setView(dlgBinding.root)
            .setPositiveButton("ログイン") { _, _ ->
                val u = dlgBinding.etLoginUser.text.toString().trim()
                val p = dlgBinding.etLoginPass.text.toString()
                val totp = dlgBinding.etLoginTotp.text.toString().trim()
                if (u.isBlank() || p.isBlank()) {
                    Toast.makeText(this, "ユーザー名とパスワードを入力してください", Toast.LENGTH_SHORT).show()
                    return@setPositiveButton
                }
                lifecycleScope.launch {
                    val res = api.login(u, p, totp)
                    Toast.makeText(this@MainActivity, res.message, Toast.LENGTH_SHORT).show()
                    if (res.ok) loadBootstrapAndHome()
                }
            }
            .setNegativeButton("キャンセル", null)
            .create()

        // 登録済みの端末生体認証ボタンを表示
        if (prefs.biometricCredentialId.isNotBlank() && com.streamcast.app.auth.BiometricAuthHelper.canAuthenticate(this)) {
            dlgBinding.btnLoginBiometric.visibility = View.VISIBLE
            val bioUser = prefs.biometricUsername.takeIf { it.isNotBlank() }?.let { " (@$it)" } ?: ""
            dlgBinding.btnLoginBiometric.text = "生体認証でログイン$bioUser"
            dlgBinding.btnLoginBiometric.setOnClickListener {
                com.streamcast.app.auth.BiometricAuthHelper.loginWithBiometric(this, api, prefs) { ok, msg ->
                    Toast.makeText(this@MainActivity, msg, Toast.LENGTH_SHORT).show()
                    if (ok) {
                        dialog.dismiss()
                        loadBootstrapAndHome()
                    }
                }
            }
        }

        // サーバー側で Google OAuth が有効なら Google ログインボタンを表示 (システムブラウザ経由で安全に認証)
        lifecycleScope.launch {
            val prov = api.getAuthProviders()
            if (prov != null && prov.optBoolean("googleEnabled", false) && dialog.isShowing) {
                dlgBinding.btnLoginGoogle.visibility = View.VISIBLE
                dlgBinding.btnLoginGoogle.setOnClickListener {
                    dlgBinding.btnLoginGoogle.isEnabled = false
                    dlgBinding.btnLoginGoogle.text = "ブラウザで認証中..."
                    lifecycleScope.launch {
                        val initObj = api.initNativeAuthBridge()
                        val code = StreamCastApi.safeStr(initObj, "bridgeCode")
                        val secret = StreamCastApi.safeStr(initObj, "pollSecret")
                        val loginUrl = StreamCastApi.safeStr(initObj, "loginUrl")
                        if (code.isBlank() || secret.isBlank() || loginUrl.isBlank()) {
                            dlgBinding.btnLoginGoogle.isEnabled = true
                            dlgBinding.btnLoginGoogle.text = "Google アカウントでログイン"
                            Toast.makeText(this@MainActivity, "Google ログインの開始に失敗しました", Toast.LENGTH_SHORT).show()
                            return@launch
                        }
                        pendingGoogleBridgeCode = code
                        pendingGoogleBridgeSecret = secret
                        activeLoginDialog = dialog
                        try {
                            startActivity(Intent(Intent.ACTION_VIEW, android.net.Uri.parse(loginUrl)))
                        } catch (_: Exception) {
                            Toast.makeText(this@MainActivity, "ブラウザを起動できませんでした", Toast.LENGTH_SHORT).show()
                            return@launch
                        }
                        val deadline = System.currentTimeMillis() + 180_000L
                        while (System.currentTimeMillis() < deadline && !isDestroyed && !isFinishing) {
                            kotlinx.coroutines.delay(1500L)
                            if (pendingGoogleBridgeCode.isBlank()) return@launch
                            val poll = api.pollNativeAuthBridge(code, secret) ?: continue
                            val st = StreamCastApi.safeStr(poll, "status")
                            if (st == "ready") {
                                val tok = StreamCastApi.safeStr(poll, "accessToken")
                                if (tok.isNotBlank()) {
                                    prefs.authToken = tok
                                    pendingGoogleBridgeCode = ""
                                    pendingGoogleBridgeSecret = ""
                                    if (dialog.isShowing) dialog.dismiss()
                                    activeLoginDialog = null
                                    Toast.makeText(this@MainActivity, "Google アカウントでログインしました", Toast.LENGTH_SHORT).show()
                                    loadBootstrapAndHome()
                                }
                                return@launch
                            } else if (st == "expired") {
                                break
                            }
                        }
                        if (dialog.isShowing) {
                            dlgBinding.btnLoginGoogle.isEnabled = true
                            dlgBinding.btnLoginGoogle.text = "Google アカウントでログイン"
                        }
                    }
                }
            }
        }
        dialog.show()
    }

    private fun requestNotifPermissionIfNeeded() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED) {
                notifPermLauncher.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }

    // ─── ADAPTERS ────────────────────────────────────────────────

    inner class HeroAdapter : RecyclerView.Adapter<HeroAdapter.VH>() {
        private var items: List<VideoCardItem> = emptyList()
        fun submit(newItems: List<VideoCardItem>) { items = newItems; notifyDataSetChanged() }

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): VH {
            val b = ItemHeroCardBinding.inflate(LayoutInflater.from(parent.context), parent, false)
            return VH(b)
        }

        override fun getItemCount() = items.size

        override fun onBindViewHolder(holder: VH, position: Int) {
            val item = items[position]
            val b = holder.binding
            b.ivHeroBg.load(item.thumbnailUrl)
            b.tvHeroTitle.text = item.title
            b.tvHeroMeta.text = listOfNotNull(
                item.category.uppercase().takeIf { it.isNotBlank() },
                item.rating.takeIf { it.isNotBlank() },
                FormatUtils.duration(item.durationSec).takeIf { item.durationSec > 0 }
            ).joinToString(" · ")

            b.root.setOnClickListener { openCard(item) }
            b.btnHeroPlay.setOnClickListener { openCard(item) }
            b.btnHeroWatchlist.setOnClickListener {
                lifecycleScope.launch {
                    val (_, msg) = api.toggleWatchlist(item.id)
                    Toast.makeText(this@MainActivity, msg, Toast.LENGTH_SHORT).show()
                }
            }
        }

        inner class VH(val binding: ItemHeroCardBinding) : RecyclerView.ViewHolder(binding.root)
    }

    inner class HomeSectionAdapter : RecyclerView.Adapter<HomeSectionAdapter.VH>() {
        private var sections: List<HomeSection> = emptyList()
        fun submit(newSections: List<HomeSection>) { sections = newSections; notifyDataSetChanged() }

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): VH {
            val b = ItemHomeSectionBinding.inflate(LayoutInflater.from(parent.context), parent, false)
            b.rvSectionItems.layoutManager = LinearLayoutManager(parent.context, LinearLayoutManager.HORIZONTAL, false)
            return VH(b)
        }

        override fun getItemCount() = sections.size

        override fun onBindViewHolder(holder: VH, position: Int) {
            val sec = sections[position]
            holder.binding.tvSectionTitle.text = sec.title
            holder.binding.rvSectionItems.adapter = VideoCardAdapter(sec.items)
        }

        inner class VH(val binding: ItemHomeSectionBinding) : RecyclerView.ViewHolder(binding.root)
    }

    inner class VideoCardAdapter(private val items: List<VideoCardItem>) :
        RecyclerView.Adapter<VideoCardAdapter.VH>() {

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int) =
            VH(ItemVideoCardBinding.inflate(LayoutInflater.from(parent.context), parent, false))

        override fun getItemCount() = items.size

        override fun onBindViewHolder(holder: VH, position: Int) {
            val item = items[position]
            val b = holder.binding
            b.ivThumb.load(item.thumbnailUrl)
            b.tvTitle.text = item.title

            when {
                item.isLive -> {
                    b.tvBadge.text = "LIVE · ${item.viewerCount}人"
                    b.tvBadge.setBackgroundResource(R.drawable.bg_badge_live)
                    b.tvMeta.text = item.uploaderName
                    b.pbResume.visibility = View.GONE
                }
                item.isSeries -> {
                    b.tvBadge.text = "${item.episodeCount}本"
                    b.tvBadge.setBackgroundResource(R.drawable.bg_badge_dark)
                    b.tvMeta.text = "シリーズ"
                    b.pbResume.visibility = View.GONE
                }
                else -> {
                    b.tvBadge.text = FormatUtils.duration(item.durationSec)
                    b.tvBadge.setBackgroundResource(R.drawable.bg_badge_dark)
                    b.tvMeta.text = listOfNotNull(
                        item.uploaderName.takeIf { it.isNotBlank() },
                        FormatUtils.views(item.views)
                    ).joinToString(" · ")
                    if (item.progressRatio > 0.02f) {
                        b.pbResume.visibility = View.VISIBLE
                        b.pbResume.progress = (item.progressRatio * 100).toInt().coerceIn(2, 100)
                    } else {
                        b.pbResume.visibility = View.GONE
                    }
                }
            }
            b.root.setOnClickListener { openCard(item) }
        }

        inner class VH(val binding: ItemVideoCardBinding) : RecyclerView.ViewHolder(binding.root)
    }

    inner class ShortsAdapter : RecyclerView.Adapter<ShortsAdapter.VH>() {
        private val holders = mutableSetOf<VH>()

        fun detachAllPlayers() {
            holders.forEach { it.binding.shortPlayerView.player = null }
        }

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): VH {
            val b = ItemShortPageBinding.inflate(LayoutInflater.from(parent.context), parent, false)
            return VH(b).also { holders.add(it) }
        }

        override fun onViewRecycled(holder: VH) {
            holder.binding.shortPlayerView.player = null
            super.onViewRecycled(holder)
        }

        override fun getItemCount() = shortsItems.size

        @SuppressLint("ClickableViewAccessibility")
        override fun onBindViewHolder(holder: VH, position: Int) {
            val item = shortsItems[position]
            val b = holder.binding
            b.ivShortPoster.setImageDrawable(null)
            b.ivShortPoster.visibility = View.GONE
            b.tvShortUploader.text = item.uploaderName.ifBlank { "StreamCast" }
            b.tvShortTitle.text = item.title
            b.tvShortTime.text = "0:00 / ${FormatUtils.duration(item.durationSec)}"
            b.sbShortSeek.progress = 0
            b.shortPlayerView.player = if (position == activeShortPos) shortsPlayer else null

            // タップで再生/一時停止・長押しで2倍速
            val longPressHandler = Handler(Looper.getMainLooper())
            var isLongPressing = false
            val longPressRunnable = Runnable {
                isLongPressing = true
                shortsPlayer?.playbackParameters = PlaybackParameters(2.0f)
                b.tvShortSpeedPill.visibility = View.VISIBLE
            }
            b.shortTouchLayer.setOnTouchListener { _, ev ->
                when (ev.actionMasked) {
                    MotionEvent.ACTION_DOWN -> {
                        isLongPressing = false
                        longPressHandler.postDelayed(longPressRunnable, 320)
                        true
                    }
                    MotionEvent.ACTION_UP -> {
                        longPressHandler.removeCallbacks(longPressRunnable)
                        if (isLongPressing) {
                            shortsPlayer?.playbackParameters = PlaybackParameters(1.0f)
                            b.tvShortSpeedPill.visibility = View.GONE
                            isLongPressing = false
                        } else {
                            val exo = shortsPlayer
                            if (exo != null) {
                                if (exo.isPlaying) {
                                    exo.pause()
                                    b.ivShortPaused.visibility = View.VISIBLE
                                } else {
                                    exo.play()
                                    b.ivShortPaused.visibility = View.GONE
                                }
                            }
                        }
                        true
                    }
                    MotionEvent.ACTION_CANCEL -> {
                        longPressHandler.removeCallbacks(longPressRunnable)
                        if (isLongPressing) {
                            shortsPlayer?.playbackParameters = PlaybackParameters(1.0f)
                            b.tvShortSpeedPill.visibility = View.GONE
                            isLongPressing = false
                        }
                        false
                    }
                    else -> false
                }
            }

            b.sbShortSeek.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(sb: SeekBar?, progress: Int, fromUser: Boolean) {
                    if (fromUser) {
                        val dur = shortsPlayer?.duration ?: 0L
                        if (dur > 0) shortsPlayer?.seekTo((dur * progress) / 1000L)
                    }
                }
                override fun onStartTrackingTouch(sb: SeekBar?) {}
                override fun onStopTrackingTouch(sb: SeekBar?) {}
            })

            b.btnShortComment.setOnClickListener { showShortCommentsSheet(item) }
            b.btnShortAudio.setOnClickListener {
                val posSec = (shortsPlayer?.currentPosition ?: 0L) / 1000.0
                shortsPlayer?.pause()
                BackgroundAudioService.startAudio(
                    context = this@MainActivity,
                    videoId = item.id,
                    title = item.title,
                    artist = item.uploaderName.ifBlank { "StreamCast" },
                    thumbUrl = item.thumbnailUrl,
                    positionSec = posSec,
                    token = prefs.authToken
                )
                Toast.makeText(this@MainActivity, "音声ファイル (audio.m4a) でバックグラウンド再生します", Toast.LENGTH_SHORT).show()
            }
            b.btnShortOffline.setOnClickListener {
                offlineManager.enqueueDownload(item.id, item.title, item.uploaderName, item.thumbnailUrl, item.durationSec, prefs.authToken) { msg ->
                    runOnUiThread { Toast.makeText(this@MainActivity, msg, Toast.LENGTH_SHORT).show() }
                }
            }
            b.btnShortOpenWatch.setOnClickListener {
                shortsPlayer?.pause()
                openVideoWithPartyGuard(item.id, item.title)
            }
        }

        inner class VH(val binding: ItemShortPageBinding) : RecyclerView.ViewHolder(binding.root)
    }

    inner class OfflineTabAdapter : RecyclerView.Adapter<OfflineTabAdapter.VH>() {
        private var items: List<OfflineVideoItem> = emptyList()
        fun submit(newItems: List<OfflineVideoItem>) { items = newItems; notifyDataSetChanged() }

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int) =
            VH(ItemOfflineVideoBinding.inflate(LayoutInflater.from(parent.context), parent, false))

        override fun getItemCount() = items.size

        override fun onBindViewHolder(holder: VH, position: Int) {
            val item = items[position]
            val b = holder.binding
            b.tvTitle.text = item.title
            val thumb = offlineRepo.getThumbFile(item.videoId)
            if (thumb.exists()) b.ivThumb.load(thumb) else b.ivThumb.setImageDrawable(null)

            val mb = item.sizeBytes / (1024.0 * 1024.0)
            val sizeStr = if (mb >= 1024) String.format("%.2f GB", mb / 1024.0) else String.format("%.1f MB", mb)
            val stLabel = when (item.status) {
                "downloading" -> "保存中 ${item.progress}%"
                "error" -> "エラー"
                else -> "${item.quality} · $sizeStr"
            }
            b.tvMeta.text = "${item.uploaderName} · $stLabel"
            b.pbProgress.visibility = if (item.status == "downloading") View.VISIBLE else View.GONE
            b.pbProgress.progress = item.progress

            val ready = item.status == "done"
            val isAudioOnly = item.mediaType == "audio"
            b.btnPlayVideo.visibility = if (isAudioOnly) View.GONE else View.VISIBLE
            b.btnPlayVideo.isEnabled = ready && !isAudioOnly
            b.btnPlayAudio.isEnabled = ready
            b.btnPlayAudio.text = "音楽再生"

            b.btnPlayVideo.setOnClickListener {
                openVideoWithPartyGuard(item.videoId, item.title, offline = true)
            }
            b.btnPlayAudio.setOnClickListener {
                if (offlineRepo.getAudioFileIfReady(item.videoId) == null) {
                    Toast.makeText(this@MainActivity, "音声ファイルが見つかりません", Toast.LENGTH_SHORT).show()
                    return@setOnClickListener
                }
                MusicPlayerActivity.open(this@MainActivity, item.videoId)
            }
            b.btnDelete.setOnClickListener {
                offlineRepo.delete(item.videoId)
                reloadOfflineTab()
            }
        }

        inner class VH(val binding: ItemOfflineVideoBinding) : RecyclerView.ViewHolder(binding.root)
    }
}
