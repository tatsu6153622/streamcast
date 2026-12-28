package com.streamcast.app.update

import android.app.Activity
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.provider.Settings
import android.widget.ProgressBar
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.core.content.FileProvider
import com.streamcast.app.BuildConfig
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.prefs.AppPrefs
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import okhttp3.Request
import java.io.File
import java.io.FileOutputStream

object AppUpdater {
    fun checkAndPrompt(activity: Activity, scope: CoroutineScope, silentIfUpToDate: Boolean = true) {
        val prefs = AppPrefs(activity)
        val api = StreamCastApi(prefs)
        scope.launch {
            val info = api.checkAppUpdate()
            if (activity.isDestroyed || activity.isFinishing) return@launch
            if (info == null) {
                if (!silentIfUpToDate) Toast.makeText(activity, "更新情報の取得に失敗しました", Toast.LENGTH_SHORT).show()
                return@launch
            }
            val andObj = info.optJSONObject("android")
            val latestCode = andObj?.optInt("versionCode", 0) ?: 0
            val latestName = StreamCastApi.safeStr(andObj, "versionName", "")
            val dlUrl = StreamCastApi.safeStr(andObj, "downloadUrl", "")
            val notes = StreamCastApi.safeStr(info, "notes", "")

            if (latestCode > BuildConfig.VERSION_CODE && dlUrl.isNotBlank()) {
                val msg = buildString {
                    append("新しいバージョン v$latestName が公開されています。\n(現在: v${BuildConfig.VERSION_NAME})")
                    if (notes.isNotBlank()) append("\n\n$notes")
                }
                AlertDialog.Builder(activity)
                    .setTitle("アプリのアップデート")
                    .setMessage(msg)
                    .setPositiveButton("今すぐ更新") { _, _ ->
                        downloadAndInstall(activity, api, scope, dlUrl, latestName)
                    }
                    .setNegativeButton("あとで", null)
                    .show()
            } else if (!silentIfUpToDate) {
                Toast.makeText(activity, "最新バージョン (v${BuildConfig.VERSION_NAME}) を使用中です", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun downloadAndInstall(
        activity: Activity,
        api: StreamCastApi,
        scope: CoroutineScope,
        url: String,
        versionName: String
    ) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !activity.packageManager.canRequestPackageInstalls()) {
            Toast.makeText(activity, "アップデートのため「この提供元のアプリを許可」をオンにしてください", Toast.LENGTH_LONG).show()
            try {
                activity.startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:${activity.packageName}")))
            } catch (_: Exception) {}
            return
        }

        val container = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            val pad = (20 * activity.resources.displayMetrics.density).toInt()
            setPadding(pad, pad, pad, pad)
        }
        val tv = TextView(activity).apply { text = "v$versionName をダウンロード中... 0%" }
        val pb = ProgressBar(activity, null, android.R.attr.progressBarStyleHorizontal).apply {
            max = 100
            progress = 0
        }
        container.addView(tv)
        container.addView(pb)

        val dlg = AlertDialog.Builder(activity)
            .setTitle("アップデートをダウンロード中")
            .setView(container)
            .setCancelable(false)
            .create()
        dlg.show()

        scope.launch {
            val apkFile = File(activity.cacheDir, "streamcast_update_$versionName.apk")
            val ok = withContext(Dispatchers.IO) {
                try {
                    val req = Request.Builder().url(url).get().build()
                    api.downloadClient.newCall(req).execute().use { res ->
                        if (!res.isSuccessful) return@withContext false
                        val body = res.body ?: return@withContext false
                        val total = body.contentLength()
                        var read = 0L
                        FileOutputStream(apkFile).use { out ->
                            val buf = ByteArray(64 * 1024)
                            body.byteStream().use { inp ->
                                while (true) {
                                    val n = inp.read(buf)
                                    if (n <= 0) break
                                    out.write(buf, 0, n)
                                    read += n
                                    val pct = if (total > 0) ((read * 100) / total).toInt().coerceIn(0, 100) else 50
                                    activity.runOnUiThread {
                                        pb.progress = pct
                                        tv.text = "v$versionName をダウンロード中... $pct%"
                                    }
                                }
                            }
                        }
                        read > 100_000L
                    }
                } catch (_: Exception) {
                    false
                }
            }

            if (activity.isDestroyed || activity.isFinishing) return@launch
            try { dlg.dismiss() } catch (_: Exception) {}

            if (!ok || !apkFile.exists()) {
                Toast.makeText(activity, "アップデートのダウンロードに失敗しました", Toast.LENGTH_LONG).show()
                return@launch
            }
            try {
                val apkUri = FileProvider.getUriForFile(activity, "${activity.packageName}.fileprovider", apkFile)
                val installIntent = Intent(Intent.ACTION_VIEW).apply {
                    setDataAndType(apkUri, "application/vnd.android.package-archive")
                    addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK)
                }
                activity.startActivity(installIntent)
            } catch (e: Exception) {
                Toast.makeText(activity, "インストーラー起動エラー: ${e.message}", Toast.LENGTH_LONG).show()
            }
        }
    }
}
