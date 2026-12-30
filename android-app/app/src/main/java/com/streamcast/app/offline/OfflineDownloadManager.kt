package com.streamcast.app.offline

import android.content.Context
import androidx.appcompat.app.AlertDialog
import com.streamcast.app.network.NetworkPolicyMonitor
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.prefs.AppPrefs
import java.util.concurrent.CopyOnWriteArraySet

/**
 * スマホ・タブレット向けオフライン保存マネージャー。
 * 動画 + 音声の保存、または「音楽のみ」の高音質/ロスレス/空間オーディオ/省データ保存を選択可能。
 */
class OfflineDownloadManager(
    private val context: Context,
    private val prefs: AppPrefs,
    @Suppress("UNUSED_PARAMETER") private val api: StreamCastApi,
    private val repo: OfflineRepository
) {
    fun showDownloadDialog(
        uiContext: Context,
        videoId: String,
        title: String,
        uploaderName: String,
        thumbUrl: String,
        durationSec: Double,
        token: String,
        onStatus: (String) -> Unit
    ) {
        if (prefs.isTvDevice()) {
            onStatus("オフライン保存はスマホ・タブレット向け機能です")
            return
        }
        val modeOptions = arrayOf("動画 + 音声をダウンロード", "音楽のみダウンロード")
        AlertDialog.Builder(uiContext)
            .setTitle("ダウンロード形式")
            .setItems(modeOptions) { _, which ->
                if (which == 0) {
                    val vOpts = listOf(
                        "オリジナル画質" to "original",
                        "1080p フルHD" to "1080p",
                        "720p 標準HD" to "720p",
                        "480p 省容量" to "480p",
                        "360p 軽量" to "360p"
                    )
                    AlertDialog.Builder(uiContext)
                        .setTitle("動画画質を選択")
                        .setItems(vOpts.map { it.first }.toTypedArray()) { _, qIdx ->
                            enqueueDownload(
                                videoId = videoId,
                                title = title,
                                uploaderName = uploaderName,
                                thumbUrl = thumbUrl,
                                durationSec = durationSec,
                                token = token,
                                mode = "video",
                                qualityOverride = vOpts[qIdx].second,
                                audioQuality = prefs.audioDownloadQuality,
                                onStatus = onStatus
                            )
                        }
                        .setNegativeButton("キャンセル", null)
                        .show()
                } else {
                    val aOpts = listOf(
                        "Dolby Atmos / E-AC-3 空間オーディオ" to "atmos",
                        "ロスレス FLAC" to "lossless",
                        "高音質 Opus 256kbps" to "opus_hi",
                        "高音質 AAC 320kbps" to "aac_hi",
                        "標準 AAC 192kbps" to "standard",
                        "データ節約 Opus 96kbps" to "saver"
                    )
                    AlertDialog.Builder(uiContext)
                        .setTitle("音楽の音質を選択")
                        .setItems(aOpts.map { it.first }.toTypedArray()) { _, aIdx ->
                            val picked = aOpts[aIdx].second
                            prefs.audioDownloadQuality = picked
                            enqueueDownload(
                                videoId = videoId,
                                title = title,
                                uploaderName = uploaderName,
                                thumbUrl = thumbUrl,
                                durationSec = durationSec,
                                token = token,
                                mode = "audio",
                                qualityOverride = picked,
                                audioQuality = picked,
                                onStatus = onStatus
                            )
                        }
                        .setNegativeButton("キャンセル", null)
                        .show()
                }
            }
            .setNegativeButton("キャンセル", null)
            .show()
    }

    fun enqueueDownload(
        videoId: String,
        title: String,
        uploaderName: String,
        thumbUrl: String,
        durationSec: Double,
        token: String,
        mode: String = "video",
        qualityOverride: String = "",
        audioQuality: String = "",
        onStatus: (String) -> Unit
    ) {
        if (prefs.isTvDevice()) {
            onStatus("オフライン保存はスマホ・タブレット限定機能です")
            return
        }
        val netMonitor = NetworkPolicyMonitor(context, prefs) {}
        val net = netMonitor.currentState()
        if (net.networkType == "offline") {
            onStatus("オフラインのためダウンロードできません")
            return
        }
        if (prefs.wifiOnlyDownload && net.networkType == "cellular") {
            onStatus("Wi-Fi接続時のみ保存する設定になっています")
            return
        }

        val dlMode = if (mode == "audio") "audio" else "video"
        val quality = qualityOverride.ifBlank { if (dlMode == "audio") prefs.audioDownloadQuality else prefs.offlineQuality }
        val aq = audioQuality.ifBlank { prefs.audioDownloadQuality }

        repo.upsert(
            OfflineVideoItem(
                videoId = videoId,
                title = title,
                uploaderName = uploaderName,
                durationSec = durationSec,
                quality = quality,
                status = "downloading",
                progress = 1,
                sizeBytes = 0L,
                mediaType = dlMode
            )
        )
        notifyListeners()

        OfflineDownloadService.enqueue(
            context = context,
            videoId = videoId,
            title = title,
            uploaderName = uploaderName,
            thumbUrl = thumbUrl,
            durationSec = durationSec,
            quality = quality,
            token = token,
            mode = dlMode,
            audioQuality = aq
        )
        onStatus(if (dlMode == "audio") "音楽のみダウンロードを開始しました: $title" else "オフライン保存を開始しました: $title")
    }

    companion object {
        private val listeners = CopyOnWriteArraySet<() -> Unit>()
        fun addListener(l: () -> Unit) { listeners.add(l) }
        fun removeListener(l: () -> Unit) { listeners.remove(l) }
        fun notifyListeners() { listeners.forEach { try { it() } catch (_: Exception) {} } }
    }
}
