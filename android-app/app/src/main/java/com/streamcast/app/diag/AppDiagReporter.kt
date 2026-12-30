package com.streamcast.app.diag

import android.app.Application
import android.content.Context
import android.os.Build
import com.streamcast.app.BuildConfig
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.prefs.AppPrefs
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody.Companion.toRequestBody
import org.json.JSONObject
import java.io.File
import java.io.PrintWriter
import java.io.StringWriter
import java.util.concurrent.TimeUnit
import kotlin.concurrent.thread

/**
 * Android アプリ (スマホ / タブレット / Android TV) のクラッシュ・診断レポート自動収集 & 手動送信モジュール。
 * ・未捕捉例外 (UncaughtException) をローカルへ安全保存し、次回起動時に /video/api/plugins/android/report へ自動送信
 * ・設定画面からのワンタップ診断レポート送信、および再生エラー等の非致命レポート送信にも対応
 */
object AppDiagReporter {

    private const val PENDING_CRASH_FILE = "pending_crash_report.json"
    private const val LAST_CRASH_FILE = "last_crash_summary.txt"
    private val jsonMedia = "application/json; charset=utf-8".toMediaType()
    @Volatile
    private var installed = false
    @Volatile
    var appContext: Context? = null
        private set

    private val diagClient: OkHttpClient by lazy {
        OkHttpClient.Builder()
            .connectTimeout(10, TimeUnit.SECONDS)
            .readTimeout(15, TimeUnit.SECONDS)
            .writeTimeout(15, TimeUnit.SECONDS)
            .build()
    }

    fun install(app: Application) {
        appContext = app.applicationContext
        if (installed) return
        installed = true
        val prevHandler = Thread.getDefaultUncaughtExceptionHandler()
        Thread.setDefaultUncaughtExceptionHandler { threadRef, throwable ->
            try {
                persistCrashLocally(app.applicationContext, threadRef, throwable)
            } catch (_: Throwable) {}
            prevHandler?.uncaughtException(threadRef, throwable)
        }
    }

    fun flushPendingAsync(context: Context) {
        val appCtx = context.applicationContext
        thread(name = "sc-diag-flush", isDaemon = true) {
            try {
                val pending = File(appCtx.filesDir, PENDING_CRASH_FILE)
                if (!pending.exists()) return@thread
                val raw = pending.readText(Charsets.UTF_8).trim()
                if (raw.isBlank()) {
                    pending.delete()
                    return@thread
                }
                val payload = JSONObject(raw)
                postUnifiedErrorBlocking(
                    appCtx,
                    category = "crash",
                    level = "fatal",
                    message = payload.optString("message", "Android Crash").take(1000),
                    stack = payload.optString("message", "").take(3500)
                )
                val (ok, _) = postPayloadBlocking(appCtx, payload)
                if (ok) {
                    pending.delete()
                }
            } catch (_: Throwable) {}
        }
    }

    fun reportAsync(context: Context, level: String, message: String) {
        val appCtx = context.applicationContext
        thread(name = "sc-diag-report", isDaemon = true) {
            try {
                postUnifiedErrorBlocking(appCtx, category = "app_error", level = level, message = message)
                val payload = buildPayload(appCtx, level, message)
                postPayloadBlocking(appCtx, payload)
            } catch (_: Throwable) {}
        }
    }

    fun reportDetailedError(
        context: Context,
        category: String,
        level: String = "error",
        message: String,
        url: String = "",
        httpMethod: String = "",
        httpStatus: Int = 0,
        stack: String = "",
        extraContext: JSONObject? = null
    ) {
        if (Build.FINGERPRINT.equals("robolectric", ignoreCase = true)) return
        if (url.contains("/api/client-errors/report")) return
        val appCtx = context.applicationContext
        thread(name = "sc-err-report", isDaemon = true) {
            try {
                postUnifiedErrorBlocking(
                    context = appCtx,
                    category = category,
                    level = level,
                    message = message,
                    url = url,
                    httpMethod = httpMethod,
                    httpStatus = httpStatus,
                    stack = stack,
                    extraContext = extraContext
                )
            } catch (_: Throwable) {}
        }
    }

    suspend fun sendDiagnosticSnapshot(context: Context): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        val appCtx = context.applicationContext
        val cfg = appCtx.resources.configuration
        val dm = appCtx.resources.displayMetrics
        val lastCrash = readLastCrashSummary(appCtx)
        val summary = buildString {
            append("手動診断レポート")
            append(" | screen=${dm.widthPixels}x${dm.heightPixels}px (${cfg.screenWidthDp}x${cfg.screenHeightDp}dp, sw${cfg.smallestScreenWidthDp}dp, d=${String.format("%.2f", dm.density)})")
            append(" | orient=${if (cfg.orientation == android.content.res.Configuration.ORIENTATION_LANDSCAPE) "land" else "port"}")
            if (lastCrash.isNotBlank()) {
                append("\n[直近クラッシュ記録]\n")
                append(lastCrash.take(1200))
            }
        }
        val payload = buildPayload(appCtx, if (lastCrash.isNotBlank()) "warn" else "info", summary)
        postPayloadBlocking(appCtx, payload)
    }

    fun readLastCrashSummary(context: Context): String {
        return try {
            val f = File(context.applicationContext.filesDir, LAST_CRASH_FILE)
            if (f.exists()) f.readText(Charsets.UTF_8).trim() else ""
        } catch (_: Throwable) {
            ""
        }
    }

    fun clearLastCrashSummary(context: Context) {
        try {
            File(context.applicationContext.filesDir, LAST_CRASH_FILE).delete()
        } catch (_: Throwable) {}
    }

    fun buildPayload(context: Context, level: String, message: String): JSONObject {
        val prefs = AppPrefs(context)
        val platform = when {
            prefs.isTvDevice() -> "android-tv"
            prefs.isTablet() -> "android-tablet"
            else -> "android-phone"
        }
        val cfg = context.resources.configuration
        val deviceInfo = "${Build.MANUFACTURER} ${Build.MODEL} (Android ${Build.VERSION.RELEASE}/SDK${Build.VERSION.SDK_INT}, sw${cfg.smallestScreenWidthDp}dp)"
        return JSONObject().apply {
            put("platform", platform)
            put("appVersion", "${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})")
            put("device", deviceInfo.take(80))
            put("level", level.take(16))
            put("message", message.take(2400))
        }
    }

    private fun persistCrashLocally(context: Context, threadRef: Thread, throwable: Throwable) {
        val sw = StringWriter()
        throwable.printStackTrace(PrintWriter(sw))
        val traceLines = sw.toString().lines().take(24).joinToString("\n")
        val cfg = context.resources.configuration
        val dm = context.resources.displayMetrics
        val msg = "CRASH [${threadRef.name}] ${dm.widthPixels}x${dm.heightPixels}px sw${cfg.smallestScreenWidthDp}dp: $traceLines"
        val payload = buildPayload(context, "crash", msg)
        File(context.filesDir, PENDING_CRASH_FILE).writeText(payload.toString(), Charsets.UTF_8)
        File(context.filesDir, LAST_CRASH_FILE).writeText(msg.take(1800), Charsets.UTF_8)
    }

    private fun postUnifiedErrorBlocking(
        context: Context,
        category: String,
        level: String,
        message: String,
        url: String = "",
        httpMethod: String = "",
        httpStatus: Int = 0,
        stack: String = "",
        extraContext: JSONObject? = null
    ): Boolean {
        return try {
            val prefs = AppPrefs(context)
            val base = prefs.serverUrl.trim().trimEnd('/')
            val platform = when {
                prefs.isTvDevice() -> "android-tv"
                prefs.isTablet() -> "android-tablet"
                else -> "android-phone"
            }
            val cfg = context.resources.configuration
            val dm = context.resources.displayMetrics
            val devInfo = "${Build.MANUFACTURER} ${Build.MODEL} (Android ${Build.VERSION.RELEASE}/SDK${Build.VERSION.SDK_INT}, ${dm.widthPixels}x${dm.heightPixels}px, sw${cfg.smallestScreenWidthDp}dp)"
            val ctxObj = extraContext ?: JSONObject()
            val payload = JSONObject().apply {
                put("platform", platform)
                put("category", category)
                put("level", level)
                put("message", message.take(1200))
                put("url", url.take(900))
                put("pageUrl", "android:$platform")
                put("httpMethod", httpMethod.take(12))
                put("httpStatus", httpStatus)
                put("stack", stack.take(3500))
                put("appVersion", "${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})")
                put("deviceInfo", devInfo.take(170))
                put("context", ctxObj)
            }
            val reqBuilder = Request.Builder()
                .url("$base/video/api/client-errors/report")
                .post(payload.toString().toRequestBody(jsonMedia))
                .header("User-Agent", StreamCastApi.ANDROID_UA)
                .header("X-SC-Client", "native_app")
                .header("X-SC-Device-Id", prefs.getOrCreateDeviceId(if (prefs.isTvDevice()) "tv" else "mob"))
            val tok = prefs.authToken.trim()
            if (tok.isNotBlank()) {
                reqBuilder.header("Authorization", "Bearer $tok")
                reqBuilder.header("Cookie", "sc_auth=$tok")
            }
            diagClient.newCall(reqBuilder.build()).execute().use { it.isSuccessful }
        } catch (_: Throwable) {
            false
        }
    }

    private fun postPayloadBlocking(context: Context, payload: JSONObject): Pair<Boolean, String> {
        return try {
            val prefs = AppPrefs(context)
            val base = prefs.serverUrl.trim().trimEnd('/')
            val url = "$base/video/api/plugins/android/report"
            val reqBuilder = Request.Builder()
                .url(url)
                .post(payload.toString().toRequestBody(jsonMedia))
                .header("User-Agent", StreamCastApi.ANDROID_UA)
                .header("X-SC-Client", "native_app")
                .header("X-SC-Device-Id", prefs.getOrCreateDeviceId(if (prefs.isTvDevice()) "tv" else "mob"))
            val tok = prefs.authToken.trim()
            if (tok.isNotBlank()) {
                reqBuilder.header("Authorization", "Bearer $tok")
                reqBuilder.header("Cookie", "sc_auth=$tok")
            }
            diagClient.newCall(reqBuilder.build()).execute().use { res ->
                when (res.code) {
                    200, 201 -> true to "診断レポートをサーバーへ送信しました"
                    204 -> true to "サーバー側の「Android診断・クラッシュ収集」プラグインが現在オフです（管理画面でONにしてください）"
                    else -> false to "送信に失敗しました (HTTP ${res.code})"
                }
            }
        } catch (e: Exception) {
            false to "通信エラー: ${e.message ?: "送信失敗"}"
        }
    }
}
