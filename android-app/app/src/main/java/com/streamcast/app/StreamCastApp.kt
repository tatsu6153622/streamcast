package com.streamcast.app

import android.app.Application
import android.app.NotificationChannel
import android.app.NotificationManager
import android.os.Build
import coil.ImageLoader
import coil.ImageLoaderFactory
import com.streamcast.app.diag.AppDiagReporter
import com.streamcast.app.network.PresenceSessionManager
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.prefs.AppPrefs
import com.streamcast.app.ui.GlobalAppOverlayManager
import okhttp3.OkHttpClient
import java.util.concurrent.TimeUnit

class StreamCastApp : Application(), ImageLoaderFactory {
    override fun onCreate() {
        super.onCreate()
        AppDiagReporter.install(this)
        createNotificationChannels()
        com.streamcast.app.audio.NotificationSoundPlayer.init(this)
        AppDiagReporter.flushPendingAsync(this)
        PresenceSessionManager.init(this)
        GlobalAppOverlayManager.install(this)
    }

    /** Coil 全般で認証ヘッダー・Cookie・UA を自動付与し、限定公開/非公開動画のサムネイルも確実に表示 */
    override fun newImageLoader(): ImageLoader {
        val prefs = AppPrefs(this)
        val imgClient = OkHttpClient.Builder()
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(20, TimeUnit.SECONDS)
            .addInterceptor { chain ->
                val orig = chain.request()
                val b = orig.newBuilder()
                    .header("User-Agent", StreamCastApi.ANDROID_UA)
                    .header("X-SC-Client", "native_app")
                val tok = prefs.authToken
                if (tok.isNotBlank()) {
                    b.header("Authorization", "Bearer $tok")
                    b.header("Cookie", "sc_auth=$tok")
                }
                val req = b.build()
                val res = chain.proceed(req)
                // thumb_sm.webp が未生成(404)の場合は自動で thumbnail.jpg へフォールバック
                if (res.code == 404 && req.url.encodedPath.endsWith("/thumb_sm.webp", ignoreCase = true)) {
                    res.close()
                    val fallbackUrl = req.url.toString().replace("/thumb_sm.webp", "/thumbnail.jpg", ignoreCase = true)
                    val fbReq = req.newBuilder().url(fallbackUrl).build()
                    chain.proceed(fbReq)
                } else {
                    res
                }
            }
            .build()
        return ImageLoader.Builder(this)
            .okHttpClient(imgClient)
            .crossfade(true)
            .build()
    }

    private fun createNotificationChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(NotificationManager::class.java) ?: return
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL_AUDIO, "バックグラウンド音声再生", NotificationManager.IMPORTANCE_LOW).apply {
                    description = "audio.m4a のバックグラウンド再生コントロール"
                }
            )
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL_DOWNLOAD, "オフライン保存", NotificationManager.IMPORTANCE_LOW).apply {
                    description = "動画・音声のオフラインダウンロード進捗"
                }
            )
            nm.createNotificationChannel(
                NotificationChannel(CHANNEL_SOCIAL, "Watch Party 招待・フレンド通知", NotificationManager.IMPORTANCE_HIGH).apply {
                    description = "Watch Party の招待着信やフレンド申請の通知"
                    enableVibration(true)
                }
            )
        }
    }

    companion object {
        const val CHANNEL_AUDIO = "sc_bg_audio"
        const val CHANNEL_DOWNLOAD = "sc_offline_dl"
        const val CHANNEL_SOCIAL = "sc_social_alerts"
    }
}
