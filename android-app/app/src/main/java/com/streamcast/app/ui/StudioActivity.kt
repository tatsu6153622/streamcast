package com.streamcast.app.ui

import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import android.provider.OpenableColumns
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.widget.ArrayAdapter
import android.widget.EditText
import android.widget.LinearLayout
import android.widget.Spinner
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import coil.load
import com.streamcast.app.databinding.ActivityStudioBinding
import com.streamcast.app.databinding.ItemRelatedVideoBinding
import com.streamcast.app.model.FormatUtils
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.prefs.AppPrefs
import kotlinx.coroutines.launch
import org.json.JSONObject

class StudioActivity : AppCompatActivity() {

    private lateinit var binding: ActivityStudioBinding
    private lateinit var prefs: AppPrefs
    private lateinit var api: StreamCastApi

    private var showingUpload = false
    private var urlImportMode = false
    private var pickedUri: Uri? = null
    private val videoAdapter = StudioVideoAdapter()

    private val visOptions = listOf("公開" to "public", "フレンド限定" to "friends", "限定公開" to "unlisted", "非公開" to "private")
    private val catOptions = listOf("映画・アニメ" to "movie", "音楽" to "music", "ゲーム" to "game", "バラエティ" to "variety", "その他" to "other")
    private val qualityOptions = listOf("1080p (フルHD・推奨)" to "1080", "最高画質 (4K含む)" to "2160", "720p (HD)" to "720", "480p (軽量)" to "480")

    private val filePicker = registerForActivityResult(ActivityResultContracts.OpenDocument()) { uri ->
        if (uri != null) {
            pickedUri = uri
            var name = uri.lastPathSegment ?: "選択済み"
            contentResolver.query(uri, null, null, null, null)?.use { c ->
                val idx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                if (c.moveToFirst() && idx >= 0) name = c.getString(idx) ?: name
            }
            binding.tvStudioPicked.text = name
            if (binding.etUpTitle.text.toString().isBlank()) {
                binding.etUpTitle.setText(name.substringBeforeLast('.'))
            }
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = AppPrefs(this)
        api = StreamCastApi(prefs)
        binding = ActivityStudioBinding.inflate(layoutInflater)
        setContentView(binding.root)
        WindowInsetsHelper.applySystemBarPadding(binding.studioRoot)

        binding.btnStudioBack.setOnClickListener { finish() }
        binding.btnStudioToggle.setOnClickListener { toggleUploadMode(!showingUpload) }

        binding.rvStudioVideos.layoutManager = LinearLayoutManager(this)
        binding.rvStudioVideos.adapter = videoAdapter

        binding.spUpVis.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, visOptions.map { it.first })
        binding.spUpCat.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, catOptions.map { it.first })
        binding.spUpQuality.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, qualityOptions.map { it.first })

        binding.btnModeFile.setOnClickListener { setUploadSourceMode(false) }
        binding.btnModeUrl.setOnClickListener { setUploadSourceMode(true) }

        binding.btnStudioPickFile.setOnClickListener {
            filePicker.launch(arrayOf("video/*"))
        }

        binding.btnStudioUploadGo.setOnClickListener {
            if (urlImportMode) startUrlImport() else startUpload()
        }

        if (handleIncomingShareIntent(intent)) {
            // 共有インテント (YouTube / Abema 等) から自動取り込み開始済み
        } else if (intent.getBooleanExtra(EXTRA_OPEN_UPLOAD, false)) {
            toggleUploadMode(true)
        } else {
            loadMyVideos()
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        handleIncomingShareIntent(intent)
    }

    private fun handleIncomingShareIntent(inIntent: Intent?): Boolean {
        if (inIntent == null || inIntent.action != Intent.ACTION_SEND) return false
        val sharedText = inIntent.getStringExtra(Intent.EXTRA_TEXT).orEmpty().trim()
        if (sharedText.isBlank()) return false
        val urlMatch = Regex("""https?://[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+""", RegexOption.IGNORE_CASE).find(sharedText)
        var extractedUrl = urlMatch?.value?.trim().orEmpty()
        while (extractedUrl.isNotEmpty() && extractedUrl.last() in charArrayOf('.', ',', ';', ')', ']', '"', '\'')) {
            extractedUrl = extractedUrl.dropLast(1)
        }
        if (extractedUrl.isBlank()) return false

        toggleUploadMode(true)
        setUploadSourceMode(true)
        binding.etUpUrl.setText(extractedUrl)

        val sharedSubject = inIntent.getStringExtra(Intent.EXTRA_SUBJECT).orEmpty().trim()
        if (sharedSubject.isNotBlank() && !sharedSubject.startsWith("http", ignoreCase = true)) {
            binding.etUpTitle.setText(sharedSubject.take(100))
        }
        val lower = extractedUrl.lowercase()
        val isLikelyPlaylist = lower.contains("/playlist") || lower.contains("list=") || lower.contains("abema.tv/video/title/")
        binding.cbUpBatch.isChecked = isLikelyPlaylist

        if (prefs.authToken.isBlank()) {
            Toast.makeText(this, "共有URLを受け取りました。先に StreamCast へログインしてから実行してください。", Toast.LENGTH_LONG).show()
            binding.tvUploadStatus.text = "ログイン後に「URLからサーバーへ取り込み開始」を押してください。"
            return true
        }
        Toast.makeText(this, "StreamCast へダウンロードを開始します...", Toast.LENGTH_SHORT).show()
        binding.etUpUrl.post { startUrlImport() }
        return true
    }

    private fun toggleUploadMode(showUpload: Boolean) {
        showingUpload = showUpload
        binding.studioListPanel.visibility = if (showUpload) View.GONE else View.VISIBLE
        binding.studioUploadPanel.visibility = if (showUpload) View.VISIBLE else View.GONE
        binding.btnStudioToggle.text = if (showUpload) "動画一覧" else "+ 動画投稿"
        if (!showUpload) loadMyVideos()
    }

    private fun loadMyVideos() {
        lifecycleScope.launch {
            val arr = api.getMyVideos()
            val list = mutableListOf<JSONObject>()
            for (i in 0 until arr.length()) arr.optJSONObject(i)?.let { list.add(it) }
            videoAdapter.submit(list)
            binding.tvStudioEmpty.visibility = if (list.isEmpty()) View.VISIBLE else View.GONE
        }
    }

    private fun setUploadSourceMode(isUrl: Boolean) {
        urlImportMode = isUrl
        binding.studioFileBlock.visibility = if (isUrl) View.GONE else View.VISIBLE
        binding.studioUrlBlock.visibility = if (isUrl) View.VISIBLE else View.GONE
        binding.btnStudioUploadGo.text = if (isUrl) "URLからサーバーへ取り込み開始" else "アップロード開始"
        binding.btnModeFile.alpha = if (isUrl) 0.55f else 1.0f
        binding.btnModeUrl.alpha = if (isUrl) 1.0f else 0.55f
    }

    private fun startUrlImport() {
        val url = binding.etUpUrl.text.toString().trim()
        if (!url.startsWith("http://", true) && !url.startsWith("https://", true)) {
            Toast.makeText(this, "有効な動画またはプレイリストURL (https://...) を入力してください", Toast.LENGTH_SHORT).show()
            return
        }
        val title = binding.etUpTitle.text.toString().trim()
        val desc = binding.etUpDesc.text.toString().trim()
        val vis = visOptions[binding.spUpVis.selectedItemPosition].second
        val cat = catOptions[binding.spUpCat.selectedItemPosition].second
        val q = qualityOptions[binding.spUpQuality.selectedItemPosition].second
        val isBatch = binding.cbUpBatch.isChecked

        binding.btnStudioUploadGo.isEnabled = false
        binding.pbUpload.visibility = View.VISIBLE
        binding.pbUpload.isIndeterminate = true
        binding.tvUploadStatus.text = if (isBatch) "プレイリスト解析＆一括取得をキューに登録中..." else "URLから動画取得を開始中..."

        lifecycleScope.launch {
            val (ok, msg) = api.importVideoFromUrl(
                url = url,
                quality = q,
                title = title,
                desc = desc,
                visibility = vis,
                category = cat,
                rating = "G",
                batch = isBatch
            )
            binding.btnStudioUploadGo.isEnabled = true
            binding.pbUpload.isIndeterminate = false
            binding.pbUpload.visibility = View.GONE
            binding.tvUploadStatus.text = msg
            Toast.makeText(this@StudioActivity, msg, Toast.LENGTH_LONG).show()
            if (ok) {
                binding.etUpUrl.setText("")
                binding.etUpTitle.setText("")
                binding.etUpDesc.setText("")
                toggleUploadMode(false)
            }
        }
    }

    private fun startUpload() {
        val uri = pickedUri
        if (uri == null) {
            Toast.makeText(this, "動画ファイルを選択してください", Toast.LENGTH_SHORT).show()
            return
        }
        val title = binding.etUpTitle.text.toString().trim()
        val desc = binding.etUpDesc.text.toString().trim()
        val vis = visOptions[binding.spUpVis.selectedItemPosition].second
        val cat = catOptions[binding.spUpCat.selectedItemPosition].second

        binding.btnStudioUploadGo.isEnabled = false
        binding.pbUpload.visibility = View.VISIBLE
        binding.pbUpload.progress = 0
        binding.tvUploadStatus.text = "アップロード中... 0%"

        lifecycleScope.launch {
            val (ok, msg) = api.uploadVideoUri(contentResolver, uri, title, desc, vis, cat, "G") { pct ->
                runOnUiThread {
                    binding.pbUpload.progress = pct
                    binding.tvUploadStatus.text = if (pct >= 100) "サーバー処理中..." else "アップロード中... $pct%"
                }
            }
            binding.btnStudioUploadGo.isEnabled = true
            binding.tvUploadStatus.text = msg
            Toast.makeText(this@StudioActivity, msg, Toast.LENGTH_LONG).show()
            if (ok) {
                pickedUri = null
                binding.tvStudioPicked.text = "ファイル未選択"
                binding.etUpTitle.setText("")
                binding.etUpDesc.setText("")
                binding.pbUpload.visibility = View.GONE
                toggleUploadMode(false)
            }
        }
    }

    private fun showVideoActionDialog(o: JSONObject) {
        val id = StreamCastApi.safeStr(o, "id")
        val title = StreamCastApi.safeStr(o, "title", "無題")
        val items = arrayOf("この動画を再生", "タイトル・公開範囲を編集", "動画を削除")
        AlertDialog.Builder(this)
            .setTitle(title)
            .setItems(items) { _, which ->
                when (which) {
                    0 -> WatchActivity.open(this, id, title)
                    1 -> showEditDialog(o)
                    2 -> confirmDelete(id, title)
                }
            }
            .show()
    }

    private fun showEditDialog(o: JSONObject) {
        val id = StreamCastApi.safeStr(o, "id")
        val pad = (16 * resources.displayMetrics.density).toInt()
        val box = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad)
        }
        val etTitle = EditText(this).apply {
            hint = "タイトル"
            setText(StreamCastApi.safeStr(o, "title"))
        }
        val etDesc = EditText(this).apply {
            hint = "概要"
            setText(StreamCastApi.safeStr(o, "description"))
        }
        val spVis = Spinner(this).apply {
            adapter = ArrayAdapter(this@StudioActivity, android.R.layout.simple_spinner_dropdown_item, visOptions.map { it.first })
            val cur = StreamCastApi.safeStr(o, "visibility", "public")
            setSelection(visOptions.indexOfFirst { it.second == cur }.coerceAtLeast(0))
        }
        val spCat = Spinner(this).apply {
            adapter = ArrayAdapter(this@StudioActivity, android.R.layout.simple_spinner_dropdown_item, catOptions.map { it.first })
            val cur = StreamCastApi.safeStr(o, "category", "movie")
            setSelection(catOptions.indexOfFirst { it.second == cur }.coerceAtLeast(0))
        }
        box.addView(etTitle)
        box.addView(etDesc)
        box.addView(spVis)
        box.addView(spCat)

        AlertDialog.Builder(this)
            .setTitle("動画情報を編集")
            .setView(box)
            .setPositiveButton("保存") { _, _ ->
                lifecycleScope.launch {
                    val ok = api.updateVideo(
                        id,
                        etTitle.text.toString().trim(),
                        etDesc.text.toString().trim(),
                        visOptions[spVis.selectedItemPosition].second,
                        catOptions[spCat.selectedItemPosition].second
                    )
                    Toast.makeText(this@StudioActivity, if (ok) "保存しました" else "更新に失敗しました", Toast.LENGTH_SHORT).show()
                    if (ok) loadMyVideos()
                }
            }
            .setNegativeButton("キャンセル", null)
            .show()
    }

    private fun confirmDelete(id: String, title: String) {
        AlertDialog.Builder(this)
            .setTitle("動画を削除")
            .setMessage("「$title」を削除しますか？この操作は取り消せません。")
            .setPositiveButton("削除") { _, _ ->
                lifecycleScope.launch {
                    val ok = api.deleteVideo(id)
                    Toast.makeText(this@StudioActivity, if (ok) "削除しました" else "削除に失敗しました", Toast.LENGTH_SHORT).show()
                    if (ok) loadMyVideos()
                }
            }
            .setNegativeButton("キャンセル", null)
            .show()
    }

    inner class StudioVideoAdapter : RecyclerView.Adapter<StudioVideoAdapter.VH>() {
        private var items: List<JSONObject> = emptyList()
        fun submit(newItems: List<JSONObject>) { items = newItems; notifyDataSetChanged() }
        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int) =
            VH(ItemRelatedVideoBinding.inflate(LayoutInflater.from(parent.context), parent, false))
        override fun getItemCount() = items.size
        override fun onBindViewHolder(holder: VH, position: Int) {
            val o = items[position]
            val id = StreamCastApi.safeStr(o, "id")
            val title = StreamCastApi.safeStr(o, "title", "無題")
            val status = StreamCastApi.safeStr(o, "status", "ready")
            val vis = when (StreamCastApi.safeStr(o, "visibility", "public")) {
                "private" -> "非公開"
                "unlisted" -> "限定公開"
                else -> "公開"
            }
            val thumb = StreamCastApi.safeStr(o, "thumbnailUrl", StreamCastApi.safeStr(o, "thumbnail"))
            val b = holder.binding
            b.ivRelThumb.load(api.resolveImageUrl(id, thumb))
            b.tvRelDur.text = if (status == "ready" || status == "completed") FormatUtils.duration(o.optDouble("duration", 0.0)) else status
            b.tvRelTitle.text = title
            b.tvRelMeta.text = "$vis · ${FormatUtils.views(o.optLong("views", 0L))} · タップで操作"
            b.root.setOnClickListener { showVideoActionDialog(o) }
        }
        inner class VH(val binding: ItemRelatedVideoBinding) : RecyclerView.ViewHolder(binding.root)
    }

    companion object {
        const val EXTRA_OPEN_UPLOAD = "open_upload"
        fun open(context: Context, openUpload: Boolean = false) {
            context.startActivity(Intent(context, StudioActivity::class.java).apply {
                putExtra(EXTRA_OPEN_UPLOAD, openUpload)
            })
        }
    }
}
