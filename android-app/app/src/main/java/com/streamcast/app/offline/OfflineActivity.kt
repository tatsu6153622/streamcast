package com.streamcast.app.offline

import android.content.Intent
import android.os.Bundle
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import coil.load
import com.streamcast.app.audio.BackgroundAudioService
import com.streamcast.app.databinding.ActivityOfflineBinding
import com.streamcast.app.databinding.ItemOfflineVideoBinding
import com.streamcast.app.ui.WatchActivity
import com.streamcast.app.ui.WindowInsetsHelper

class OfflineActivity : AppCompatActivity() {

    private lateinit var binding: ActivityOfflineBinding
    private lateinit var repo: OfflineRepository
    private val adapter = OfflineAdapter()

    private val dlListener: () -> Unit = {
        runOnUiThread { reloadList() }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityOfflineBinding.inflate(layoutInflater)
        setContentView(binding.root)
        WindowInsetsHelper.applySystemBarPadding(binding.root)
        repo = OfflineRepository(this)

        binding.btnBack.setOnClickListener { finish() }
        binding.rvOfflineList.layoutManager = LinearLayoutManager(this)
        binding.rvOfflineList.adapter = adapter
        reloadList()
    }

    override fun onResume() {
        super.onResume()
        OfflineDownloadManager.addListener(dlListener)
        reloadList()
    }

    override fun onPause() {
        super.onPause()
        OfflineDownloadManager.removeListener(dlListener)
    }

    private fun reloadList() {
        val items = repo.listAll()
        adapter.submit(items)
        binding.tvOfflineEmpty.visibility = if (items.isEmpty()) View.VISIBLE else View.GONE
        binding.tvStorageUsed.text = formatBytes(repo.totalUsedBytes())
    }

    private fun formatBytes(bytes: Long): String {
        val mb = bytes / (1024.0 * 1024.0)
        return if (mb >= 1024) String.format("%.2f GB", mb / 1024.0) else String.format("%.1f MB", mb)
    }

    inner class OfflineAdapter : RecyclerView.Adapter<OfflineAdapter.VH>() {
        private var items: List<OfflineVideoItem> = emptyList()

        fun submit(newItems: List<OfflineVideoItem>) {
            items = newItems
            notifyDataSetChanged()
        }

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): VH {
            val b = ItemOfflineVideoBinding.inflate(LayoutInflater.from(parent.context), parent, false)
            return VH(b)
        }

        override fun getItemCount(): Int = items.size

        override fun onBindViewHolder(holder: VH, position: Int) {
            val item = items[position]
            val b = holder.binding
            b.tvTitle.text = item.title
            val thumb = repo.getThumbFile(item.videoId)
            if (thumb.exists()) b.ivThumb.load(thumb) else b.ivThumb.setImageDrawable(null)

            val stLabel = when (item.status) {
                "downloading" -> "保存中 ${item.progress}%"
                "error" -> if (item.errorMessage.isNotBlank()) "エラー: ${item.errorMessage}" else "エラー"
                else -> "${item.quality} · ${formatBytes(item.sizeBytes)}"
            }
            b.tvMeta.text = "${item.uploaderName} · $stLabel"
            b.pbProgress.visibility = if (item.status == "downloading") View.VISIBLE else View.GONE
            b.pbProgress.progress = item.progress

            val ready = item.status == "done"
            b.btnPlayVideo.isEnabled = ready
            b.btnPlayAudio.isEnabled = ready

            b.btnPlayVideo.setOnClickListener {
                WatchActivity.openOffline(this@OfflineActivity, item.videoId, item.title)
            }
            b.btnPlayAudio.setOnClickListener {
                if (repo.getAudioFileIfReady(item.videoId) == null) {
                    Toast.makeText(this@OfflineActivity, "音声ファイルが見つかりません", Toast.LENGTH_SHORT).show()
                    return@setOnClickListener
                }
                BackgroundAudioService.startAudio(
                    context = this@OfflineActivity,
                    videoId = item.videoId,
                    title = item.title,
                    artist = item.uploaderName.ifBlank { "StreamCast" },
                    thumbUrl = "",
                    positionSec = 0.0
                )
                Toast.makeText(this@OfflineActivity, "オフライン音声をバックグラウンド再生します", Toast.LENGTH_SHORT).show()
            }
            b.btnDelete.setOnClickListener {
                repo.delete(item.videoId)
                reloadList()
            }
        }

        inner class VH(val binding: ItemOfflineVideoBinding) : RecyclerView.ViewHolder(binding.root)
    }
}
