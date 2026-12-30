package com.streamcast.app.network

import android.content.ContentResolver
import android.net.Uri
import android.provider.OpenableColumns
import com.streamcast.app.prefs.AppPrefs
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.MediaType
import okhttp3.MediaType.Companion.toMediaType
import okhttp3.MultipartBody
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.RequestBody
import okhttp3.RequestBody.Companion.toRequestBody
import okio.BufferedSink
import org.json.JSONArray
import org.json.JSONObject
import java.net.URLEncoder
import java.util.concurrent.TimeUnit

data class LoginResult(
    val ok: Boolean,
    val message: String,
    val requireTotp: Boolean = false
)

class StreamCastApi(private val prefs: AppPrefs) {
    private fun createClient(readTimeoutSec: Long): OkHttpClient = OkHttpClient.Builder()
        .connectTimeout(15, TimeUnit.SECONDS)
        .readTimeout(readTimeoutSec, TimeUnit.SECONDS)
        .writeTimeout(600, TimeUnit.SECONDS)
        .retryOnConnectionFailure(true)
        .pingInterval(25, TimeUnit.SECONDS)
        .addInterceptor { chain ->
            val orig = chain.request()
            val req = orig.newBuilder()
                .header("User-Agent", ANDROID_UA)
                .header("X-SC-Client", "native_app")
                .build()
            val urlStr = req.url.toString()
            val t0 = System.currentTimeMillis()
            try {
                val res = chain.proceed(req)
                val code = res.code
                val ignore = urlStr.contains("/api/client-errors/report") ||
                    urlStr.contains("/thumb_sm.webp") ||
                    (code == 401 && urlStr.contains("/api/auth/me")) ||
                    (code == 404 && urlStr.contains("/api/live/"))
                if (code >= 400 && !ignore) {
                    val appCtx = com.streamcast.app.diag.AppDiagReporter.appContext
                    if (appCtx != null) {
                        val snippet = try { res.peekBody(360).string() } catch (_: Exception) { "" }
                        com.streamcast.app.diag.AppDiagReporter.reportDetailedError(
                            context = appCtx,
                            category = "http",
                            level = if (code >= 500) "error" else "warn",
                            message = "Android HTTP $code ${req.method} ${req.url.encodedPath}",
                            url = urlStr,
                            httpMethod = req.method,
                            httpStatus = code,
                            extraContext = JSONObject()
                                .put("latencyMs", System.currentTimeMillis() - t0)
                                .put("responseSnippet", snippet.take(360))
                        )
                    }
                }
                res
            } catch (e: Exception) {
                val msgStr = e.message.orEmpty()
                val isCancel = e is java.io.InterruptedIOException ||
                    msgStr.equals("Canceled", ignoreCase = true) ||
                    msgStr.contains("Socket closed", ignoreCase = true)
                val isOfflineDns = e is java.net.UnknownHostException ||
                    e is java.net.NoRouteToHostException
                if (!urlStr.contains("/api/client-errors/report") && !isCancel && !isOfflineDns) {
                    val appCtx = com.streamcast.app.diag.AppDiagReporter.appContext
                    if (appCtx != null) {
                        com.streamcast.app.diag.AppDiagReporter.reportDetailedError(
                            context = appCtx,
                            category = "network",
                            level = "error",
                            message = "Android NetworkError ${req.method} ${req.url.encodedPath}: ${e.message ?: ""}",
                            url = urlStr,
                            httpMethod = req.method,
                            stack = e.stackTraceToString(),
                            extraContext = JSONObject().put("latencyMs", System.currentTimeMillis() - t0)
                        )
                    }
                }
                throw e
            }
        }
        .build()

    val httpClient: OkHttpClient = createClient(45)
    val streamHttpClient: OkHttpClient = createClient(90)
    val downloadClient: OkHttpClient = createClient(600)

    private val jsonMedia = "application/json; charset=utf-8".toMediaType()

    private fun cleanToken(raw: String): String {
        val t = raw.trim()
        return if (t.isBlank() || t == "cookie-session" || t == "cookie" || t == "null" || t == "undefined") "" else t
    }

    private fun baseReq(path: String, tokenOverride: String = ""): Request.Builder {
        val tok = cleanToken(tokenOverride.ifBlank { prefs.authToken })
        val b = Request.Builder()
            .url("${prefs.serverUrl}/video$path")
            .header("User-Agent", ANDROID_UA)
            .header("X-SC-Client", "native_app")
            .header("X-SC-Device-Id", prefs.getOrCreateDeviceId(if (prefs.isTvDevice()) "tv" else "mob"))
            .header("X-SC-Session-Id", APP_SESSION_ID)
        if (tok.isNotBlank()) {
            b.header("Authorization", "Bearer $tok")
            b.header("Cookie", "sc_auth=$tok")
        }
        if (prefs.activeProfileId > 0) {
            b.header("X-Profile-Id", prefs.activeProfileId.toString())
        }
        return b
    }

    private fun execJsonObj(req: Request): JSONObject? = try {
        httpClient.newCall(req).execute().use { res ->
            if (!res.isSuccessful) return null
            val raw = res.body?.string()?.trim() ?: "{}"
            if (raw.startsWith("{")) JSONObject(raw) else null
        }
    } catch (_: Exception) { null }

    private fun execJsonArr(req: Request): JSONArray = try {
        httpClient.newCall(req).execute().use { res ->
            if (!res.isSuccessful) return JSONArray()
            val raw = res.body?.string()?.trim() ?: "[]"
            if (raw.startsWith("[")) JSONArray(raw) else JSONArray()
        }
    } catch (_: Exception) { JSONArray() }

    suspend fun testConnection(urlOverride: String = ""): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        try {
            val base = (urlOverride.ifBlank { prefs.serverUrl }).trim().trimEnd('/')
            val req = Request.Builder().url("$base/video/api/app/bootstrap").get().build()
            httpClient.newCall(req).execute().use { res ->
                if (res.isSuccessful) true to "接続成功 (HTTP ${res.code})"
                else false to "サーバー応答エラー (HTTP ${res.code})"
            }
        } catch (e: Exception) {
            false to "接続失敗: ${e.message ?: "ネットワークエラー"}"
        }
    }

    suspend fun checkAppUpdate(): JSONObject? = withContext(Dispatchers.IO) {
        execJsonObj(baseReq("/api/app/updates/latest").get().build())
    }

    suspend fun getBootstrap(): JSONObject? = withContext(Dispatchers.IO) {
        val req = baseReq("/api/app/bootstrap").get().build()
        for (attempt in 0..1) {
            try {
                httpClient.newCall(req).execute().use { res ->
                    if (!res.isSuccessful) return@withContext null
                    val raw = res.body?.string()?.trim() ?: "{}"
                    return@withContext if (raw.startsWith("{")) JSONObject(raw) else null
                }
            } catch (e: Exception) {
                val transient = e is java.net.UnknownHostException || e is java.net.ConnectException
                if (attempt == 0 && transient) {
                    kotlinx.coroutines.delay(600L)
                    continue
                }
                return@withContext null
            }
        }
        null
    }

    suspend fun getTvHome(): JSONObject? = withContext(Dispatchers.IO) {
        execJsonObj(baseReq("/api/app/tv/home").get().build())
    }

    suspend fun getShorts(limit: Int = 25, excludeIds: List<String> = emptyList()): JSONObject? = withContext(Dispatchers.IO) {
        try {
            val ex = if (excludeIds.isEmpty()) "" else "&exclude=${URLEncoder.encode(excludeIds.joinToString(","), "UTF-8")}"
            val req = baseReq("/api/shorts?limit=$limit$ex").get().build()
            httpClient.newCall(req).execute().use { res ->
                if (!res.isSuccessful) return@withContext null
                val raw = res.body?.string()?.trim() ?: "{}"
                if (raw.startsWith("[")) JSONObject().put("items", JSONArray(raw)) else JSONObject(raw)
            }
        } catch (_: Exception) { null }
    }

    suspend fun searchVideos(query: String): JSONObject? = withContext(Dispatchers.IO) {
        val encoded = URLEncoder.encode(query, "UTF-8")
        execJsonObj(baseReq("/api/search?type=video&q=$encoded").get().build())
    }

    suspend fun searchTranscript(query: String): JSONArray = withContext(Dispatchers.IO) {
        try {
            val encoded = URLEncoder.encode(query, "UTF-8")
            httpClient.newCall(baseReq("/api/search/transcript?q=$encoded").get().build()).execute().use { res ->
                if (!res.isSuccessful) return@withContext JSONArray()
                val raw = res.body?.string()?.trim() ?: "[]"
                if (raw.startsWith("[")) JSONArray(raw) else JSONObject(raw).optJSONArray("results") ?: JSONObject(raw).optJSONArray("items") ?: JSONArray()
            }
        } catch (_: Exception) { JSONArray() }
    }

    suspend fun getPlaybackBundle(
        videoId: String,
        tokenOverride: String = "",
        password: String = "",
        audioProfile: String = "",
        supportsAtmos: Boolean = false
    ): JSONObject? = withContext(Dispatchers.IO) {
        val bodyObj = JSONObject().put("deviceId", prefs.getOrCreateDeviceId(if (prefs.isTvDevice()) "tv" else "mob"))
        if (password.isNotBlank()) bodyObj.put("pwd", password)
        if (audioProfile.isNotBlank()) bodyObj.put("audioProfile", audioProfile)
        if (supportsAtmos) bodyObj.put("supportsAtmos", true)
        val b = baseReq("/api/app/videos/$videoId/playback-bundle", tokenOverride).post(bodyObj.toString().toRequestBody(jsonMedia))
        if (password.isNotBlank()) b.header("X-Password", password)
        execJsonObj(b.build())
    }

    suspend fun getAudioProfiles(videoId: String): JSONObject? = withContext(Dispatchers.IO) {
        execJsonObj(baseReq("/api/videos/$videoId/audio-profiles").get().build())
    }

    suspend fun getWatchHistory(groupBySeries: Boolean = false): JSONArray = withContext(Dispatchers.IO) {
        val q = if (groupBySeries) "?group=series" else ""
        execJsonArr(baseReq("/api/user/watch-history$q").get().build())
    }

    suspend fun rateVideo(videoId: String, type: String = "like"): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject().put("type", type).toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/videos/$videoId/rate").post(body).build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                if (res.isSuccessful) {
                    val act = safeStr(obj, "action")
                    val msg = when {
                        act == "removed" -> if (type == "like") "高評価を取り消しました" else "低評価を取り消しました"
                        type == "like" -> "高評価しました"
                        else -> "低評価しました"
                    }
                    true to msg
                } else false to safeStr(obj, "error", "ログインが必要です")
            }
        } catch (e: Exception) { false to (e.message ?: "通信エラー") }
    }

    suspend fun getChannelPlaylists(channelId: String): JSONArray = withContext(Dispatchers.IO) {
        execJsonArr(baseReq("/api/channels/$channelId/playlists").get().build())
    }

    suspend fun createWatchParty(videoId: String): JSONObject? = withContext(Dispatchers.IO) {
        val body = JSONObject().put("videoId", videoId).toString().toRequestBody(jsonMedia)
        execJsonObj(baseReq("/api/watch-party").post(body).build())
    }

    suspend fun getRecommendations(videoId: String): JSONArray = withContext(Dispatchers.IO) {
        try {
            httpClient.newCall(baseReq("/api/videos/$videoId/recommendations?limit=12").get().build()).execute().use { res ->
                if (!res.isSuccessful) return@withContext JSONArray()
                val raw = res.body?.string()?.trim() ?: "{}"
                if (raw.startsWith("[")) JSONArray(raw)
                else JSONObject(raw).optJSONArray("items") ?: JSONObject(raw).optJSONArray("videos") ?: JSONArray()
            }
        } catch (_: Exception) { JSONArray() }
    }

    suspend fun getComments(videoId: String): JSONArray = withContext(Dispatchers.IO) {
        execJsonArr(baseReq("/api/videos/$videoId/comments?sort=top").get().build())
    }

    suspend fun postComment(
        videoId: String,
        content: String,
        parentId: Long = 0L,
        replyToId: Long = 0L
    ): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        try {
            val payload = JSONObject().put("content", content).apply {
                if (parentId > 0L) put("parent_id", parentId)
                if (replyToId > 0L) put("reply_to_id", replyToId)
            }
            val body = payload.toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/videos/$videoId/comments").post(body).build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                if (res.isSuccessful) true to safeStr(obj, "message", if (parentId > 0L) "返信しました" else "投稿しました")
                else false to safeStr(obj, "error", "投稿に失敗しました（ログインが必要です）")
            }
        } catch (e: Exception) { false to (e.message ?: "通信エラー") }
    }

    suspend fun editComment(commentId: Long, content: String): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject().put("content", content).toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/comments/$commentId").put(body).build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                if (res.isSuccessful) true to safeStr(obj, "message", "コメントを編集しました")
                else false to safeStr(obj, "error", "編集に失敗しました")
            }
        } catch (e: Exception) { false to (e.message ?: "通信エラー") }
    }

    suspend fun deleteComment(commentId: Long): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        try {
            httpClient.newCall(baseReq("/api/comments/$commentId").delete().build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                if (res.isSuccessful) true to safeStr(obj, "message", "コメントを削除しました")
                else false to safeStr(obj, "error", "削除に失敗しました")
            }
        } catch (e: Exception) { false to (e.message ?: "通信エラー") }
    }

    suspend fun toggleWatchlist(videoId: String): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        try {
            httpClient.newCall(baseReq("/api/watchlist/$videoId").post("{}".toRequestBody(jsonMedia)).build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                if (res.isSuccessful) {
                    val added = if (obj.has("inWatchlist")) obj.optBoolean("inWatchlist", true) else obj.optBoolean("added", true)
                    true to if (added) "マイリストに追加しました" else "マイリストから削除しました"
                } else false to safeStr(obj, "error", "ログインが必要です")
            }
        } catch (e: Exception) { false to (e.message ?: "通信エラー") }
    }

    suspend fun login(username: String, password: String, totp: String = ""): LoginResult = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject().apply {
                put("username", username)
                put("password", password)
                if (totp.isNotBlank()) put("totp", totp)
            }.toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/login").post(body).build()).execute().use { res ->
                val raw = res.body?.string() ?: "{}"
                val obj = try { JSONObject(raw) } catch (_: Exception) { JSONObject() }
                if (obj.optBoolean("mustChangePassword", false)) {
                    return@withContext LoginResult(false, "パスワードの再設定が必要です。ブラウザからログインして新しいパスワードを設定してください。")
                }
                if (obj.optBoolean("requireTotp", false)) {
                    return@withContext LoginResult(false, safeStr(obj, "message", safeStr(obj, "error", "二段階認証コード (6桁) を入力してください")), true)
                }
                if (!res.isSuccessful) {
                    return@withContext LoginResult(false, safeStr(obj, "error", "ログインに失敗しました (HTTP ${res.code})"))
                }
                var jwt = cleanToken(safeStr(obj, "accessToken"))
                if (jwt.isBlank()) {
                    for (sc in res.headers("Set-Cookie")) {
                        val m = Regex("(?:^|;\\s*)sc_auth=([^;]+)").find(sc)
                        if (m != null) {
                            jwt = cleanToken(java.net.URLDecoder.decode(m.groupValues[1], "UTF-8"))
                            if (jwt.isNotBlank()) break
                        }
                    }
                }
                if (jwt.isBlank()) jwt = cleanToken(safeStr(obj, "token"))
                if (jwt.isNotBlank()) {
                    prefs.authToken = jwt
                    LoginResult(true, "ログインしました")
                } else {
                    LoginResult(false, "認証トークンの取得に失敗しました")
                }
            }
        } catch (e: Exception) { LoginResult(false, e.message ?: "通信エラー") }
    }

    // ─── Google OAuth Bridge & Hardware Biometric Auth ───
    suspend fun getAuthProviders(): JSONObject? = withContext(Dispatchers.IO) {
        execJsonObj(baseReq("/api/auth/providers").get().build())
    }

    suspend fun registerBiometricKey(credentialId: String, publicKeySpkiB64: String, deviceName: String): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject().apply {
                put("credentialId", credentialId)
                put("publicKeySpkiB64", publicKeySpkiB64)
                put("deviceName", deviceName)
                put("kind", "android_bio")
            }.toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/auth/biometric/register").post(body).build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                if (res.isSuccessful) true to safeStr(obj, "message", "生体認証を登録しました")
                else false to safeStr(obj, "error", "登録に失敗しました")
            }
        } catch (e: Exception) { false to (e.message ?: "通信エラー") }
    }

    suspend fun requestBiometricChallenge(credentialId: String): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject().put("credentialId", credentialId).toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/auth/biometric/challenge").post(body).build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                val ch = safeStr(obj, "challenge")
                if (res.isSuccessful && ch.isNotBlank()) true to ch
                else false to safeStr(obj, "error", "生体認証の準備に失敗しました")
            }
        } catch (e: Exception) { false to (e.message ?: "通信エラー") }
    }

    suspend fun verifyBiometricLogin(credentialId: String, challenge: String, signatureB64: String): LoginResult = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject().apply {
                put("credentialId", credentialId)
                put("challenge", challenge)
                put("signatureB64", signatureB64)
            }.toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/auth/biometric/verify").post(body).build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                if (obj.optBoolean("mustChangePassword", false)) {
                    return@withContext LoginResult(false, "パスワードの再設定が必要です。ブラウザからログインして新しいパスワードを設定してください。")
                }
                if (!res.isSuccessful) {
                    return@withContext LoginResult(false, safeStr(obj, "error", "生体認証ログインに失敗しました"))
                }
                val jwt = cleanToken(safeStr(obj, "accessToken"))
                if (jwt.isNotBlank()) {
                    prefs.authToken = jwt
                    LoginResult(true, "生体認証でログインしました")
                } else {
                    LoginResult(false, "認証トークンの取得に失敗しました")
                }
            }
        } catch (e: Exception) { LoginResult(false, e.message ?: "通信エラー") }
    }

    suspend fun initNativeAuthBridge(): JSONObject? = withContext(Dispatchers.IO) {
        try {
            val body = "{}".toRequestBody(jsonMedia)
            execJsonObj(baseReq("/api/auth/native-bridge/init").post(body).build())
        } catch (_: Exception) { null }
    }

    suspend fun pollNativeAuthBridge(code: String, secret: String): JSONObject? = withContext(Dispatchers.IO) {
        execJsonObj(baseReq("/api/auth/native-bridge/poll?code=${Uri.encode(code)}&secret=${Uri.encode(secret)}").get().build())
    }

    // ─── Live Streams & OBS ───
    suspend fun getActiveLives(): JSONArray = withContext(Dispatchers.IO) {
        execJsonArr(baseReq("/api/live/active").get().build())
    }
    suspend fun getLiveDetail(liveId: String): JSONObject? = getLiveDetailWithStatus(liveId).second
    suspend fun getLiveDetailWithStatus(liveId: String, pollOnly: Boolean = false): Pair<Int, JSONObject?> = withContext(Dispatchers.IO) {
        try {
            val suffix = if (pollOnly) "?poll=1" else ""
            httpClient.newCall(baseReq("/api/live/$liveId$suffix").get().build()).execute().use { res ->
                val raw = res.body?.string()?.trim() ?: "{}"
                val obj = if (res.isSuccessful && raw.startsWith("{")) JSONObject(raw) else null
                res.code to obj
            }
        } catch (_: Exception) { 0 to null }
    }
    suspend fun getLiveChat(liveId: String): JSONArray = getLiveChatWithStatus(liveId).second
    suspend fun getLiveChatWithStatus(liveId: String): Pair<Int, JSONArray> = withContext(Dispatchers.IO) {
        try {
            httpClient.newCall(baseReq("/api/live/$liveId/chat").get().build()).execute().use { res ->
                val raw = res.body?.string()?.trim() ?: "[]"
                val arr = if (res.isSuccessful && raw.startsWith("[")) JSONArray(raw) else JSONArray()
                res.code to arr
            }
        } catch (_: Exception) { 0 to JSONArray() }
    }
    suspend fun postLiveChat(liveId: String, message: String): Boolean = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject().put("message", message).toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/live/$liveId/chat").post(body).build()).execute().use { it.isSuccessful }
        } catch (_: Exception) { false }
    }
    suspend fun getMyLiveStream(): JSONObject? = withContext(Dispatchers.IO) {
        if (cleanToken(prefs.authToken).isBlank()) return@withContext null
        execJsonObj(baseReq("/api/live/my-stream").get().build())
    }
    suspend fun updateMyLiveStream(title: String, desc: String): Boolean = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject().put("title", title).put("description", desc).toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/live/my-stream").put(body).build()).execute().use { it.isSuccessful }
        } catch (_: Exception) { false }
    }
    suspend fun resetMyStreamKey(): Boolean = withContext(Dispatchers.IO) {
        try {
            httpClient.newCall(baseReq("/api/live/stream-key/reset").post("{}".toRequestBody(jsonMedia)).build()).execute().use { it.isSuccessful }
        } catch (_: Exception) { false }
    }

    // ─── Playlists / Series ───
    suspend fun getPlaylists(): JSONArray = withContext(Dispatchers.IO) {
        execJsonArr(baseReq("/api/playlists").get().build())
    }
    suspend fun getPlaylistDetails(playlistId: String): JSONObject? = withContext(Dispatchers.IO) {
        execJsonObj(baseReq("/api/app/playlists/$playlistId/details").get().build())
    }
    suspend fun createPlaylist(title: String): Boolean = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject().put("title", title).put("visibility", "public").toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/playlists").post(body).build()).execute().use { it.isSuccessful }
        } catch (_: Exception) { false }
    }

    // ─── Channels ───
    suspend fun getChannel(channelId: String): JSONObject? = withContext(Dispatchers.IO) {
        execJsonObj(baseReq("/api/channels/$channelId").get().build())
    }
    suspend fun getChannelVideos(channelId: String): JSONArray = withContext(Dispatchers.IO) {
        execJsonArr(baseReq("/api/channels/$channelId/videos").get().build())
    }
    suspend fun toggleSubscribe(channelId: String): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        try {
            httpClient.newCall(baseReq("/api/channels/$channelId/subscribe").post("{}".toRequestBody(jsonMedia)).build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                if (res.isSuccessful) {
                    val sub = obj.optBoolean("subscribed", true)
                    true to if (sub) "チャンネル登録しました" else "登録を解除しました"
                } else false to safeStr(obj, "error", "ログインが必要です")
            }
        } catch (e: Exception) { false to (e.message ?: "エラー") }
    }

    // ─── Studio (My Videos, Edit, Delete, Upload) ───
    suspend fun getMyVideos(): JSONArray = withContext(Dispatchers.IO) {
        if (cleanToken(prefs.authToken).isBlank()) return@withContext JSONArray()
        execJsonArr(baseReq("/api/my-videos").get().build())
    }
    suspend fun updateVideo(videoId: String, title: String, desc: String, visibility: String, category: String): Boolean = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject()
                .put("title", title).put("description", desc)
                .put("visibility", visibility).put("category", category)
                .toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/videos/$videoId").put(body).build()).execute().use { it.isSuccessful }
        } catch (_: Exception) { false }
    }
    suspend fun prepareAppBroadcast(
        title: String,
        desc: String,
        visibility: String,
        saveArchive: Boolean
    ): Triple<Boolean, JSONObject?, String> = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject()
                .put("title", title)
                .put("description", desc)
                .put("visibility", visibility)
                .put("saveArchive", saveArchive)
                .toString()
                .toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/live/app-broadcast/prepare").post(body).build()).execute().use { res ->
                val raw = res.body?.string() ?: "{}"
                val obj = try { JSONObject(raw) } catch (_: Exception) { JSONObject() }
                if (res.isSuccessful && obj.optBoolean("ok", true)) {
                    Triple(true, obj, "")
                } else {
                    Triple(false, null, safeStr(obj, "error", "配信準備に失敗しました (HTTP ${res.code})"))
                }
            }
        } catch (e: Exception) {
            Triple(false, null, e.message ?: "通信エラー")
        }
    }

    suspend fun deleteVideo(videoId: String): Boolean = withContext(Dispatchers.IO) {
        try {
            httpClient.newCall(baseReq("/api/videos/$videoId").delete().build()).execute().use { it.isSuccessful }
        } catch (_: Exception) { false }
    }
    suspend fun importVideoFromUrl(
        url: String,
        quality: String = "1080",
        title: String = "",
        desc: String = "",
        visibility: String = "public",
        category: String = "movie",
        rating: String = "G",
        batch: Boolean = false,
        maxItems: Int = 100
    ): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        try {
            val obj = JSONObject().apply {
                put("url", url.trim())
                put("quality", quality)
                if (title.isNotBlank()) {
                    put("title", title)
                    if (batch) put("playlist_title", title)
                }
                if (desc.isNotBlank()) put("description", desc)
                put("visibility", visibility)
                put("category", category)
                put("rating", rating)
                if (batch) {
                    put("download_mode", "batch")
                    put("batch", true)
                    put("max_items", maxItems)
                }
            }
            val endpoint = if (batch) "/api/yt-download-batch" else "/api/yt-download"
            httpClient.newCall(baseReq(endpoint).post(obj.toString().toRequestBody(jsonMedia)).build()).execute().use { res ->
                val raw = res.body?.string() ?: "{}"
                val json = try { JSONObject(raw) } catch (_: Exception) { JSONObject() }
                if (res.isSuccessful) {
                    val msg = safeStr(json, "message", if (batch) "プレイリストの一括取得を開始しました" else "URLからの取得を開始しました")
                    true to msg
                } else {
                    false to safeStr(json, "error", "取得開始に失敗しました (HTTP ${res.code})")
                }
            }
        } catch (e: Exception) {
            false to (e.message ?: "通信エラー")
        }
    }
    suspend fun uploadVideoUri(
        cr: ContentResolver,
        uri: Uri,
        title: String,
        desc: String,
        visibility: String,
        category: String,
        rating: String,
        onProgress: (Int) -> Unit
    ): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        try {
            var displayName = "video.mp4"
            var totalSize = -1L
            cr.query(uri, null, null, null, null)?.use { c ->
                val nameIdx = c.getColumnIndex(OpenableColumns.DISPLAY_NAME)
                val sizeIdx = c.getColumnIndex(OpenableColumns.SIZE)
                if (c.moveToFirst()) {
                    if (nameIdx >= 0) displayName = c.getString(nameIdx) ?: displayName
                    if (sizeIdx >= 0) totalSize = c.getLong(sizeIdx)
                }
            }
            val fileBody = object : RequestBody() {
                override fun contentType(): MediaType = "application/octet-stream".toMediaType()
                override fun contentLength(): Long = totalSize
                override fun writeTo(sink: BufferedSink) {
                    cr.openInputStream(uri)?.use { inp ->
                        val buf = ByteArray(64 * 1024)
                        var sent = 0L
                        var lastPct = -1
                        while (true) {
                            val n = inp.read(buf)
                            if (n <= 0) break
                            sink.write(buf, 0, n)
                            sent += n
                            val pct = if (totalSize > 0) ((sent * 100) / totalSize).toInt().coerceIn(0, 99) else 50
                            if (pct != lastPct) {
                                lastPct = pct
                                onProgress(pct)
                            }
                        }
                    }
                }
            }
            val mp = MultipartBody.Builder().setType(MultipartBody.FORM)
                .addFormDataPart("title", title.ifBlank { displayName.substringBeforeLast('.') })
                .addFormDataPart("description", desc)
                .addFormDataPart("visibility", visibility)
                .addFormDataPart("category", category)
                .addFormDataPart("rating", rating)
                .addFormDataPart("video", displayName, fileBody)
                .build()
            downloadClient.newCall(baseReq("/api/upload").post(mp).build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                if (res.isSuccessful) {
                    onProgress(100)
                    true to "アップロードが完了しました"
                } else false to safeStr(obj, "error", "アップロード失敗 (HTTP ${res.code})")
            }
        } catch (e: Exception) { false to (e.message ?: "アップロードエラー") }
    }

    // ─── TV Remote Control (Official REST /api/app/tv/*) ───
    suspend fun getTvDevices(): JSONArray = withContext(Dispatchers.IO) {
        try {
            httpClient.newCall(baseReq("/api/app/tv/devices").get().build()).execute().use { res ->
                if (!res.isSuccessful) return@withContext JSONArray()
                val raw = res.body?.string()?.trim() ?: "{}"
                if (raw.startsWith("[")) JSONArray(raw) else JSONObject(raw).optJSONArray("devices") ?: JSONArray()
            }
        } catch (_: Exception) { JSONArray() }
    }
    suspend fun pairTvByPin(pin: String): Pair<JSONObject?, String> = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject().put("pin", pin).toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/app/tv/pair").post(body).build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { null }
                if (res.isSuccessful && obj != null) obj to ""
                else null to safeStr(obj, "error", "PIN接続失敗 (HTTP ${res.code})")
            }
        } catch (e: Exception) { null to (e.message ?: "通信エラー") }
    }
    suspend fun sendTvCommand(deviceId: String, remoteToken: String, action: String, value: Any? = null): Boolean = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject().put("action", action).apply { if (value != null) put("value", value) }.toString().toRequestBody(jsonMedia)
            val b = baseReq("/api/app/tv/$deviceId/command").post(body)
            if (remoteToken.isNotBlank()) b.header("X-Remote-Token", remoteToken)
            httpClient.newCall(b.build()).execute().use { it.isSuccessful }
        } catch (_: Exception) { false }
    }
    suspend fun castVideoToTv(deviceId: String, remoteToken: String, videoId: String): Boolean = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject().put("videoId", videoId).put("startSec", 0).toString().toRequestBody(jsonMedia)
            val b = baseReq("/api/app/tv/$deviceId/cast").post(body)
            if (remoteToken.isNotBlank()) b.header("X-Remote-Token", remoteToken)
            httpClient.newCall(b.build()).execute().use { it.isSuccessful }
        } catch (_: Exception) { false }
    }

    // ─── Profile / Account ───
    suspend fun getMyProfile(): JSONObject? = withContext(Dispatchers.IO) {
        execJsonObj(baseReq("/api/users/me").get().build())
    }
    suspend fun updateMyProfile(displayName: String, bio: String): Boolean = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject().put("display_name", displayName).put("bio", bio).toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/users/me").put(body).build()).execute().use { it.isSuccessful }
        } catch (_: Exception) { false }
    }
    suspend fun changePassword(currentPassword: String, newPassword: String): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject().put("currentPassword", currentPassword).put("newPassword", newPassword).toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/users/me/password").post(body).build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                if (res.isSuccessful) {
                    // パスワード変更で新JWTが発行されるため即座に更新
                    for (sc in res.headers("Set-Cookie")) {
                        val m = Regex("(?:^|;\\s*)sc_auth=([^;]+)").find(sc)
                        if (m != null) {
                            val tok = cleanToken(java.net.URLDecoder.decode(m.groupValues[1], "UTF-8"))
                            if (tok.isNotBlank()) prefs.authToken = tok
                        }
                    }
                    true to "パスワードを変更しました"
                } else false to safeStr(obj, "error", "変更に失敗しました")
            }
        } catch (e: Exception) { false to (e.message ?: "通信エラー") }
    }

    // ─── Offline & Heartbeat & TV QR Login ───
    suspend fun getOfflinePackage(
        videoId: String,
        quality: String,
        tokenOverride: String = "",
        mode: String = "video",
        audioQuality: String = "opus_hi"
    ): Pair<JSONObject?, String> = withContext(Dispatchers.IO) {
        try {
            val qEnc = URLEncoder.encode(quality, "UTF-8")
            val mEnc = URLEncoder.encode(mode, "UTF-8")
            val aqEnc = URLEncoder.encode(audioQuality, "UTF-8")
            val req = baseReq("/api/app/videos/$videoId/offline-package?q=$qEnc&mode=$mEnc&audioQuality=$aqEnc", tokenOverride).get().build()
            httpClient.newCall(req).execute().use { res ->
                val raw = res.body?.string() ?: "{}"
                val obj = try { JSONObject(raw) } catch (_: Exception) { null }
                if (res.isSuccessful && obj != null) obj to ""
                else null to (safeStr(obj, "error").ifBlank { "HTTP ${res.code}" })
            }
        } catch (e: Exception) { null to (e.message ?: "通信エラー") }
    }

    suspend fun sendHeartbeat(videoId: String, positionSec: Double, durationSec: Double) = withContext(Dispatchers.IO) {
        if (cleanToken(prefs.authToken).isBlank()) return@withContext
        val body = JSONObject().put("position", positionSec).put("duration", durationSec).toString().toRequestBody(jsonMedia)
        try { httpClient.newCall(baseReq("/api/app/videos/$videoId/heartbeat").post(body).build()).execute().close() } catch (_: Exception) {}
    }

    suspend fun createTvLoginCode(): JSONObject? = withContext(Dispatchers.IO) {
        val body = JSONObject()
            .put("deviceId", prefs.getOrCreateDeviceId("tv"))
            .put("deviceName", "StreamCast Android TV")
            .put("deviceType", "android_tv")
            .toString()
            .toRequestBody(jsonMedia)
        execJsonObj(baseReq("/api/app/auth/tv-code").post(body).build())
    }

    suspend fun pollTvLoginCode(deviceCode: String): JSONObject? = withContext(Dispatchers.IO) {
        val enc = URLEncoder.encode(deviceCode, "UTF-8")
        execJsonObj(baseReq("/api/app/auth/tv-code/poll?deviceCode=$enc").get().build())
    }

    suspend fun approveTvLoginCode(userCode: String, profileId: Int = 0): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject()
                .put("code", userCode)
                .put("profileId", profileId)
                .toString()
                .toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/app/auth/tv-code/approve").post(body).build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                if (res.isSuccessful) {
                    true to safeStr(obj, "message", "テレビのログインを承認しました！")
                } else {
                    false to safeStr(obj, "error", "承認に失敗しました (HTTP ${res.code})")
                }
            }
        } catch (e: Exception) {
            false to (e.message ?: "通信エラー")
        }
    }

    // ─── Player Settings Sync & Subtitle Translation / VTT Fetch ───
    suspend fun getPlayerSettings(): JSONObject? = withContext(Dispatchers.IO) {
        if (cleanToken(prefs.authToken).isBlank()) return@withContext null
        execJsonObj(baseReq("/api/user/player-settings").get().build())
    }

    suspend fun savePlayerSettings(settings: JSONObject): Boolean = withContext(Dispatchers.IO) {
        if (cleanToken(prefs.authToken).isBlank()) return@withContext false
        try {
            val body = JSONObject().put("settings", settings).toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/user/player-settings").put(body).build()).execute().use { it.isSuccessful }
        } catch (_: Exception) { false }
    }

    suspend fun translateSubtitle(videoId: String, sourceFile: String, targetLang: String): String? = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject().put("sourceFile", sourceFile).put("targetLang", targetLang).toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/videos/$videoId/subtitles/translate").post(body).build()).execute().use { res ->
                if (!res.isSuccessful) return@withContext null
                val obj = JSONObject(res.body?.string() ?: "{}")
                safeStr(obj, "vtt").takeIf { it.isNotBlank() }
            }
        } catch (_: Exception) { null }
    }

    suspend fun fetchTextUrl(url: String, extraHeaders: Map<String, String> = emptyMap()): String? = withContext(Dispatchers.IO) {
        try {
            val b = Request.Builder().url(url).get()
                .header("User-Agent", ANDROID_UA)
                .header("X-SC-Client", "native_app")
            val tok = cleanToken(prefs.authToken)
            if (tok.isNotBlank()) {
                b.header("Authorization", "Bearer $tok")
                b.header("Cookie", "sc_auth=$tok")
            }
            extraHeaders.forEach { (k, v) -> b.header(k, v) }
            httpClient.newCall(b.build()).execute().use { res ->
                if (res.isSuccessful) res.body?.string() else null
            }
        } catch (_: Exception) { null }
    }

    // ─── 管理者限定 Gemini AI プラグイン連携 ───
    suspend fun getPluginPublicConfig(): JSONObject? = withContext(Dispatchers.IO) {
        execJsonObj(baseReq("/api/plugins/public-config").get().build())
    }

    suspend fun askVideoAi(videoId: String, question: String): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject().put("question", question).toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/plugins/gemini/ask-video/$videoId").post(body).build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                if (res.isSuccessful) true to safeStr(obj, "answer", "回答を取得できませんでした")
                else false to safeStr(obj, "error", "AI質問に失敗しました (HTTP ${res.code})")
            }
        } catch (e: Exception) { false to (e.message ?: "通信エラー") }
    }

    suspend fun getVideoAiHighlights(videoId: String): Pair<JSONArray?, String> = withContext(Dispatchers.IO) {
        try {
            httpClient.newCall(baseReq("/api/plugins/gemini/highlights/$videoId").post("{}".toRequestBody(jsonMedia)).build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                if (res.isSuccessful) obj.optJSONArray("highlights") to ""
                else null to safeStr(obj, "error", "ハイライト抽出に失敗しました (HTTP ${res.code})")
            }
        } catch (e: Exception) { null to (e.message ?: "通信エラー") }
    }

    suspend fun summarizeVideoCommentsAi(videoId: String): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        try {
            httpClient.newCall(baseReq("/api/plugins/gemini/summarize-comments/$videoId").post("{}".toRequestBody(jsonMedia)).build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                if (res.isSuccessful) true to safeStr(obj, "summary", "要約できるコメントがありません")
                else false to safeStr(obj, "error", "コメント要約に失敗しました (HTTP ${res.code})")
            }
        } catch (e: Exception) { false to (e.message ?: "通信エラー") }
    }

    suspend fun translateSubtitleWithGemini(videoId: String, targetLang: String = "ja", sourceFile: String = ""): Pair<JSONObject?, String> = withContext(Dispatchers.IO) {
        try {
            val payload = JSONObject().put("targetLang", targetLang).apply {
                if (sourceFile.isNotBlank()) put("sourceFile", sourceFile)
            }
            val body = payload.toString().toRequestBody(jsonMedia)
            downloadClient.newCall(baseReq("/api/plugins/gemini/translate-subtitle/$videoId").post(body).build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { null }
                if (res.isSuccessful && obj != null) obj to ""
                else null to safeStr(obj, "error", "AI字幕翻訳に失敗しました (HTTP ${res.code})")
            }
        } catch (e: Exception) { null to (e.message ?: "通信エラー") }
    }

    suspend fun smartSearchAi(query: String): Pair<JSONArray?, String> = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject().put("query", query).toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/plugins/gemini/smart-search").post(body).build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                if (res.isSuccessful) obj.optJSONArray("results") to ""
                else null to safeStr(obj, "error", "AI検索に失敗しました (HTTP ${res.code})")
            }
        } catch (e: Exception) { null to (e.message ?: "通信エラー") }
    }

    // ─── フレンド・オンライン端末プレゼンス・Watch Party 即時開始/承認 API ───

    suspend fun getFriends(): JSONObject? = withContext(Dispatchers.IO) {
        try {
            httpClient.newCall(baseReq("/api/friends").get().build()).execute().use { res ->
                if (res.isSuccessful) JSONObject(res.body?.string() ?: "{}") else null
            }
        } catch (_: Exception) { null }
    }

    suspend fun sendFriendRequest(query: String): Pair<Boolean, String> = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject().put("query", query).toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/friends/request").post(body).build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                if (res.isSuccessful) true to safeStr(obj, "message", "フレンド申請を送信しました")
                else false to safeStr(obj, "error", "申請に失敗しました")
            }
        } catch (e: Exception) { false to (e.message ?: "通信エラー") }
    }

    suspend fun acceptFriend(friendshipId: Int): Boolean = withContext(Dispatchers.IO) {
        try {
            httpClient.newCall(baseReq("/api/friends/$friendshipId/accept").post("{}".toRequestBody(jsonMedia)).build()).execute().use { it.isSuccessful }
        } catch (_: Exception) { false }
    }

    suspend fun declineFriend(friendshipId: Int): Boolean = withContext(Dispatchers.IO) {
        try {
            httpClient.newCall(baseReq("/api/friends/$friendshipId/decline").post("{}".toRequestBody(jsonMedia)).build()).execute().use { it.isSuccessful }
        } catch (_: Exception) { false }
    }

    suspend fun removeFriend(userId: Int): Boolean = withContext(Dispatchers.IO) {
        try {
            httpClient.newCall(baseReq("/api/friends/$userId").delete().build()).execute().use { it.isSuccessful }
        } catch (_: Exception) { false }
    }

    suspend fun updateFriendSettings(allowWp: Boolean, showOnline: Boolean, allowReq: Boolean): Boolean = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject()
                .put("allow_friend_watch_party", allowWp)
                .put("show_online_status", showOnline)
                .put("allow_friend_requests", allowReq)
                .toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/friends/settings").put(body).build()).execute().use { it.isSuccessful }
        } catch (_: Exception) { false }
    }

    suspend fun getPresenceDevices(excludeDeviceId: String, roomId: String = ""): JSONObject? = withContext(Dispatchers.IO) {
        try {
            val q = Uri.encode(excludeDeviceId)
            val rq = if (roomId.isNotBlank()) "&roomId=${Uri.encode(roomId)}" else ""
            httpClient.newCall(baseReq("/api/presence/devices?excludeDeviceId=$q$rq").get().build()).execute().use { res ->
                if (res.isSuccessful) JSONObject(res.body?.string() ?: "{}") else null
            }
        } catch (_: Exception) { null }
    }

    suspend fun sendWatchPartyInvite(
        roomId: String,
        videoId: String,
        videoTitle: String,
        targetType: String,
        targetDeviceId: String = "",
        targetUserId: Int = 0,
        fromDeviceId: String = "",
        fromDeviceName: String = ""
    ): Triple<Boolean, JSONObject?, String> = withContext(Dispatchers.IO) {
        try {
            val payload = JSONObject()
                .put("roomId", roomId)
                .put("videoId", videoId)
                .put("videoTitle", videoTitle)
                .put("targetType", targetType)
                .put("fromDeviceId", fromDeviceId)
                .put("fromDeviceName", fromDeviceName)
            if (targetDeviceId.isNotBlank()) payload.put("targetDeviceId", targetDeviceId)
            if (targetUserId > 0) payload.put("targetUserId", targetUserId)
            val body = payload.toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/watch-party/invite").post(body).build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                if (res.isSuccessful && obj.optBoolean("ok", false)) {
                    Triple(true, obj, safeStr(obj, "message", "送信しました"))
                } else {
                    Triple(false, obj, safeStr(obj, "error", "送信に失敗しました (HTTP ${res.code})"))
                }
            }
        } catch (e: Exception) { Triple(false, null, e.message ?: "通信エラー") }
    }

    suspend fun respondWatchPartyInvite(inviteId: String, accept: Boolean): Triple<Boolean, JSONObject?, String> = withContext(Dispatchers.IO) {
        try {
            val body = JSONObject().put("accept", accept).toString().toRequestBody(jsonMedia)
            httpClient.newCall(baseReq("/api/watch-party/invites/${Uri.encode(inviteId)}/respond").post(body).build()).execute().use { res ->
                val obj = try { JSONObject(res.body?.string() ?: "{}") } catch (_: Exception) { JSONObject() }
                if (res.isSuccessful && obj.optBoolean("ok", false)) {
                    Triple(true, obj, "")
                } else {
                    Triple(false, obj, safeStr(obj, "error", "応答に失敗しました"))
                }
            }
        } catch (e: Exception) { Triple(false, null, e.message ?: "通信エラー") }
    }

    fun resolveImageUrl(videoId: String, raw: String?): String {
        val s = (raw ?: "").trim()
        if (s.isBlank() || s == "null") return "${prefs.serverUrl}/video/stream/$videoId/thumbnail.jpg"
        if (s.startsWith("http://") || s.startsWith("https://")) return s
        if (s.startsWith("/video/")) return "${prefs.serverUrl}$s"
        if (s.startsWith("/")) return "${prefs.serverUrl}/video$s"
        val enc = Uri.encode(s, "/")
        val sep = if (enc.contains("?")) "&" else "?"
        return "${prefs.serverUrl}/video/stream/$videoId/$enc${sep}v=${Uri.encode(s)}"
    }

    companion object {
        const val ANDROID_UA = "StreamCastAndroid/2.0.0"
        private val APP_SESSION_ID = "andsess_${java.util.UUID.randomUUID().toString().replace("-", "").take(12)}"
        fun safeStr(o: JSONObject?, key: String, fallback: String = ""): String {
            if (o == null || o.isNull(key)) return fallback
            val s = o.optString(key, fallback)
            return if (s == "null") fallback else s
        }
    }
}
