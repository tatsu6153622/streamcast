package com.streamcast.app.offline

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import androidx.core.app.NotificationCompat
import androidx.core.content.ContextCompat
import com.streamcast.app.R
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.prefs.AppPrefs
import com.streamcast.app.ui.MainActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import okhttp3.Request
import java.io.File
import java.io.FileOutputStream
import java.util.concurrent.ConcurrentLinkedQueue
import java.util.concurrent.atomic.AtomicBoolean

/**
 * アプリを閉じても・画面を消してもダウンロードが止まらない Foreground Service (dataSync)。
 * - PARTIAL_WAKE_LOCK で通信維持
 * - 通知バーへリアルタイム進捗を表示
 * - 一時回線切断時は HTTP Range レジューム付きで最大3回自動リトライ
 * - 字幕 (.vtt) / 音声 (audio.m4a) / チャプター (chapters.json) / サムネイルを一括保存
 */
class OfflineDownloadService : Service() {

    private data class DownloadJob(
        val videoId: String,
        val title: String,
        val uploaderName: String,
        val thumbUrl: String,
        val durationSec: Double,
        val quality: String,
        val token: String,
        val mode: String = "video",
        val audioQuality: String = "opus_hi"
    )

    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val queue = ConcurrentLinkedQueue<DownloadJob>()
    private val processing = AtomicBoolean(false)

    private lateinit var prefs: AppPrefs
    private lateinit var api: StreamCastApi
    private lateinit var repo: OfflineRepository
    private var wakeLock: PowerManager.WakeLock? = null

    override fun onCreate() {
        super.onCreate()
        prefs = AppPrefs(this)
        api = StreamCastApi(prefs)
        repo = OfflineRepository(this)
        ensureChannel()
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        val vid = intent?.getStringExtra(EXTRA_VIDEO_ID) ?: ""
        val title = intent?.getStringExtra(EXTRA_TITLE) ?: "動画"
        if (vid.isBlank()) {
            if (!processing.get() && queue.isEmpty()) stopSelf()
            return START_NOT_STICKY
        }

        val job = DownloadJob(
            videoId = vid,
            title = title,
            uploaderName = intent?.getStringExtra(EXTRA_UPLOADER) ?: "",
            thumbUrl = intent?.getStringExtra(EXTRA_THUMB_URL) ?: "",
            durationSec = intent?.getDoubleExtra(EXTRA_DURATION, 0.0) ?: 0.0,
            quality = intent?.getStringExtra(EXTRA_QUALITY) ?: prefs.offlineQuality,
            token = intent?.getStringExtra(EXTRA_TOKEN) ?: prefs.authToken,
            mode = intent?.getStringExtra(EXTRA_MODE) ?: "video",
            audioQuality = intent?.getStringExtra(EXTRA_AUDIO_QUALITY) ?: prefs.audioDownloadQuality
        )

        // Android 12+ 5秒ルール厳守: onStartCommand 内で即座に startForeground 実行
        startForegroundCompat(buildNotification("オフライン保存の準備中...", title, 0, true))

        if (queue.none { it.videoId == vid }) {
            queue.add(job)
        }
        if (processing.compareAndSet(false, true)) {
            acquireWakeLock()
            scope.launch { processQueue() }
        }
        return START_REDELIVER_INTENT
    }

    private fun startForegroundCompat(notification: Notification) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            startForeground(NOTIF_ID_PROGRESS, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC)
        } else {
            startForeground(NOTIF_ID_PROGRESS, notification)
        }
    }

    private fun acquireWakeLock() {
        try {
            if (wakeLock == null) {
                val pm = getSystemService(Context.POWER_SERVICE) as? PowerManager
                wakeLock = pm?.newWakeLock(PowerManager.PARTIAL_WAKE_LOCK, "StreamCast::OfflineDownload")
                wakeLock?.setReferenceCounted(false)
            }
            if (wakeLock?.isHeld != true) wakeLock?.acquire(60 * 60 * 1000L)
        } catch (_: Exception) {}
    }

    private fun releaseWakeLock() {
        try {
            if (wakeLock?.isHeld == true) wakeLock?.release()
        } catch (_: Exception) {}
    }

    private suspend fun processQueue() {
        try {
            while (true) {
                val job = queue.poll() ?: break
                executeJob(job)
            }
        } finally {
            processing.set(false)
            releaseWakeLock()
            if (queue.isEmpty()) {
                stopForeground(STOP_FOREGROUND_REMOVE)
                stopSelf()
            } else if (processing.compareAndSet(false, true)) {
                acquireWakeLock()
                scope.launch { processQueue() }
            }
        }
    }

    private suspend fun executeJob(job: DownloadJob) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager
        var lastNotifMs = 0L

        fun notifyProgress(pct: Int, detail: String) {
            val now = System.currentTimeMillis()
            if (now - lastNotifMs > 600L || pct >= 100) {
                lastNotifMs = now
                nm?.notify(NOTIF_ID_PROGRESS, buildNotification(detail, job.title, pct, pct <= 0))
            }
        }

        try {
            notifyProgress(2, "ダウンロード情報を取得中...")
            val (pkg, errReason) = api.getOfflinePackage(job.videoId, job.quality, job.token, job.mode, job.audioQuality)
            if (pkg == null) {
                val hint = if (errReason.contains("401")) "ログインが必要です" else errReason.ifBlank { "パッケージ取得失敗" }
                throw IllegalStateException(hint)
            }

            val vObj = pkg.optJSONObject("video")
            val desc = StreamCastApi.safeStr(vObj, "description")
            val realDur = vObj?.optDouble("duration", job.durationSec)?.takeIf { it > 0 } ?: job.durationSec
            val audioFileName = File(StreamCastApi.safeStr(pkg, "audioFilename", "audio.m4a")).name.ifBlank { "audio.m4a" }
            val audioCodec = StreamCastApi.safeStr(pkg, "audioCodec", "")
            val audioLabel = StreamCastApi.safeStr(pkg, "audioLabel", "")

            val headersObj = pkg.optJSONObject("headers")
            val headers = mutableMapOf<String, String>()
            headers["X-SC-Client"] = "native_app"
            val tok = job.token.ifBlank { prefs.authToken }.trim()
            if (tok.isNotBlank() && tok != "cookie-session") {
                headers["Authorization"] = "Bearer $tok"
                headers["Cookie"] = "sc_auth=$tok"
            }
            headersObj?.keys()?.forEach { k -> headers[k] = headersObj.optString(k) }

            val videoUrl = pkg.optString("videoDownloadUrl", "")
            val audioUrl = pkg.optString("audioDownloadUrl", "")
            val dir = repo.dirFor(job.videoId)

            // 1. チャプター保存
            pkg.optJSONArray("chapters")?.let { ch ->
                try { repo.getChaptersFile(job.videoId).writeText(ch.toString()) } catch (_: Exception) {}
            }

            // 2. サムネイル保存
            if (job.thumbUrl.isNotBlank()) {
                try { downloadToFileWithRetry(job.thumbUrl, emptyMap(), repo.getThumbFile(job.videoId), allowResume = false) } catch (_: Exception) {}
            }

            // 音楽のみダウンロードモード
            if (job.mode == "audio") {
                if (audioUrl.isBlank()) throw IllegalStateException("音声ダウンロードURLが空です")
                var lastPct = 5
                val totalAudio = downloadToFileWithRetry(audioUrl, headers, repo.getAudioFile(job.videoId, audioFileName), allowResume = true) { readBytes, totalBytes ->
                    val pct = if (totalBytes > 0) 5 + ((readBytes * 94) / totalBytes).toInt()
                    else (10 + (readBytes / (256 * 1024)).toInt()).coerceAtMost(95)
                    if (pct >= lastPct + 3) {
                        lastPct = pct
                        val clamped = pct.coerceAtMost(99)
                        updateRepo(job, realDur, "downloading", clamped, readBytes, emptyList(), desc, "", audioFileName, audioCodec, audioLabel)
                        notifyProgress(clamped, "音楽を保存中... $clamped%")
                    }
                }
                updateRepo(job, realDur, "done", 100, totalAudio, emptyList(), desc, "", audioFileName, audioCodec, audioLabel)
                showResultNotification(job.videoId.hashCode(), "音楽の保存が完了しました", "${job.title} ($audioLabel)")
                return
            }

            // 3. 字幕 (.vtt) 保存
            val savedSubs = mutableListOf<String>()
            val subsArr = pkg.optJSONArray("subtitles")
            if (subsArr != null) {
                for (i in 0 until subsArr.length()) {
                    val sObj = subsArr.getJSONObject(i)
                    val fn = sObj.optString("filename", "sub_$i.vtt")
                    val u = sObj.optString("url", "")
                    if (u.isNotBlank()) {
                        val out = File(dir, fn)
                        try {
                            downloadToFileWithRetry(u, headers, out, allowResume = false)
                            savedSubs.add(fn)
                        } catch (_: Exception) {}
                    }
                }
            }

            // 4. 音声専用ファイル保存 — 音楽プレイヤー・バックグラウンド再生用
            var totalSize = 0L
            if (audioUrl.isNotBlank()) {
                notifyProgress(8, "音声トラックを保存中...")
                try {
                    totalSize += downloadToFileWithRetry(audioUrl, headers, repo.getAudioFile(job.videoId, audioFileName), allowResume = true)
                } catch (_: Exception) {}
            }
            updateRepo(job, realDur, "downloading", 15, totalSize, savedSubs, desc, "", audioFileName, audioCodec, audioLabel)

            // 5. 動画本体 (.mp4) 保存（Rangeレジューム＋最大3回リトライ対応）
            if (videoUrl.isBlank()) throw IllegalStateException("動画ダウンロードURLが空です")
            var lastPct = 15
            var lastBytesEmit = 0L
            totalSize += downloadToFileWithRetry(videoUrl, headers, repo.getVideoFile(job.videoId), allowResume = true) { readBytes, totalBytes ->
                val pct = if (totalBytes > 0) 15 + ((readBytes * 84) / totalBytes).toInt()
                else (15 + (readBytes / (1024 * 1024)).toInt()).coerceAtMost(95)
                if (pct >= lastPct + 2 || readBytes - lastBytesEmit >= 1536 * 1024) {
                    lastPct = pct
                    lastBytesEmit = readBytes
                    val clamped = pct.coerceAtMost(99)
                    updateRepo(job, realDur, "downloading", clamped, totalSize + readBytes, savedSubs, desc, "", audioFileName, audioCodec, audioLabel)
                    notifyProgress(clamped, "オフライン保存中... $clamped%")
                }
            }

            updateRepo(job, realDur, "done", 100, totalSize, savedSubs, desc, "", audioFileName, audioCodec, audioLabel)
            showResultNotification(job.videoId.hashCode(), "オフライン保存完了", job.title)
        } catch (e: Exception) {
            val msg = e.message ?: "通信エラー"
            updateRepo(job, job.durationSec, "error", 0, 0L, emptyList(), "", msg)
            showResultNotification(job.videoId.hashCode(), "オフライン保存に失敗しました", "${job.title}: $msg")
        }
    }

    private fun updateRepo(
        job: DownloadJob,
        dur: Double,
        status: String,
        pct: Int,
        bytes: Long,
        subs: List<String>,
        desc: String,
        err: String,
        audioFileName: String = "audio.m4a",
        audioCodec: String = "",
        audioLabel: String = ""
    ) {
        repo.upsert(
            OfflineVideoItem(
                videoId = job.videoId,
                title = job.title,
                uploaderName = job.uploaderName,
                durationSec = dur,
                quality = if (job.mode == "audio") audioLabel.ifBlank { job.quality } else job.quality,
                status = status,
                progress = pct,
                sizeBytes = bytes,
                subtitleFiles = subs,
                description = desc,
                errorMessage = err,
                mediaType = job.mode,
                audioFileName = audioFileName,
                audioCodec = audioCodec,
                audioLabel = audioLabel
            )
        )
        OfflineDownloadManager.notifyListeners()
    }

    private suspend fun downloadToFileWithRetry(
        url: String,
        headers: Map<String, String>,
        dest: File,
        allowResume: Boolean,
        onProgress: ((Long, Long) -> Unit)? = null
    ): Long {
        val tmp = File(dest.parentFile, "${dest.name}.part")
        var lastErr: Exception? = null
        for (attempt in 1..3) {
            try {
                val existingLen = if (allowResume && tmp.exists()) tmp.length() else 0L
                val reqB = Request.Builder().url(url).get()
                headers.forEach { (k, v) -> reqB.header(k, v) }
                if (existingLen > 0L) reqB.header("Range", "bytes=$existingLen-")

                api.downloadClient.newCall(reqB.build()).execute().use { res ->
                    if (!res.isSuccessful) throw IllegalStateException("HTTP ${res.code}")
                    val body = res.body ?: throw IllegalStateException("Empty body")
                    val isPartial = (res.code == 206 && existingLen > 0L)
                    val startOffset = if (isPartial) existingLen else 0L
                    val contentLen = body.contentLength()
                    val expectedTotal = if (contentLen > 0) startOffset + contentLen else -1L

                    var readTotal = startOffset
                    FileOutputStream(tmp, isPartial).use { out ->
                        val buf = ByteArray(64 * 1024)
                        body.byteStream().use { inp ->
                            while (true) {
                                val n = inp.read(buf)
                                if (n <= 0) break
                                out.write(buf, 0, n)
                                readTotal += n
                                onProgress?.invoke(readTotal, expectedTotal)
                            }
                        }
                    }
                    if (readTotal <= 0L) {
                        tmp.delete()
                        throw IllegalStateException("0バイトのデータでした")
                    }
                    if (dest.exists()) dest.delete()
                    if (!tmp.renameTo(dest)) {
                        tmp.copyTo(dest, overwrite = true)
                        tmp.delete()
                    }
                    return readTotal
                }
            } catch (e: Exception) {
                lastErr = e
                if (attempt < 3) {
                    delay(1500L * attempt)
                }
            }
        }
        throw lastErr ?: IllegalStateException("ダウンロードに失敗しました")
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            val ch = NotificationChannel(CHANNEL_ID, "オフライン動画のダウンロード", NotificationManager.IMPORTANCE_LOW).apply {
                description = "バックグラウンドでのオフライン動画保存の進行状況"
            }
            nm.createNotificationChannel(ch)
        }
    }

    private fun buildNotification(statusText: String, title: String, pct: Int, indeterminate: Boolean): Notification {
        val openIntent = PendingIntent.getActivity(
            this, 0, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_offline)
            .setContentTitle(title)
            .setContentText(statusText)
            .setOngoing(true)
            .setOnlyAlertOnce(true)
            .setProgress(100, pct.coerceIn(0, 100), indeterminate)
            .setContentIntent(openIntent)
            .build()
    }

    private fun showResultNotification(id: Int, title: String, text: String) {
        val nm = getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
        val openIntent = PendingIntent.getActivity(
            this, id, Intent(this, MainActivity::class.java),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val n = NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_offline)
            .setContentTitle(title)
            .setContentText(text)
            .setAutoCancel(true)
            .setContentIntent(openIntent)
            .build()
        nm.notify(NOTIF_ID_RESULT_BASE + (id and 0x7fff), n)
    }

    override fun onDestroy() {
        releaseWakeLock()
        scope.cancel()
        super.onDestroy()
    }

    companion object {
        private const val CHANNEL_ID = "sc_offline_dl"
        private const val NOTIF_ID_PROGRESS = 2101
        private const val NOTIF_ID_RESULT_BASE = 2200

        private const val EXTRA_VIDEO_ID = "video_id"
        private const val EXTRA_TITLE = "title"
        private const val EXTRA_UPLOADER = "uploader"
        private const val EXTRA_THUMB_URL = "thumb_url"
        private const val EXTRA_DURATION = "duration"
        private const val EXTRA_QUALITY = "quality"
        private const val EXTRA_TOKEN = "token"
        private const val EXTRA_MODE = "mode"
        private const val EXTRA_AUDIO_QUALITY = "audio_quality"

        fun enqueue(
            context: Context,
            videoId: String,
            title: String,
            uploaderName: String,
            thumbUrl: String,
            durationSec: Double,
            quality: String,
            token: String,
            mode: String = "video",
            audioQuality: String = "opus_hi"
        ) {
            val intent = Intent(context.applicationContext, OfflineDownloadService::class.java).apply {
                putExtra(EXTRA_VIDEO_ID, videoId)
                putExtra(EXTRA_TITLE, title)
                putExtra(EXTRA_UPLOADER, uploaderName)
                putExtra(EXTRA_THUMB_URL, thumbUrl)
                putExtra(EXTRA_DURATION, durationSec)
                putExtra(EXTRA_QUALITY, quality)
                putExtra(EXTRA_TOKEN, token)
                putExtra(EXTRA_MODE, mode)
                putExtra(EXTRA_AUDIO_QUALITY, audioQuality)
            }
            ContextCompat.startForegroundService(context.applicationContext, intent)
        }
    }
}
