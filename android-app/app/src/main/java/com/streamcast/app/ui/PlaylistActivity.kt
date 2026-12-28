package com.streamcast.app.ui

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.EditText
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import coil.load
import com.google.android.material.chip.Chip
import com.streamcast.app.R
import com.streamcast.app.databinding.ActivityPlaylistBinding
import com.streamcast.app.databinding.ItemRelatedVideoBinding
import com.streamcast.app.model.FormatUtils
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.prefs.AppPrefs
import kotlinx.coroutines.launch
import org.json.JSONObject

class PlaylistActivity : AppCompatActivity() {

    private lateinit var binding: ActivityPlaylistBinding
    private lateinit var prefs: AppPrefs
    private lateinit var api: StreamCastApi

    private var playlistId: String = ""
    private var allEpisodes: List<JSONObject> = emptyList()
    private val itemAdapter = PlaylistItemAdapter()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = AppPrefs(this)
        api = StreamCastApi(prefs)
        binding = ActivityPlaylistBinding.inflate(layoutInflater)
        setContentView(binding.root)
        WindowInsetsHelper.applySystemBarPadding(binding.playlistRoot)

        playlistId = intent.getStringExtra(EXTRA_PLAYLIST_ID) ?: ""
        val titleHint = intent.getStringExtra(EXTRA_TITLE) ?: "プレイリスト"
        binding.tvPlTitle.text = titleHint

        binding.btnPlBack.setOnClickListener { finish() }
        binding.rvPlItems.layoutManager = LinearLayoutManager(this)
        binding.rvPlItems.adapter = itemAdapter

        if (playlistId.isNotBlank()) {
            binding.btnPlCreate.visibility = View.GONE
            loadPlaylistDetail(playlistId)
        } else {
            binding.btnPlCreate.visibility = View.VISIBLE
            binding.btnPlCreate.setOnClickListener { showCreatePlaylistDialog() }
            loadAllPlaylists()
        }
    }

    private fun loadAllPlaylists() {
        binding.tvPlEmpty.visibility = View.VISIBLE
        binding.tvPlEmpty.text = "読み込み中..."
        lifecycleScope.launch {
            val arr = api.getPlaylists()
            val list = mutableListOf<JSONObject>()
            for (i in 0 until arr.length()) arr.optJSONObject(i)?.let { list.add(it) }
            itemAdapter.submitPlaylists(list)
            binding.tvPlEmpty.visibility = if (list.isEmpty()) View.VISIBLE else View.GONE
            if (list.isEmpty()) binding.tvPlEmpty.text = "プレイリストがありません"
        }
    }

    private fun loadPlaylistDetail(id: String) {
        binding.tvPlEmpty.visibility = View.VISIBLE
        binding.tvPlEmpty.text = "読み込み中..."
        lifecycleScope.launch {
            val detail = api.getPlaylistDetails(id)
            if (detail == null) {
                binding.tvPlEmpty.text = "プレイリストを取得できませんでした"
                return@launch
            }
            val plObj = detail.optJSONObject("playlist") ?: detail
            binding.tvPlTitle.text = StreamCastApi.safeStr(plObj, "title", binding.tvPlTitle.text.toString())

            val eps = mutableListOf<JSONObject>()
            val seasonsArr = detail.optJSONArray("seasons")
            val seasonNames = mutableListOf<Pair<Int, String>>()

            if (seasonsArr != null && seasonsArr.length() > 0) {
                for (s in 0 until seasonsArr.length()) {
                    val so = seasonsArr.optJSONObject(s) ?: continue
                    val sNum = so.optInt("season_number", s + 1)
                    val sTitle = StreamCastApi.safeStr(so, "title", "シーズン $sNum")
                    val vArr = so.optJSONArray("videos") ?: so.optJSONArray("episodes")
                    if (vArr != null && vArr.length() > 0) {
                        seasonNames.add(sNum to sTitle)
                        for (j in 0 until vArr.length()) {
                            val vo = vArr.optJSONObject(j) ?: continue
                            vo.put("_seasonNum", sNum)
                            eps.add(vo)
                        }
                    }
                }
            }
            if (eps.isEmpty()) {
                val arr = detail.optJSONArray("videos") ?: detail.optJSONArray("items")
                if (arr != null) {
                    for (i in 0 until arr.length()) arr.optJSONObject(i)?.let { eps.add(it) }
                }
            }

            allEpisodes = eps
            if (seasonNames.size > 1) {
                binding.svPlSeasons.visibility = View.VISIBLE
                binding.cgPlSeasons.removeAllViews()
                val allChip = Chip(this@PlaylistActivity).apply {
                    text = "すべて (${eps.size})"
                    isCheckable = true
                    isChecked = true
                    setChipBackgroundColorResource(R.color.sc_surface)
                    setTextColor(0xFFE2E8F0.toInt())
                    setOnClickListener { itemAdapter.submitEpisodes(allEpisodes) }
                }
                binding.cgPlSeasons.addView(allChip)
                seasonNames.forEach { (num, name) ->
                    val chip = Chip(this@PlaylistActivity).apply {
                        text = name
                        isCheckable = true
                        setChipBackgroundColorResource(R.color.sc_surface)
                        setTextColor(0xFFE2E8F0.toInt())
                        setOnClickListener {
                            itemAdapter.submitEpisodes(allEpisodes.filter { it.optInt("_seasonNum", 1) == num })
                        }
                    }
                    binding.cgPlSeasons.addView(chip)
                }
            } else {
                binding.svPlSeasons.visibility = View.GONE
            }

            itemAdapter.submitEpisodes(allEpisodes)
            binding.tvPlEmpty.visibility = if (allEpisodes.isEmpty()) View.VISIBLE else View.GONE
            if (allEpisodes.isEmpty()) binding.tvPlEmpty.text = "動画が登録されていません"
        }
    }

    private fun showCreatePlaylistDialog() {
        val et = EditText(this).apply { hint = "プレイリスト名を入力" }
        val pad = (18 * resources.displayMetrics.density).toInt()
        et.setPadding(pad, pad, pad, pad)
        AlertDialog.Builder(this)
            .setTitle("プレイリストを作成")
            .setView(et)
            .setPositiveButton("作成") { _, _ ->
                val title = et.text.toString().trim()
                if (title.isBlank()) return@setPositiveButton
                lifecycleScope.launch {
                    val ok = api.createPlaylist(title)
                    Toast.makeText(this@PlaylistActivity, if (ok) "作成しました" else "作成に失敗しました (ログイン確認)", Toast.LENGTH_SHORT).show()
                    if (ok) loadAllPlaylists()
                }
            }
            .setNegativeButton("キャンセル", null)
            .show()
    }

    inner class PlaylistItemAdapter : RecyclerView.Adapter<PlaylistItemAdapter.VH>() {
        private var modePlaylists: Boolean = true
        private var items: List<JSONObject> = emptyList()

        fun submitPlaylists(list: List<JSONObject>) {
            modePlaylists = true
            items = list
            notifyDataSetChanged()
        }

        fun submitEpisodes(list: List<JSONObject>) {
            modePlaylists = false
            items = list
            notifyDataSetChanged()
        }

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int) =
            VH(ItemRelatedVideoBinding.inflate(LayoutInflater.from(parent.context), parent, false))

        override fun getItemCount() = items.size

        override fun onBindViewHolder(holder: VH, position: Int) {
            val o = items[position]
            val b = holder.binding
            if (modePlaylists) {
                val id = StreamCastApi.safeStr(o, "id")
                val title = StreamCastApi.safeStr(o, "title", "無題")
                val count = o.optInt("video_count", o.optInt("videoCount", 0))
                val firstVid = StreamCastApi.safeStr(o, "first_video_id", StreamCastApi.safeStr(o, "firstVideoId"))
                val thumb = StreamCastApi.safeStr(o, "thumbnailUrl", StreamCastApi.safeStr(o, "thumbnail"))
                val imgUrl = when {
                    thumb.isNotBlank() -> api.resolveImageUrl(firstVid.ifBlank { id }, thumb)
                    firstVid.isNotBlank() -> api.resolveImageUrl(firstVid, "")
                    else -> ""
                }
                if (imgUrl.isNotBlank()) b.ivRelThumb.load(imgUrl) else b.ivRelThumb.setImageDrawable(null)
                b.tvRelDur.text = "${count}本"
                b.tvRelTitle.text = title
                val vis = if (StreamCastApi.safeStr(o, "visibility") == "private") "非公開" else "公開"
                b.tvRelMeta.text = "$vis · ${StreamCastApi.safeStr(o, "creator_name", StreamCastApi.safeStr(o, "username", ""))}"
                b.root.setOnClickListener { open(this@PlaylistActivity, id, title) }
            } else {
                val vid = StreamCastApi.safeStr(o, "id", StreamCastApi.safeStr(o, "video_id"))
                val title = StreamCastApi.safeStr(o, "title", "無題")
                val dur = o.optDouble("duration", 0.0)
                val views = o.optLong("views", 0L)
                val thumb = StreamCastApi.safeStr(o, "thumbnailUrl", StreamCastApi.safeStr(o, "thumbnail"))
                b.ivRelThumb.load(api.resolveImageUrl(vid, thumb))
                b.tvRelDur.text = FormatUtils.duration(dur)
                b.tvRelTitle.text = "${position + 1}. $title"
                b.tvRelMeta.text = FormatUtils.views(views)
                b.root.setOnClickListener { WatchActivity.open(this@PlaylistActivity, vid, title) }
            }
        }

        inner class VH(val binding: ItemRelatedVideoBinding) : RecyclerView.ViewHolder(binding.root)
    }

    companion object {
        const val EXTRA_PLAYLIST_ID = "playlist_id"
        const val EXTRA_TITLE = "title"

        fun open(context: Context, playlistId: String = "", title: String = "プレイリスト") {
            context.startActivity(Intent(context, PlaylistActivity::class.java).apply {
                putExtra(EXTRA_PLAYLIST_ID, playlistId)
                putExtra(EXTRA_TITLE, title)
            })
        }
    }
}
