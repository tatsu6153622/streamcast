package com.streamcast.app.offline

import android.content.Context
import com.streamcast.app.network.NetworkPolicyMonitor
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.prefs.AppPrefs
import java.util.concurrent.CopyOnWriteArraySet

/**
 * スマホ・タブレット限定: 動画(MP4) + 音声(audio.m4a) + 字幕(.vtt) + チャプター + サムネイルの保存を
 * Foreground Service (OfflineDownloadService) へ委譲し、アプリを閉じてもバックグラウンドで完走させるマネージャー。
 */
class OfflineDownloadManager(
    private val context: Context,
    private val prefs: AppPrefs,
    @Suppress("UNUSED_PARAMETER") private val api: StreamCastApi,
    private val repo: OfflineRepository
) {
    fun enqueueDownload(
        videoId: String,
        title: String,
        uploaderName: String,
        thumbUrl: String,
        durationSec: Double,
        token: String,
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
            onStatus("Wi-Fi接続時のみ保存する設定になっています（アプリ設定から変更可能）")
            return
        }

        val quality = prefs.offlineQuality
        repo.upsert(
            OfflineVideoItem(
                videoId = videoId,
                title = title,
                uploaderName = uploaderName,
                durationSec = durationSec,
                quality = quality,
                status = "downloading",
                progress = 1,
                sizeBytes = 0L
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
            token = token
        )
        onStatus("バックグラウンドでオフライン保存を開始しました: $title")
    }

    companion object {
        private val listeners = CopyOnWriteArraySet<() -> Unit>()
        fun addListener(l: () -> Unit) { listeners.add(l) }
        fun removeListener(l: () -> Unit) { listeners.remove(l) }
        fun notifyListeners() { listeners.forEach { try { it() } catch (_: Exception) {} } }
    }
}
