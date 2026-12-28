package com.streamcast.app.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Toast
import androidx.annotation.OptIn
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import androidx.media3.common.MediaItem
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultDataSource
import androidx.media3.datasource.okhttp.OkHttpDataSource
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import coil.load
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
    private var activeLiveId: String = ""
    private var showingObs: Boolean = false

    private val liveAdapter = LiveListAdapter()
    private val chatAdapter = LiveChatAdapter()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = AppPrefs(this)
        api = StreamCastApi(prefs)
        binding = ActivityLiveBinding.inflate(layoutInflater)
        setContentView(binding.root)
        WindowInsetsHelper.applySystemBarPadding(binding.liveRoot)

        binding.btnLiveBack.setOnClickListener {
            if (activeLiveId.isNotBlank()) closeLiveWatch() else finish()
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
            val key = StreamCastApi.safeStr(obj, "stream_key", StreamCastApi.safeStr(obj, "streamKey"))
            binding.etObsRtmp.setText(rtmp)
            binding.etObsKey.setText(key)
            binding.etObsTitle.setText(StreamCastApi.safeStr(obj, "title"))
            binding.etObsDesc.setText(StreamCastApi.safeStr(obj, "description"))
        }
    }

    @OptIn(UnstableApi::class)
    private fun openLiveWatch(liveId: String, titleHint: String) {
        activeLiveId = liveId
        showingObs = false
        binding.liveListPanel.visibility = View.GONE
        binding.liveObsPanel.visibility = View.GONE
        binding.livePlayerPanel.visibility = View.VISIBLE
        binding.tvLiveWatchTitle.text = titleHint
        binding.tvLiveWatchMeta.text = "接続中..."

        lifecycleScope.launch {
            val detail = api.getLiveDetail(liveId)
            if (isDestroyed || isFinishing || activeLiveId != liveId) return@launch
            val title = StreamCastApi.safeStr(detail, "title", titleHint)
            val uploader = StreamCastApi.safeStr(detail, "uploaderName", StreamCastApi.safeStr(detail, "username", ""))
            val viewers = detail?.optInt("viewerCount", detail.optInt("viewers", 0)) ?: 0
            val rawHls = StreamCastApi.safeStr(detail, "hlsUrl", StreamCastApi.safeStr(detail, "streamUrl", "/video/live/$liveId/index.m3u8"))
            val hlsUrl = when {
                rawHls.startsWith("http://") || rawHls.startsWith("https://") -> rawHls
                rawHls.startsWith("/video/") -> "${prefs.serverUrl}$rawHls"
                rawHls.startsWith("/") -> "${prefs.serverUrl}/video$rawHls"
                else -> "${prefs.serverUrl}/video/$rawHls"
            }

            binding.tvLiveWatchTitle.text = title
            binding.tvLiveWatchMeta.text = listOfNotNull(
                uploader.takeIf { it.isNotBlank() },
                "LIVE · ${viewers}人視聴中"
            ).joinToString(" · ")

            val headers = mutableMapOf(
                "User-Agent" to StreamCastApi.ANDROID_UA,
                "X-SC-Client" to "native_app"
            )
            val tok = prefs.authToken
            if (tok.isNotBlank()) {
                headers["Authorization"] = "Bearer $tok"
                headers["Cookie"] = "sc_auth=$tok"
            }
            val okFactory = OkHttpDataSource.Factory(api.httpClient)
                .setUserAgent(StreamCastApi.ANDROID_UA)
                .setDefaultRequestProperties(headers)
            val dsFactory = DefaultDataSource.Factory(this@LiveActivity, okFactory)
            val sourceFactory = DefaultMediaSourceFactory(dsFactory)

            releaseLivePlayer()
            val exo = ExoPlayer.Builder(this@LiveActivity).build()
            livePlayer = exo
            binding.livePlayerView.player = exo
            exo.setMediaSource(sourceFactory.createMediaSource(MediaItem.fromUri(Uri.parse(hlsUrl))))
            exo.prepare()
            exo.play()

            startChatPolling()
        }
    }

    private fun startChatPolling() {
        chatPollJob?.cancel()
        chatPollJob = lifecycleScope.launch {
            while (isActive && activeLiveId.isNotBlank()) {
                refreshChatOnce()
                delay(3000)
            }
        }
    }

    private suspend fun refreshChatOnce() {
        if (activeLiveId.isBlank()) return
        val arr = api.getLiveChat(activeLiveId)
        val list = mutableListOf<JSONObject>()
        for (i in 0 until arr.length()) arr.optJSONObject(i)?.let { list.add(it) }
        chatAdapter.submit(list)
        if (list.isNotEmpty()) binding.rvLiveChat.scrollToPosition(list.size - 1)
    }

    private fun closeLiveWatch(keepObs: Boolean = false) {
        activeLiveId = ""
        chatPollJob?.cancel()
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
        chatPollJob?.cancel()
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
            val uploader = StreamCastApi.safeStr(o, "uploaderName", StreamCastApi.safeStr(o, "username", ""))
            val viewers = o.optInt("viewerCount", o.optInt("viewers", 0))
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
