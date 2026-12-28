package com.streamcast.app.ui

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.LayoutInflater
import android.view.ViewGroup
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import coil.load
import com.streamcast.app.databinding.ActivityChannelBinding
import com.streamcast.app.databinding.ItemRelatedVideoBinding
import com.streamcast.app.model.FormatUtils
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.prefs.AppPrefs
import kotlinx.coroutines.launch
import org.json.JSONObject

class ChannelActivity : AppCompatActivity() {

    private lateinit var binding: ActivityChannelBinding
    private lateinit var prefs: AppPrefs
    private lateinit var api: StreamCastApi

    private var channelId: String = ""
    private val videoAdapter = ChannelVideoAdapter()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = AppPrefs(this)
        api = StreamCastApi(prefs)
        binding = ActivityChannelBinding.inflate(layoutInflater)
        setContentView(binding.root)
        WindowInsetsHelper.applySystemBarPadding(binding.channelRoot)

        channelId = intent.getStringExtra(EXTRA_CHANNEL_ID) ?: ""
        val nameHint = intent.getStringExtra(EXTRA_CHANNEL_NAME) ?: "チャンネル"
        binding.tvChBarTitle.text = nameHint
        binding.tvChName.text = nameHint

        binding.btnChBack.setOnClickListener { finish() }
        binding.rvChVideos.layoutManager = LinearLayoutManager(this)
        binding.rvChVideos.adapter = videoAdapter

        binding.btnChSub.setOnClickListener {
            if (channelId.isBlank()) return@setOnClickListener
            lifecycleScope.launch {
                val (ok, msg) = api.toggleSubscribe(channelId)
                Toast.makeText(this@ChannelActivity, msg, Toast.LENGTH_SHORT).show()
                if (ok) loadChannel()
            }
        }

        if (channelId.isNotBlank()) loadChannel()
    }

    private fun loadChannel() {
        lifecycleScope.launch {
            val ch = api.getChannel(channelId)
            if (ch != null) {
                val isPrivate = ch.optBoolean("isPrivateChannel", false)
                val subsHidden = ch.optBoolean("subscribers_hidden", false)
                val name = StreamCastApi.safeStr(ch, "display_name", StreamCastApi.safeStr(ch, "username", "チャンネル"))
                val subs = ch.optInt("subscriber_count", ch.optInt("subscribers", 0))
                val isSub = ch.optBoolean("is_subscribed", ch.optBoolean("subscribed", false))
                val icon = StreamCastApi.safeStr(ch, "iconUrl", StreamCastApi.safeStr(ch, "icon_url"))
                binding.tvChBarTitle.text = name
                binding.tvChName.text = name
                binding.tvChMeta.text = when {
                    isPrivate -> "このチャンネルは非公開です"
                    subsHidden -> "公開チャンネル"
                    else -> "登録者 ${subs}人"
                }
                binding.btnChSub.visibility = if (isPrivate) android.view.View.GONE else android.view.View.VISIBLE
                binding.btnChSub.text = if (isSub) "登録済み" else "登録"
                if (icon.isNotBlank()) {
                    val full = when {
                        icon.startsWith("http") -> icon
                        icon.startsWith("/video/") -> "${prefs.serverUrl}$icon"
                        icon.startsWith("/") -> "${prefs.serverUrl}/video$icon"
                        else -> "${prefs.serverUrl}/video/$icon"
                    }
                    binding.ivChAvatar.load(full)
                }
                if (isPrivate) {
                    videoAdapter.submit(emptyList())
                    return@launch
                }
            }

            val vids = api.getChannelVideos(channelId)
            val list = mutableListOf<JSONObject>()
            for (i in 0 until vids.length()) vids.optJSONObject(i)?.let { list.add(it) }
            videoAdapter.submit(list)
        }
    }

    inner class ChannelVideoAdapter : RecyclerView.Adapter<ChannelVideoAdapter.VH>() {
        private var items: List<JSONObject> = emptyList()
        fun submit(newItems: List<JSONObject>) { items = newItems; notifyDataSetChanged() }
        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int) =
            VH(ItemRelatedVideoBinding.inflate(LayoutInflater.from(parent.context), parent, false))
        override fun getItemCount() = items.size
        override fun onBindViewHolder(holder: VH, position: Int) {
            val o = items[position]
            val id = StreamCastApi.safeStr(o, "id")
            val title = StreamCastApi.safeStr(o, "title", "無題")
            val dur = o.optDouble("duration", 0.0)
            val views = o.optLong("views", 0L)
            val thumb = StreamCastApi.safeStr(o, "thumbnailUrl", StreamCastApi.safeStr(o, "thumbnail"))
            val b = holder.binding
            b.ivRelThumb.load(api.resolveImageUrl(id, thumb))
            b.tvRelDur.text = FormatUtils.duration(dur)
            b.tvRelTitle.text = title
            b.tvRelMeta.text = FormatUtils.views(views)
            b.root.setOnClickListener { WatchActivity.open(this@ChannelActivity, id, title) }
        }
        inner class VH(val binding: ItemRelatedVideoBinding) : RecyclerView.ViewHolder(binding.root)
    }

    companion object {
        const val EXTRA_CHANNEL_ID = "channel_id"
        const val EXTRA_CHANNEL_NAME = "channel_name"

        fun open(context: Context, channelId: String, channelName: String = "") {
            context.startActivity(Intent(context, ChannelActivity::class.java).apply {
                putExtra(EXTRA_CHANNEL_ID, channelId)
                putExtra(EXTRA_CHANNEL_NAME, channelName)
            })
        }
    }
}
