package com.streamcast.app.ui

import android.graphics.Color
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.view.inputmethod.EditorInfo
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.GridLayoutManager
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import coil.load
import com.streamcast.app.R
import com.streamcast.app.databinding.ActivitySearchBinding
import com.streamcast.app.databinding.ItemRelatedVideoBinding
import com.streamcast.app.model.FormatUtils
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.prefs.AppPrefs
import kotlinx.coroutines.launch

class SearchActivity : AppCompatActivity() {

    internal data class SearchResultRow(
        val id: String,
        val title: String,
        val thumbnailUrl: String,
        val durationSec: Double,
        val views: Long,
        val uploaderName: String,
        val startSec: Double = 0.0,
        val subtitleSnippet: String = ""
    )

    private lateinit var binding: ActivitySearchBinding
    private lateinit var prefs: AppPrefs
    private lateinit var api: StreamCastApi
    private val adapter = ResultAdapter()
    private var searchMode: String = "video" // "video" | "transcript" | "ai"
    private var lastQuery: String = ""

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = AppPrefs(this)
        api = StreamCastApi(prefs)
        binding = ActivitySearchBinding.inflate(layoutInflater)
        setContentView(binding.root)
        WindowInsetsHelper.applySystemBarPadding(binding.root)

        binding.btnSearchBack.setOnClickListener { finish() }
        binding.rvSearchResults.layoutManager = if (prefs.isTablet()) {
            GridLayoutManager(this, 2)
        } else {
            LinearLayoutManager(this)
        }
        binding.rvSearchResults.adapter = adapter

        binding.tabSearchVideo.setOnClickListener { switchSearchMode("video") }
        binding.tabSearchTranscript.setOnClickListener { switchSearchMode("transcript") }
        binding.tabSearchAi.setOnClickListener { switchSearchMode("ai") }

        val runSearch = {
            val q = binding.etSearchQuery.text.toString().trim()
            if (q.isNotBlank()) performSearch(q)
        }
        binding.btnSearchGo.setOnClickListener { runSearch() }
        binding.etSearchQuery.setOnEditorActionListener { _, actionId, _ ->
            if (actionId == EditorInfo.IME_ACTION_SEARCH) {
                runSearch()
                true
            } else false
        }
        binding.etSearchQuery.requestFocus()

        // 管理者 & Gemini スマート検索が ON の場合のみ AI 検索タブを表示
        lifecycleScope.launch {
            val cfg = api.getPluginPublicConfig()
            val isAdmin = cfg?.optBoolean("isAdmin", false) == true
            val g = cfg?.optJSONObject("gemini")
            val canAiSearch = isAdmin && g?.optBoolean("enabled", false) == true && g.optBoolean("smartSearch", false)
            binding.tabSearchAi.visibility = if (canAiSearch) View.VISIBLE else View.GONE
        }
    }

    private fun switchSearchMode(mode: String) {
        searchMode = mode
        val tabs = listOf(
            "video" to binding.tabSearchVideo,
            "transcript" to binding.tabSearchTranscript,
            "ai" to binding.tabSearchAi
        )
        tabs.forEach { (key, tv) ->
            val active = key == mode
            tv.setBackgroundResource(if (active) R.drawable.bg_play_pill else R.drawable.bg_action_chip)
            tv.setTextColor(
                if (active) Color.parseColor("#080C14")
                else if (key == "ai") Color.parseColor("#38BDF8") else Color.parseColor("#CBD5E1")
            )
        }
        val q = binding.etSearchQuery.text.toString().trim().ifBlank { lastQuery }
        if (q.isNotBlank()) performSearch(q)
    }

    private fun performSearch(query: String) {
        lastQuery = query
        val modeLabel = when (searchMode) {
            "transcript" -> "字幕セリフ"
            "ai" -> "AI スマート"
            else -> "動画"
        }
        binding.tvSearchStatus.visibility = View.VISIBLE
        binding.tvSearchStatus.text = "「$query」を${modeLabel}検索中..."
        lifecycleScope.launch {
            val list = mutableListOf<SearchResultRow>()
            when (searchMode) {
                "transcript" -> {
                    val arr = api.searchTranscript(query)
                    for (i in 0 until arr.length()) {
                        val o = arr.optJSONObject(i) ?: continue
                        val vid = StreamCastApi.safeStr(o, "video_id", StreamCastApi.safeStr(o, "id"))
                        if (vid.isBlank()) continue
                        list.add(
                            SearchResultRow(
                                id = vid,
                                title = StreamCastApi.safeStr(o, "video_title", StreamCastApi.safeStr(o, "title", "無題")),
                                thumbnailUrl = api.resolveImageUrl(vid, o.optString("thumbnail", "")),
                                durationSec = o.optDouble("duration", 0.0),
                                views = o.optLong("views", 0L),
                                uploaderName = StreamCastApi.safeStr(o, "uploader_name"),
                                startSec = o.optDouble("start_sec", 0.0),
                                subtitleSnippet = StreamCastApi.safeStr(o, "text")
                            )
                        )
                    }
                }
                "ai" -> {
                    val (arr, err) = api.smartSearchAi(query)
                    if (arr == null && err.isNotBlank()) {
                        adapter.submit(emptyList())
                        binding.tvSearchStatus.visibility = View.VISIBLE
                        binding.tvSearchStatus.text = err
                        return@launch
                    }
                    if (arr != null) {
                        for (i in 0 until arr.length()) {
                            val o = arr.optJSONObject(i) ?: continue
                            val id = StreamCastApi.safeStr(o, "id")
                            if (id.isBlank()) continue
                            list.add(
                                SearchResultRow(
                                    id = id,
                                    title = StreamCastApi.safeStr(o, "title", "無題"),
                                    thumbnailUrl = api.resolveImageUrl(id, o.optString("thumbnailUrl", o.optString("thumbnail", ""))),
                                    durationSec = o.optDouble("duration", 0.0),
                                    views = o.optLong("views", 0L),
                                    uploaderName = StreamCastApi.safeStr(o, "uploaderName", StreamCastApi.safeStr(o, "uploader_name"))
                                )
                            )
                        }
                    }
                }
                else -> {
                    val resp = api.searchVideos(query)
                    val arr = resp?.optJSONArray("videos") ?: resp?.optJSONArray("results") ?: resp?.optJSONArray("items")
                    if (arr != null) {
                        for (i in 0 until arr.length()) {
                            val o = arr.optJSONObject(i) ?: continue
                            val id = StreamCastApi.safeStr(o, "id")
                            if (id.isBlank()) continue
                            list.add(
                                SearchResultRow(
                                    id = id,
                                    title = StreamCastApi.safeStr(o, "title", "無題"),
                                    thumbnailUrl = api.resolveImageUrl(id, o.optString("thumbnailUrl", o.optString("thumbnail", ""))),
                                    durationSec = o.optDouble("duration", 0.0),
                                    views = o.optLong("views", 0L),
                                    uploaderName = StreamCastApi.safeStr(o, "uploaderName", StreamCastApi.safeStr(o, "uploader_name"))
                                )
                            )
                        }
                    }
                }
            }
            adapter.submit(list)
            if (list.isEmpty()) {
                binding.tvSearchStatus.visibility = View.VISIBLE
                binding.tvSearchStatus.text = if (searchMode == "transcript") {
                    "字幕セリフに一致する動画が見つかりませんでした"
                } else {
                    "該当する動画が見つかりませんでした"
                }
            } else {
                binding.tvSearchStatus.visibility = View.GONE
            }
        }
    }

    private inner class ResultAdapter : RecyclerView.Adapter<ResultAdapter.VH>() {
        private var items: List<SearchResultRow> = emptyList()

        fun submit(newItems: List<SearchResultRow>) {
            items = newItems
            notifyDataSetChanged()
        }

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): VH {
            val b = ItemRelatedVideoBinding.inflate(LayoutInflater.from(parent.context), parent, false)
            return VH(b)
        }

        override fun getItemCount(): Int = items.size

        override fun onBindViewHolder(holder: VH, position: Int) {
            val item = items[position]
            val b = holder.binding
            b.ivRelThumb.load(item.thumbnailUrl)
            val isTranscript = item.subtitleSnippet.isNotBlank()
            b.tvRelDur.text = if (isTranscript) FormatUtils.duration(item.startSec) else FormatUtils.duration(item.durationSec)
            b.tvRelDur.setTextColor(if (isTranscript) Color.parseColor("#38BDF8") else Color.WHITE)
            b.tvRelTitle.text = item.title
            b.tvRelMeta.maxLines = if (isTranscript) 2 else 1
            b.tvRelMeta.text = if (isTranscript) {
                "「${item.subtitleSnippet}」"
            } else {
                listOfNotNull(
                    item.uploaderName.takeIf { it.isNotBlank() },
                    FormatUtils.views(item.views)
                ).joinToString(" · ")
            }
            b.root.setOnClickListener {
                WatchActivity.open(this@SearchActivity, item.id, item.title, startSec = item.startSec)
            }
        }

        inner class VH(val binding: ItemRelatedVideoBinding) : RecyclerView.ViewHolder(binding.root)
    }
}
