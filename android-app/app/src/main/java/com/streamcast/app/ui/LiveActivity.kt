package com.streamcast.app.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.ActivityInfo
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.view.KeyEvent
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.LinearLayout
import android.widget.Toast
import androidx.annotation.OptIn
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import androidx.lifecycle.lifecycleScope
import androidx.media3.common.MediaItem
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.hls.HlsMediaSource
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import coil.load
import com.streamcast.app.R
import com.streamcast.app.databinding.ActivityLiveBinding
import com.streamcast.app.databinding.ItemCommentBinding
import com.streamcast.app.databinding.ItemRelatedVideoBinding
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.prefs.AppPrefs
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import org.json.JSONObject

class LiveActivity : AppCompatActivity() {

    private lateinit var binding: ActivityLiveBinding
    private lateinit var prefs: AppPrefs
    private lateinit var api: StreamCastApi

    private var livePlayer: ExoPlayer? = null
    private var chatPollJob: Job? = null
    private var metaPollJob: Job? = null
    private var retryJob: Job? = null
    private var activeLiveId: String = ""
    private var activeHlsUrl: String = ""
    private var activeStreamCookie: String = ""
    private var activeStreamKey: String = ""
    private var activeStreamNonce: String = ""
    private var showingObs: Boolean = false
    private var isFullscreen: Boolean = false
    private var isMuted: Boolean = false
    private var hudVisible: Boolean = true

    private val mainHandler = Handler(Looper.getMainLooper())
    private val hideHudRunnable = Runnable {
        if (livePlayer?.isPlaying == true) setHudVisible(false)
    }

    private val liveAdapter = LiveListAdapter()
    private val chatAdapter = LiveChatAdapter()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = AppPrefs(this)
        api = StreamCastApi(prefs)
        binding = ActivityLiveBinding.inflate(layoutInflater)
        setContentView(binding.root)
        WindowInsetsHelper.applySystemBarPadding(binding.liveRoot)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)

        binding.btnLiveBack.setOnClickListener {
            when {
                isFullscreen -> toggleFullscreen(false)
                activeLiveId.isNotBlank() -> closeLiveWatch()
                else -> finish()
            }
        }
        binding.btnLiveGoBroadcast.setOnClickListener {
            BroadcastActivity.open(this)
        }
        binding.btnLiveToggleMode.setOnClickListener {
            showingObs = !showingObs
            if (showingObs) {
                closeLiveWatch(keepObs = true)
                binding.liveListPanel.visibility = View.GONE
                binding.liveObsPanel.visibility = View.VISIBLE
                binding.btnLiveToggleMode.text = "配信一覧"
                loadObsConfig()
            } else {
                binding.liveObsPanel.visibility = View.GONE
                binding.liveListPanel.visibility = View.VISIBLE
                binding.btnLiveToggleMode.text = "OBS設定"
                loadActiveLives()
            }
        }
        binding.btnLiveCloseWatch.setOnClickListener { closeLiveWatch() }

        // StreamCast 独自ライブプレイヤー HUD 操作 (OS標準コントローラ不使用)
        binding.livePlayerContainer.setOnClickListener {
            setHudVisible(!hudVisible)
        }
        val togglePlayAction = View.OnClickListener {
            val p = livePlayer ?: return@OnClickListener
            if (p.isPlaying) {
                p.pause()
            } else {
                if (p.isCurrentMediaItemLive) p.seekToDefaultPosition()
                p.play()
            }
            updateHudButtons()
            setHudVisible(true)
        }
        binding.btnLiveCenterPlay.setOnClickListener(togglePlayAction)
        binding.btnLiveHudPlay.setOnClickListener(togglePlayAction)
        binding.btnLiveHudEdge.setOnClickListener {
            val p = livePlayer ?: return@setOnClickListener
            p.seekToDefaultPosition()
            p.play()
            updateHudButtons()
            setHudVisible(true)
        }
        binding.btnLiveHudMute.setOnClickListener {
            isMuted = !isMuted
            livePlayer?.volume = if (isMuted) 0f else 1f
            updateHudButtons()
            setHudVisible(true)
        }
        binding.btnLiveHudReload.setOnClickListener {
            if (activeLiveId.isNotBlank() && activeHlsUrl.isNotBlank()) {
                attachLiveHlsPlayer(activeHlsUrl, activeStreamCookie, isManual = true)
            }
        }
        binding.btnLiveRetry.setOnClickListener {
            if (activeLiveId.isNotBlank()) {
                if (activeHlsUrl.isNotBlank()) attachLiveHlsPlayer(activeHlsUrl, activeStreamCookie, isManual = true)
                else openLiveWatch(activeLiveId, binding.tvLiveWatchTitle.text.toString())
            }
        }
        binding.btnLiveHudFs.setOnClickListener { toggleFullscreen(!isFullscreen) }
        binding.btnLiveHudBack.setOnClickListener { toggleFullscreen(false) }

        binding.rvLiveList.layoutManager = LinearLayoutManager(this)
        binding.rvLiveList.adapter = liveAdapter

        binding.rvLiveChat.layoutManager = LinearLayoutManager(this).apply { stackFromEnd = true }
        binding.rvLiveChat.adapter = chatAdapter

        binding.btnLiveChatSend.setOnClickListener {
            val msg = binding.etLiveChat.text.toString().trim()
            if (msg.isBlank() || activeLiveId.isBlank()) return@setOnClickListener
            lifecycleScope.launch {
                val ok = api.postLiveChat(activeLiveId, msg)
                if (ok) {
                    binding.etLiveChat.setText("")
                    refreshChatOnce()
                } else {
                    Toast.makeText(this@LiveActivity, "チャット送信にはログインが必要です", Toast.LENGTH_SHORT).show()
                }
            }
        }

        // OBS コピー・保存・リセット
        binding.etObsRtmp.setOnClickListener { copyText("RTMP URL", binding.etObsRtmp.text.toString()) }
        binding.etObsKey.setOnClickListener { copyText("ストリームキー", binding.etObsKey.text.toString()) }
        binding.btnObsSave.setOnClickListener {
            val t = binding.etObsTitle.text.toString().trim()
            val d = binding.etObsDesc.text.toString().trim()
            lifecycleScope.launch {
                val ok = api.updateMyLiveStream(t, d)
                Toast.makeText(this@LiveActivity, if (ok) "配信情報を保存しました" else "保存に失敗しました (ログイン確認)", Toast.LENGTH_SHORT).show()
            }
        }
        binding.btnObsReset.setOnClickListener {
            AlertDialog.Builder(this)
                .setTitle("ストリームキー再発行")
                .setMessage("現在のキーは無効になります。再発行しますか？")
                .setPositiveButton("再発行") { _, _ ->
                    lifecycleScope.launch {
                        val ok = api.resetMyStreamKey()
                        Toast.makeText(this@LiveActivity, if (ok) "再発行しました" else "失敗しました", Toast.LENGTH_SHORT).show()
                        if (ok) loadObsConfig()
                    }
                }
                .setNegativeButton("キャンセル", null)
                .show()
        }

        val directId = intent.getStringExtra(EXTRA_LIVE_ID) ?: ""
        val openObs = intent.getBooleanExtra(EXTRA_OPEN_OBS, false)
        when {
            directId.isNotBlank() -> openLiveWatch(directId, intent.getStringExtra(EXTRA_TITLE) ?: "ライブ配信")
            openObs -> binding.btnLiveToggleMode.performClick()
            else -> loadActiveLives()
        }
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent?): Boolean {
        if (activeLiveId.isNotBlank()) {
            when (keyCode) {
                KeyEvent.KEYCODE_BACK -> {
                    if (isFullscreen) {
                        toggleFullscreen(false)
                        return true
                    }
                }
                KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE, KeyEvent.KEYCODE_DPAD_CENTER -> {
                    if (isFullscreen) {
                        binding.btnLiveHudPlay.performClick()
                        return true
                    }
                }
            }
        }
        return super.onKeyDown(keyCode, event)
    }

    private fun setHudVisible(visible: Boolean) {
        hudVisible = visible
        binding.liveHudOverlay.visibility = if (visible) View.VISIBLE else View.GONE
        mainHandler.removeCallbacks(hideHudRunnable)
        if (visible && livePlayer?.isPlaying == true) {
            mainHandler.postDelayed(hideHudRunnable, 3500L)
        }
    }

    private fun setWaitOverlay(visible: Boolean, msg: String = "", showRetry: Boolean = true) {
        binding.liveWaitOverlay.visibility = if (visible) View.VISIBLE else View.GONE
        if (msg.isNotBlank()) binding.tvLiveWaitStatus.text = msg
        binding.btnLiveRetry.visibility = if (showRetry) View.VISIBLE else View.GONE
    }

    private fun updateHudButtons() {
        val playing = livePlayer?.isPlaying == true
        val icon = if (playing) R.drawable.ic_pause else R.drawable.ic_play
        binding.btnLiveCenterPlay.setImageResource(icon)
        binding.btnLiveHudPlay.setImageResource(icon)
        binding.btnLiveHudMute.text = if (isMuted) "ミュート" else "音声ON"
    }

    private fun toggleFullscreen(enter: Boolean) {
        isFullscreen = enter
        val controller = WindowCompat.getInsetsController(window, window.decorView)
        if (enter) {
            binding.liveTopBar.visibility = View.GONE
            binding.liveWatchLower.visibility = View.GONE
            binding.btnLiveHudBack.visibility = View.VISIBLE
            binding.liveRoot.setPadding(0, 0, 0, 0)
            val lp = binding.livePlayerContainer.layoutParams as LinearLayout.LayoutParams
            lp.height = ViewGroup.LayoutParams.MATCH_PARENT
            lp.weight = 1f
            binding.livePlayerContainer.layoutParams = lp
            requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
            controller.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
            controller.hide(WindowInsetsCompat.Type.systemBars())
        } else {
            binding.liveTopBar.visibility = View.VISIBLE
            binding.liveWatchLower.visibility = View.VISIBLE
            binding.btnLiveHudBack.visibility = View.GONE
            val lp = binding.livePlayerContainer.layoutParams as LinearLayout.LayoutParams
            lp.height = (232 * resources.displayMetrics.density).toInt()
            lp.weight = 0f
            binding.livePlayerContainer.layoutParams = lp
            requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
            controller.show(WindowInsetsCompat.Type.systemBars())
            WindowInsetsHelper.applySystemBarPadding(binding.liveRoot)
        }
        setHudVisible(true)
    }

    private fun copyText(label: String, text: String) {
        if (text.isBlank()) return
        val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
        cm.setPrimaryClip(ClipData.newPlainText(label, text))
        Toast.makeText(this, "${label}をコピーしました", Toast.LENGTH_SHORT).show()
    }

    private fun loadActiveLives() {
        lifecycleScope.launch {
            val arr = api.getActiveLives()
            val list = mutableListOf<JSONObject>()
            for (i in 0 until arr.length()) arr.optJSONObject(i)?.let { list.add(it) }
            liveAdapter.submit(list)
            binding.tvLiveEmpty.visibility = if (list.isEmpty()) View.VISIBLE else View.GONE
        }
    }

    private fun loadObsConfig() {
        lifecycleScope.launch {
            val obj = api.getMyLiveStream()
            if (obj == null) {
                Toast.makeText(this@LiveActivity, "OBS設定の取得にはログインが必要です", Toast.LENGTH_SHORT).show()
                return@launch
            }
            val rtmp = StreamCastApi.safeStr(obj, "rtmpUrl", StreamCastApi.safeStr(obj, "rtmp_url"))
            val key = StreamCastApi.safeStr(obj, "streamKey", StreamCastApi.safeStr(obj, "stream_key"))
            binding.etObsRtmp.setText(rtmp)
            binding.etObsKey.setText(key)
            binding.etObsTitle.setText(StreamCastApi.safeStr(obj, "title"))
            binding.etObsDesc.setText(StreamCastApi.safeStr(obj, "description"))
        }
    }

    private fun resolveLiveHlsUrl(detail: JSONObject?, liveId: String): String {
        val raw = StreamCastApi.safeStr(
            detail, "hlsPlayUrl",
            StreamCastApi.safeStr(
                detail, "hlsUrl",
                StreamCastApi.safeStr(detail, "hls_url", "/video/stream/live/$liveId/index.m3u8")
            )
        )
        val base = prefs.serverUrl.trimEnd('/')
        return when {
            raw.startsWith("http://") || raw.startsWith("https://") -> raw
            raw.startsWith("/video/") -> "$base$raw"
            raw.startsWith("/") -> "$base/video$raw"
            else -> "$base/video/$raw"
        }
    }

    private fun openLiveWatch(liveId: String, titleHint: String) {
        activeLiveId = liveId
        showingObs = false
        retryJob?.cancel()
        binding.liveListPanel.visibility = View.GONE
        binding.liveObsPanel.visibility = View.GONE
        binding.livePlayerPanel.visibility = View.VISIBLE
        binding.tvLiveWatchTitle.text = titleHint
        binding.tvLiveHudTitle.text = titleHint
        binding.tvLiveWatchMeta.text = "接続中..."
        binding.tvLiveHudState.text = "接続中..."
        setWaitOverlay(true, "ライブ配信情報を取得しています...", showRetry = false)
        setHudVisible(true)

        lifecycleScope.launch {
            val (statusCode, detail) = api.getLiveDetailWithStatus(liveId, pollOnly = false)
            if (isDestroyed || isFinishing || activeLiveId != liveId) return@launch
            if (statusCode == 404) {
                handleLiveEnded("このライブ配信は終了しました")
                return@launch
            }
            if (detail == null) {
                setWaitOverlay(true, "ライブ配信情報の取得に失敗しました", showRetry = true)
                return@launch
            }
            if (detail.optBoolean("locked", false)) {
                setWaitOverlay(true, "このライブ配信はパスワード保護されています", showRetry = false)
                return@launch
            }

            val title = StreamCastApi.safeStr(detail, "title", titleHint)
            val uploader = StreamCastApi.safeStr(
                detail, "uploader_name",
                StreamCastApi.safeStr(detail, "uploaderName", StreamCastApi.safeStr(detail, "uploader_username", ""))
            )
            val viewers = detail.optInt("viewer_count", detail.optInt("viewerCount", 0))
            val hlsUrl = resolveLiveHlsUrl(detail, liveId)
            val sid = StreamCastApi.safeStr(detail, "stream_sid")
            val nonce = StreamCastApi.safeStr(detail, "stream_nonce")
            val streamKey = StreamCastApi.safeStr(detail, "stream_key")
            val streamCookie = if (sid.isNotBlank() && nonce.isNotBlank()) "sc_stream_sid=$sid; sc_stream_nonce=$nonce" else ""

            activeHlsUrl = hlsUrl
            activeStreamCookie = streamCookie
            activeStreamKey = streamKey
            activeStreamNonce = nonce

            binding.tvLiveWatchTitle.text = title
            binding.tvLiveHudTitle.text = title
            binding.tvLiveHudViewers.text = "${viewers}人視聴中"
            binding.tvLiveWatchMeta.text = listOfNotNull(
                uploader.takeIf { it.isNotBlank() },
                "LIVE · ${viewers}人視聴中"
            ).joinToString(" · ")

            attachLiveHlsPlayer(hlsUrl, streamCookie, isManual = false)
            startChatPolling()
            startMetaPolling()
        }
    }

    private fun handleLiveEnded(message: String) {
        retryJob?.cancel()
        chatPollJob?.cancel()
        metaPollJob?.cancel()
        releaseLivePlayer()
        binding.tvLiveHudState.text = "配信終了"
        setWaitOverlay(true, message, showRetry = false)
    }

    @OptIn(UnstableApi::class)
    private fun attachLiveHlsPlayer(hlsUrl: String, streamCookie: String, isManual: Boolean) {
        if (isDestroyed || isFinishing || activeLiveId.isBlank()) return
        retryJob?.cancel()
        setWaitOverlay(
            true,
            if (isManual) "ライブストリームへ再接続しています..." else "ライブ映像の受信を待機しています...",
            showRetry = true
        )
        binding.tvLiveHudState.text = "接続中..."

        val headers = mutableMapOf(
            "User-Agent" to StreamCastApi.ANDROID_UA,
            "X-SC-Client" to "native_app",
            "X-SC-Device-Id" to prefs.getOrCreateDeviceId(if (prefs.isTvDevice()) "tv" else "mob")
        )
        if (activeStreamKey.isNotBlank()) headers["X-SC-Stream-Key"] = activeStreamKey
        if (activeStreamNonce.isNotBlank()) headers["X-SC-Nonce"] = activeStreamNonce
        val tok = prefs.authToken
        val cookies = mutableListOf<String>()
        if (streamCookie.isNotBlank()) cookies.add(streamCookie)
        if (tok.isNotBlank()) {
            headers["Authorization"] = "Bearer $tok"
            cookies.add("sc_auth=$tok")
        }
        if (cookies.isNotEmpty()) headers["Cookie"] = cookies.joinToString("; ")

        val okFactory = OkHttpDataSource.Factory(api.httpClient)
            .setUserAgent(StreamCastApi.ANDROID_UA)
            .setDefaultRequestProperties(headers)
        val dsFactory = DefaultDataSource.Factory(this, okFactory)
        val hlsSource = HlsMediaSource.Factory(dsFactory)
            .setAllowChunklessPreparation(true)
            .createMediaSource(MediaItem.fromUri(Uri.parse(hlsUrl)))

        releaseLivePlayer()
        val exo = ExoPlayer.Builder(this).build()
        livePlayer = exo
        exo.volume = if (isMuted) 0f else 1f
        binding.livePlayerView.player = exo

        exo.addListener(object : Player.Listener {
            override fun onPlaybackStateChanged(playbackState: Int) {
                when (playbackState) {
                    Player.STATE_BUFFERING -> {
                        binding.tvLiveHudState.text = "バッファリング中..."
                    }
                    Player.STATE_READY -> {
                        setWaitOverlay(false)
                        binding.tvLiveHudState.text = "リアルタイム再生中"
                        updateHudButtons()
                        setHudVisible(true)
                    }
                    Player.STATE_ENDED -> {
                        setWaitOverlay(true, "ストリームが終了または中断されました。自動再接続しています...", showRetry = true)
                        scheduleAutoRetry()
                    }
                }
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                updateHudButtons()
                if (isPlaying) {
                    setWaitOverlay(false)
                    mainHandler.removeCallbacks(hideHudRunnable)
                    mainHandler.postDelayed(hideHudRunnable, 3200L)
                } else {
                    mainHandler.removeCallbacks(hideHudRunnable)
                    setHudVisible(true)
                }
            }

            override fun onPlayerError(error: PlaybackException) {
                if (activeLiveId.isBlank() || livePlayer !== exo) return
                com.streamcast.app.diag.AppDiagReporter.reportDetailedError(
                    context = this@LiveActivity,
                    category = "player_error",
                    level = "warn",
                    message = "Live ExoPlayer ${error.errorCodeName}: ${error.message ?: ""}",
                    url = activeHlsUrl,
                    stack = error.stackTraceToString(),
                    extraContext = JSONObject().put("liveId", activeLiveId)
                )
                binding.tvLiveHudState.text = "再接続待機中..."
                setWaitOverlay(true, "配信映像を生成中または接続待機中です。自動で再接続しています...", showRetry = true)
                scheduleAutoRetry()
            }
        })

        exo.setMediaSource(hlsSource)
        exo.prepare()
        exo.play()
        updateHudButtons()
    }

    private fun scheduleAutoRetry() {
        retryJob?.cancel()
        val lid = activeLiveId
        val url = activeHlsUrl
        val cookie = activeStreamCookie
        if (lid.isBlank() || url.isBlank()) return
        retryJob = lifecycleScope.launch {
            delay(2500L)
            if (isActive && !isDestroyed && !isFinishing && activeLiveId == lid) {
                attachLiveHlsPlayer(url, cookie, isManual = false)
            }
        }
    }

    private fun startMetaPolling() {
        metaPollJob?.cancel()
        metaPollJob = lifecycleScope.launch {
            while (isActive && activeLiveId.isNotBlank()) {
                delay(8000L)
                val lid = activeLiveId
                if (lid.isBlank()) break
                val (code, detail) = api.getLiveDetailWithStatus(lid, pollOnly = true)
                if (activeLiveId != lid) break
                if (code == 404) {
                    handleLiveEnded("このライブ配信は終了しました")
                    break
                }
                if (detail == null) continue
                val viewers = detail.optInt("viewer_count", detail.optInt("viewerCount", 0))
                val uploader = StreamCastApi.safeStr(
                    detail, "uploader_name",
                    StreamCastApi.safeStr(detail, "uploaderName", StreamCastApi.safeStr(detail, "uploader_username", ""))
                )
                val isLive = detail.optInt("is_live", 0) == 1
                binding.tvLiveHudViewers.text = "${viewers}人視聴中"
                binding.tvLiveWatchMeta.text = listOfNotNull(
                    uploader.takeIf { it.isNotBlank() },
                    if (isLive) "LIVE · ${viewers}人視聴中" else "配信終了 / オフライン"
                ).joinToString(" · ")
            }
        }
    }

    private fun startChatPolling() {
        chatPollJob?.cancel()
        chatPollJob = lifecycleScope.launch {
            while (isActive && activeLiveId.isNotBlank()) {
                val ended = refreshChatOnce()
                if (ended) break
                delay(3000)
            }
        }
    }

    private suspend fun refreshChatOnce(): Boolean {
        val lid = activeLiveId
        if (lid.isBlank()) return true
        val (code, arr) = api.getLiveChatWithStatus(lid)
        if (code == 404) {
            handleLiveEnded("このライブ配信は終了しました")
            return true
        }
        if (activeLiveId != lid) return true
        val list = mutableListOf<JSONObject>()
        for (i in 0 until arr.length()) arr.optJSONObject(i)?.let { list.add(it) }
        chatAdapter.submit(list)
        if (list.isNotEmpty()) binding.rvLiveChat.scrollToPosition(list.size - 1)
        return false
    }

    private fun closeLiveWatch(keepObs: Boolean = false) {
        if (isFullscreen) toggleFullscreen(false)
        activeLiveId = ""
        activeHlsUrl = ""
        activeStreamCookie = ""
        activeStreamKey = ""
        activeStreamNonce = ""
        retryJob?.cancel()
        chatPollJob?.cancel()
        metaPollJob?.cancel()
        mainHandler.removeCallbacks(hideHudRunnable)
        releaseLivePlayer()
        binding.livePlayerPanel.visibility = View.GONE
        if (!keepObs) {
            binding.liveObsPanel.visibility = View.GONE
            binding.liveListPanel.visibility = View.VISIBLE
            binding.btnLiveToggleMode.text = "OBS設定"
            loadActiveLives()
        }
    }

    private fun releaseLivePlayer() {
        binding.livePlayerView.player = null
        try { livePlayer?.release() } catch (_: Exception) {}
        livePlayer = null
    }

    override fun onPause() {
        super.onPause()
        livePlayer?.pause()
    }

    override fun onDestroy() {
        retryJob?.cancel()
        chatPollJob?.cancel()
        metaPollJob?.cancel()
        mainHandler.removeCallbacks(hideHudRunnable)
        releaseLivePlayer()
        super.onDestroy()
    }

    inner class LiveListAdapter : RecyclerView.Adapter<LiveListAdapter.VH>() {
        private var items: List<JSONObject> = emptyList()
        fun submit(newItems: List<JSONObject>) { items = newItems; notifyDataSetChanged() }
        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int) =
            VH(ItemRelatedVideoBinding.inflate(LayoutInflater.from(parent.context), parent, false))
        override fun getItemCount() = items.size
        override fun onBindViewHolder(holder: VH, position: Int) {
            val o = items[position]
            val id = StreamCastApi.safeStr(o, "id")
            val title = StreamCastApi.safeStr(o, "title", "ライブ配信")
            val uploader = StreamCastApi.safeStr(
                o, "uploader_name",
                StreamCastApi.safeStr(o, "uploaderName", StreamCastApi.safeStr(o, "uploader_username", ""))
            )
            val viewers = o.optInt("viewer_count", o.optInt("viewerCount", 0))
            val thumb = StreamCastApi.safeStr(o, "thumbnailUrl", StreamCastApi.safeStr(o, "thumbnail"))
            val b = holder.binding
            if (thumb.isNotBlank()) b.ivRelThumb.load(api.resolveImageUrl(id, thumb)) else b.ivRelThumb.setImageDrawable(null)
            b.tvRelDur.text = "LIVE"
            b.tvRelTitle.text = title
            b.tvRelMeta.text = listOfNotNull(uploader.takeIf { it.isNotBlank() }, "${viewers}人視聴中").joinToString(" · ")
            b.root.setOnClickListener { openLiveWatch(id, title) }
        }
        inner class VH(val binding: ItemRelatedVideoBinding) : RecyclerView.ViewHolder(binding.root)
    }

    inner class LiveChatAdapter : RecyclerView.Adapter<LiveChatAdapter.VH>() {
        private var items: List<JSONObject> = emptyList()
        fun submit(newItems: List<JSONObject>) { items = newItems; notifyDataSetChanged() }
        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int) =
            VH(ItemCommentBinding.inflate(LayoutInflater.from(parent.context), parent, false))
        override fun getItemCount() = items.size
        override fun onBindViewHolder(holder: VH, position: Int) {
            val o = items[position]
            val b = holder.binding
            b.tvCommentUser.text = StreamCastApi.safeStr(o, "display_name", StreamCastApi.safeStr(o, "username", "視聴者"))
            b.tvCommentDate.text = StreamCastApi.safeStr(o, "created_at").takeLast(8)
            b.tvCommentBody.text = StreamCastApi.safeStr(o, "message", StreamCastApi.safeStr(o, "content"))
        }
        inner class VH(val binding: ItemCommentBinding) : RecyclerView.ViewHolder(binding.root)
    }

    companion object {
        const val EXTRA_LIVE_ID = "live_id"
        const val EXTRA_TITLE = "title"
        const val EXTRA_OPEN_OBS = "open_obs"

        fun open(context: Context, liveId: String = "", title: String = "", openObs: Boolean = false) {
            context.startActivity(Intent(context, LiveActivity::class.java).apply {
                putExtra(EXTRA_LIVE_ID, liveId)
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_OPEN_OBS, openObs)
            })
        }
    }
}
