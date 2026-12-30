package com.streamcast.app.audio

import android.content.Context
import android.content.Intent
import android.content.res.ColorStateList
import android.os.Bundle
import android.view.Gravity
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import androidx.core.widget.ImageViewCompat
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import coil.load
import com.streamcast.app.R
import com.streamcast.app.databinding.ActivityMusicPlayerBinding
import com.streamcast.app.network.WatchPartySessionManager
import com.streamcast.app.offline.OfflineRepository
import com.streamcast.app.prefs.AppPrefs
import com.streamcast.app.ui.WatchActivity
import com.streamcast.app.ui.WindowInsetsHelper
import java.io.File

class MusicPlayerActivity : AppCompatActivity() {

    private lateinit var binding: ActivityMusicPlayerBinding
    private lateinit var prefs: AppPrefs
    private lateinit var repo: OfflineRepository
    private val queueAdapter = QueueAdapter()
    private var seeking = false

    private val stateListener: (BackgroundAudioService.BgAudioState) -> Unit = { st ->
        runOnUiThread {
            if (!isDestroyed && !isFinishing) renderState(st)
        }
    }

    private val partyStateListener: (WatchPartySessionManager.Snapshot) -> Unit = { snap ->
        runOnUiThread {
            if (!isDestroyed && !isFinishing) renderPartyBar(snap)
        }
    }

    private fun isPartyGuestLocked(): Boolean {
        val snap = WatchPartySessionManager.snapshot()
        return snap.active && !snap.isHost
    }

    private fun renderPartyBar(snap: WatchPartySessionManager.Snapshot) {
        if (!snap.active) {
            binding.layoutMusicWpBar.visibility = View.GONE
            return
        }
        binding.layoutMusicWpBar.visibility = View.VISIBLE
        val roleTxt = if (snap.isHost) "ホスト" else "${snap.hostName.ifBlank { "ホスト" }}と同期中"
        binding.tvMusicWpStatus.text = "同時視聴 (${snap.memberCount}人) · $roleTxt"
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityMusicPlayerBinding.inflate(layoutInflater)
        setContentView(binding.root)
        WindowInsetsHelper.applySystemBarPadding(binding.musicRoot)

        prefs = AppPrefs(this)
        repo = OfflineRepository(this)

        binding.btnMusicBack.setOnClickListener { finish() }
        binding.btnMusicWpLeave.setOnClickListener {
            WatchPartySessionManager.leaveActiveParty()
            Toast.makeText(this, "Watch Party から退出しました", Toast.LENGTH_SHORT).show()
        }
        binding.btnMusicPlay.setOnClickListener { v ->
            v.performHapticFeedback(android.view.HapticFeedbackConstants.CLOCK_TICK)
            if (isPartyGuestLocked()) {
                Toast.makeText(this, "同時視聴中: 操作はホストのみ可能です", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            if (!BackgroundAudioService.currentState.active) {
                val q = buildQueueFromOffline()
                if (q.isNotEmpty()) {
                    BackgroundAudioService.setQueue(q, 0)
                    val first = q[0]
                    BackgroundAudioService.startAudio(this, first.videoId, first.title, first.artist, first.thumbUrl, 0.0, prefs.authToken)
                } else {
                    Toast.makeText(this, "再生できる音楽がありません", Toast.LENGTH_SHORT).show()
                }
            } else {
                BackgroundAudioService.toggle(this)
            }
        }
        binding.btnMusicPrev.setOnClickListener { v ->
            v.performHapticFeedback(android.view.HapticFeedbackConstants.CLOCK_TICK)
            if (isPartyGuestLocked()) {
                Toast.makeText(this, "同時視聴中: 操作はホストのみ可能です", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            BackgroundAudioService.prev(this)
        }
        binding.btnMusicNext.setOnClickListener { v ->
            v.performHapticFeedback(android.view.HapticFeedbackConstants.CLOCK_TICK)
            if (isPartyGuestLocked()) {
                Toast.makeText(this, "同時視聴中: 操作はホストのみ可能です", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            BackgroundAudioService.next(this)
        }
        binding.btnMusicStop.setOnClickListener { BackgroundAudioService.stop(this) }
        binding.btnMusicShuffle.setOnClickListener {
            val on = BackgroundAudioService.toggleShuffle()
            Toast.makeText(this, if (on) "シャッフル ON" else "シャッフル OFF", Toast.LENGTH_SHORT).show()
        }
        binding.btnMusicRepeat.setOnClickListener {
            val m = BackgroundAudioService.cycleRepeat()
            val label = when (m) {
                BackgroundAudioService.REPEAT_ALL -> "全曲リピート"
                BackgroundAudioService.REPEAT_ONE -> "1曲リピート"
                else -> "リピート OFF"
            }
            Toast.makeText(this, label, Toast.LENGTH_SHORT).show()
        }
        binding.btnMusicAutoplay.setOnClickListener {
            val on = BackgroundAudioService.toggleContinuousPlay()
            Toast.makeText(this, if (on) "連続再生 ON（おすすめを自動再生）" else "連続再生 OFF（この曲で停止）", Toast.LENGTH_SHORT).show()
        }
        binding.btnMusicDsp.setOnClickListener {
            val spec = BackgroundAudioService.currentState.formatLabel
            AudioDspEngine.showSettingsDialog(this, prefs, currentSpec = spec) {
                if (BackgroundAudioService.currentState.active && !BackgroundAudioService.currentState.offline) {
                    BackgroundAudioService.reloadQuality(this)
                }
            }
        }
        binding.btnMusicToVideo.setOnClickListener {
            val st = BackgroundAudioService.currentState
            if (st.videoId.isBlank()) return@setOnClickListener
            val posSec = st.positionSec.coerceAtLeast(0.0)
            if (posSec > 1.0) {
                prefs.saveLocalProgress(st.videoId, posSec, st.durationSec)
            }
            val partySnap = WatchPartySessionManager.snapshot()
            val isOfflineVid = !partySnap.active && repo.getVideoFileIfReady(st.videoId) != null
            BackgroundAudioService.stop(this)
            if (partySnap.active) {
                WatchActivity.openParty(this, st.videoId, st.title, partySnap.roomId, startSec = posSec)
            } else if (isOfflineVid) {
                WatchActivity.openOffline(this, st.videoId, st.title, startSec = posSec)
            } else {
                WatchActivity.open(this, st.videoId, st.title, startSec = posSec)
            }
            finish()
        }

        binding.sbMusicSeek.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(sb: SeekBar?, progress: Int, fromUser: Boolean) {
                if (fromUser && !isPartyGuestLocked()) {
                    val dur = BackgroundAudioService.currentState.durationSec
                    if (dur > 0) {
                        binding.tvMusicPos.text = fmtTime((progress / 1000.0) * dur)
                    }
                }
            }
            override fun onStartTrackingTouch(sb: SeekBar?) {
                if (isPartyGuestLocked()) {
                    Toast.makeText(this@MusicPlayerActivity, "同時視聴中: シークはホストのみ可能です", Toast.LENGTH_SHORT).show()
                    return
                }
                seeking = true
            }
            override fun onStopTrackingTouch(sb: SeekBar?) {
                seeking = false
                if (isPartyGuestLocked()) return
                val dur = BackgroundAudioService.currentState.durationSec
                if (dur > 0 && sb != null) {
                    val targetMs = ((sb.progress / 1000.0) * dur * 1000.0).toLong()
                    BackgroundAudioService.seekTo(this@MusicPlayerActivity, targetMs)
                }
            }
        })

        binding.rvMusicQueue.layoutManager = LinearLayoutManager(this)
        binding.rvMusicQueue.adapter = queueAdapter

        val startVid = intent.getStringExtra(EXTRA_START_VIDEO_ID) ?: ""
        if (startVid.isNotBlank()) {
            val q = buildQueueFromOffline()
            val idx = q.indexOfFirst { it.videoId == startVid }
            if (idx >= 0) {
                BackgroundAudioService.setQueue(q, idx)
                val tr = q[idx]
                BackgroundAudioService.startAudio(this, tr.videoId, tr.title, tr.artist, tr.thumbUrl, 0.0, prefs.authToken)
            }
        }
        refreshQueue()
        maybePromptBatteryOptimizationExemption()
    }

    private fun maybePromptBatteryOptimizationExemption() {
        if (android.os.Build.VERSION.SDK_INT < android.os.Build.VERSION_CODES.M) return
        val pm = getSystemService(Context.POWER_SERVICE) as? android.os.PowerManager ?: return
        if (pm.isIgnoringBatteryOptimizations(packageName)) return
        val sp = getSharedPreferences("sc_bg_opt_prompt", Context.MODE_PRIVATE)
        if (sp.getBoolean("dismissed_v1", false)) return
        sp.edit().putBoolean("dismissed_v1", true).apply()
        com.google.android.material.dialog.MaterialAlertDialogBuilder(this)
            .setTitle("バックグラウンド再生の安定化")
            .setMessage("画面オフやアプリを閉じた後も数十分後に再生が止まらないよう、このアプリのバッテリー最適化を「制限なし」に設定できます。")
            .setPositiveButton("設定する") { _, _ ->
                try {
                    startActivity(Intent(
                        android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                        android.net.Uri.parse("package:$packageName")
                    ))
                } catch (_: Exception) {
                    try {
                        startActivity(Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
                    } catch (_: Exception) {}
                }
            }
            .setNegativeButton("あとで", null)
            .show()
    }

    override fun onResume() {
        super.onResume()
        BackgroundAudioService.addStateListener(stateListener)
        WatchPartySessionManager.addStateListener(partyStateListener)
        refreshQueue()
    }

    override fun onPause() {
        super.onPause()
        BackgroundAudioService.removeStateListener(stateListener)
        WatchPartySessionManager.removeStateListener(partyStateListener)
    }

    private fun buildQueueFromOffline(): List<MusicQueueTrack> {
        return repo.listAll().filter { it.status == "done" && repo.getAudioFileIfReady(it.videoId) != null }.map {
            MusicQueueTrack(
                videoId = it.videoId,
                title = it.title,
                artist = it.uploaderName.ifBlank { "StreamCast" },
                thumbUrl = repo.getThumbFile(it.videoId).takeIf { f -> f.exists() }?.absolutePath.orEmpty(),
                offline = true,
                formatLabel = it.audioLabel.ifBlank { it.quality }
            )
        }
    }

    private fun refreshQueue() {
        val offlineList = buildQueueFromOffline()
        val activeList = BackgroundAudioService.queueTracks.ifEmpty { offlineList }
        if (BackgroundAudioService.queueTracks.isEmpty() && offlineList.isNotEmpty()) {
            BackgroundAudioService.setQueue(offlineList, 0)
        }
        queueAdapter.submit(activeList, BackgroundAudioService.currentState.videoId)
        binding.tvMusicQueueTitle.text = "次に再生・おすすめキュー (${activeList.size})"
    }

    private fun renderState(st: BackgroundAudioService.BgAudioState) {
        if (!st.active) {
            binding.tvMusicFormat.text = "待機中"
            binding.tvMusicTitle.text = "曲を選択してください"
            binding.tvMusicArtist.text = "ダウンロード済み音楽や動画から再生できます"
            binding.btnMusicPlay.setImageResource(R.drawable.ic_play)
            binding.btnMusicToVideo.visibility = View.GONE
            binding.tvMusicPos.text = "0:00"
            binding.tvMusicDur.text = "0:00"
            binding.sbMusicSeek.progress = 0
            return
        }
        binding.tvMusicFormat.text = st.formatLabel.ifBlank { if (st.offline) "オフライン音声" else "ストリーミング" }
        binding.tvMusicTitle.text = st.title
        binding.tvMusicArtist.text = st.artist
        binding.btnMusicPlay.setImageResource(if (st.isPlaying) R.drawable.ic_pause else R.drawable.ic_play)
        binding.btnMusicToVideo.visibility = if (st.videoId.isNotBlank()) View.VISIBLE else View.GONE

        ImageViewCompat.setImageTintList(
            binding.btnMusicShuffle,
            ColorStateList.valueOf(if (st.shuffle) 0xFF38BDF8.toInt() else 0xFF94A3B8.toInt())
        )
        binding.btnMusicRepeat.setImageResource(
            if (st.repeatMode == BackgroundAudioService.REPEAT_ONE) R.drawable.ic_repeat_one else R.drawable.ic_repeat
        )
        ImageViewCompat.setImageTintList(
            binding.btnMusicRepeat,
            ColorStateList.valueOf(if (st.repeatMode != BackgroundAudioService.REPEAT_OFF) 0xFF38BDF8.toInt() else 0xFF94A3B8.toInt())
        )

        binding.btnMusicAutoplay.text = if (st.continuousPlay) "連続再生 ON" else "連続再生 OFF"
        binding.btnMusicAutoplay.setTextColor(if (st.continuousPlay) 0xFF38BDF8.toInt() else 0xFF94A3B8.toInt())

        if (st.thumbUrl.isNotBlank()) {
            val f = File(st.thumbUrl)
            if (f.exists()) binding.ivMusicArt.load(f) else binding.ivMusicArt.load(st.thumbUrl)
        } else {
            val localThumb = repo.getThumbFile(st.videoId)
            if (localThumb.exists()) binding.ivMusicArt.load(localThumb)
            else binding.ivMusicArt.setImageResource(R.drawable.ic_headphones)
        }

        binding.tvMusicPos.text = fmtTime(st.positionSec)
        binding.tvMusicDur.text = fmtTime(st.durationSec)
        if (!seeking && st.durationSec > 0) {
            binding.sbMusicSeek.progress = ((st.positionSec / st.durationSec) * 1000.0).toInt().coerceIn(0, 1000)
        }
        val activeList = BackgroundAudioService.queueTracks
        if (activeList.isNotEmpty()) {
            queueAdapter.submit(activeList, st.videoId)
            binding.tvMusicQueueTitle.text = "次に再生・おすすめキュー (${activeList.size})"
        } else {
            queueAdapter.setActiveId(st.videoId)
        }
    }

    private fun fmtTime(sec: Double): String {
        val total = sec.toInt().coerceAtLeast(0)
        val h = total / 3600
        val m = (total % 3600) / 60
        val s = total % 60
        return if (h > 0) String.format("%d:%02d:%02d", h, m, s) else String.format("%d:%02d", m, s)
    }

    inner class QueueAdapter : RecyclerView.Adapter<QueueAdapter.VH>() {
        private var items: List<MusicQueueTrack> = emptyList()
        private var activeId: String = ""

        fun submit(list: List<MusicQueueTrack>, curId: String) {
            if (items == list && activeId == curId) return
            items = list
            activeId = curId
            notifyDataSetChanged()
        }

        fun setActiveId(curId: String) {
            if (activeId == curId) return
            activeId = curId
            notifyDataSetChanged()
        }

        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int): VH {
            val dp = parent.resources.displayMetrics.density
            fun d(v: Int) = (v * dp).toInt()
            val row = LinearLayout(parent.context).apply {
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(d(10), d(9), d(12), d(9))
                layoutParams = RecyclerView.LayoutParams(
                    RecyclerView.LayoutParams.MATCH_PARENT,
                    RecyclerView.LayoutParams.WRAP_CONTENT
                ).apply { bottomMargin = d(8) }
                setBackgroundResource(R.drawable.bg_card_rounded)
            }
            val ivThumb = ImageView(parent.context).apply {
                layoutParams = LinearLayout.LayoutParams(d(56), d(38)).apply { marginEnd = d(10) }
                scaleType = ImageView.ScaleType.CENTER_CROP
                setBackgroundColor(0xFF0F172A.toInt())
            }
            val col = LinearLayout(parent.context).apply {
                orientation = LinearLayout.VERTICAL
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            }
            val tvTitle = TextView(parent.context).apply {
                textSize = 13.5f
                setTextColor(0xFFF8FAFC.toInt())
                maxLines = 1
                ellipsize = android.text.TextUtils.TruncateAt.END
            }
            val tvSub = TextView(parent.context).apply {
                textSize = 11.5f
                setTextColor(0xFF94A3B8.toInt())
                maxLines = 1
                ellipsize = android.text.TextUtils.TruncateAt.END
            }
            val btnRemove = TextView(parent.context).apply {
                text = "×"
                textSize = 16f
                setTextColor(0xFF94A3B8.toInt())
                gravity = Gravity.CENTER
                layoutParams = LinearLayout.LayoutParams(d(32), d(32)).apply { marginStart = d(4) }
            }
            col.addView(tvTitle)
            col.addView(tvSub)
            row.addView(ivThumb)
            row.addView(col)
            row.addView(btnRemove)
            return VH(row, ivThumb, tvTitle, tvSub, btnRemove)
        }

        override fun getItemCount(): Int = items.size

        override fun onBindViewHolder(holder: VH, position: Int) {
            val tr = items[position]
            val playing = tr.videoId == activeId
            holder.tvTitle.text = tr.title
            holder.tvTitle.setTextColor(if (playing) 0xFF38BDF8.toInt() else 0xFFF8FAFC.toInt())
            val badge = if (playing) "再生中" else tr.formatLabel.ifBlank { if (tr.offline) "オフライン" else "おすすめ" }
            holder.tvSub.text = "${tr.artist} · $badge"
            holder.btnRemove.visibility = if (playing) View.GONE else View.VISIBLE
            holder.btnRemove.setOnClickListener { v ->
                v.performHapticFeedback(android.view.HapticFeedbackConstants.CLOCK_TICK)
                BackgroundAudioService.removeFromQueue(tr.videoId)
                refreshQueue()
            }
            if (tr.thumbUrl.isNotBlank()) {
                val f = File(tr.thumbUrl)
                if (f.exists()) holder.ivThumb.load(f) else holder.ivThumb.load(tr.thumbUrl)
            } else {
                holder.ivThumb.setImageResource(R.drawable.ic_headphones)
            }
            holder.itemView.setOnClickListener {
                if (isPartyGuestLocked()) {
                    Toast.makeText(this@MusicPlayerActivity, "同時視聴中: 曲の切替はホストのみ可能です", Toast.LENGTH_SHORT).show()
                    return@setOnClickListener
                }
                BackgroundAudioService.setQueue(items, position)
                BackgroundAudioService.startAudio(
                    context = this@MusicPlayerActivity,
                    videoId = tr.videoId,
                    title = tr.title,
                    artist = tr.artist,
                    thumbUrl = tr.thumbUrl,
                    positionSec = 0.0,
                    token = prefs.authToken
                )
            }
            holder.itemView.setOnLongClickListener { v ->
                if (!playing && BackgroundAudioService.moveNextInQueue(tr.videoId)) {
                    v.performHapticFeedback(android.view.HapticFeedbackConstants.LONG_PRESS)
                    Toast.makeText(this@MusicPlayerActivity, "「${tr.title}」を次に再生へ移動しました", Toast.LENGTH_SHORT).show()
                    refreshQueue()
                    true
                } else false
            }
        }

        inner class VH(view: View, val ivThumb: ImageView, val tvTitle: TextView, val tvSub: TextView, val btnRemove: TextView) : RecyclerView.ViewHolder(view)
    }

    companion object {
        private const val EXTRA_START_VIDEO_ID = "start_video_id"
        fun open(context: Context, startVideoId: String = "") {
            context.startActivity(Intent(context, MusicPlayerActivity::class.java).apply {
                if (startVideoId.isNotBlank()) putExtra(EXTRA_START_VIDEO_ID, startVideoId)
            })
        }
    }
}
