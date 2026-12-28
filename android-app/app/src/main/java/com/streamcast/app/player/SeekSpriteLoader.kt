package com.streamcast.app.player

import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.BitmapRegionDecoder
import android.graphics.Rect
import com.streamcast.app.network.StreamCastApi
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import okhttp3.Request

data class SeekSpriteCue(
    val startSec: Double,
    val endSec: Double,
    val imageRef: String,
    val x: Int,
    val y: Int,
    val w: Int,
    val h: Int
)

/**
 * Web版 seek.vtt + sprite.jpg スプライトシート（および旧形式 thumb_%d.jpg）から
 * シーク位置のプレビューサムネイルを高速・省メモリで切り出すローダー。
 */
class SeekSpriteLoader(private val api: StreamCastApi) {

    @Volatile private var cues: List<SeekSpriteCue> = emptyList()
    @Volatile private var regionDecoder: BitmapRegionDecoder? = null
    @Volatile private var fullSpriteBitmap: Bitmap? = null
    @Volatile private var videoId: String = ""
    @Volatile private var streamToken: String = ""
    @Volatile private var serverBaseUrl: String = ""
    @Volatile private var extraHeaders: Map<String, String> = emptyMap()
    @Volatile private var fallbackPoster: Bitmap? = null

    private val fallbackCache = LinkedHashMap<Int, Bitmap>(16, 0.75f, true)
    private var lastCueIdx: Int = -1
    private var lastCueBitmap: Bitmap? = null

    fun hasSprite(): Boolean = cues.isNotEmpty() && (regionDecoder != null || fullSpriteBitmap != null)

    suspend fun loadForVideo(
        vid: String,
        serverUrl: String,
        seekSpriteVttUrl: String,
        streamToken: String,
        posterUrl: String,
        headers: Map<String, String>
    ) = withContext(Dispatchers.IO) {
        release()
        this@SeekSpriteLoader.videoId = vid
        this@SeekSpriteLoader.serverBaseUrl = serverUrl.trimEnd('/')
        this@SeekSpriteLoader.streamToken = streamToken
        this@SeekSpriteLoader.extraHeaders = headers

        val vttUrl = seekSpriteVttUrl.ifBlank {
            val stQ = if (streamToken.isNotBlank()) "?st=$streamToken" else ""
            "${this@SeekSpriteLoader.serverBaseUrl}/video/stream/$vid/thumb/seek/seek.vtt$stQ"
        }

        // 1. seek.vtt 取得 & パース
        val vttText = api.fetchTextUrl(vttUrl, headers)
        val parsed = if (!vttText.isNullOrBlank()) parseSeekVtt(vttText) else emptyList()
        if (parsed.isNotEmpty()) {
            cues = parsed
            val refFile = parsed.first().imageRef.ifBlank { "sprite.jpg" }
            val spriteUrl = resolveSpriteUrl(vttUrl, refFile)
            val bytes = fetchBytes(spriteUrl, headers)
            if (bytes != null && bytes.isNotEmpty()) {
                try {
                    @Suppress("DEPRECATION")
                    regionDecoder = BitmapRegionDecoder.newInstance(bytes, 0, bytes.size, false)
                } catch (_: Exception) {
                    try {
                        fullSpriteBitmap = BitmapFactory.decodeByteArray(bytes, 0, bytes.size)
                    } catch (_: Exception) {}
                }
            }
        }

        // 2. フォールバック用ポスターサムネイルも念のため取得
        if (posterUrl.isNotBlank()) {
            val pBytes = fetchBytes(posterUrl, headers)
            if (pBytes != null && pBytes.isNotEmpty()) {
                try {
                    fallbackPoster = BitmapFactory.decodeByteArray(pBytes, 0, pBytes.size)
                } catch (_: Exception) {}
            }
        }
    }

    /**
     * 指定秒数のプレビューBitmapを返す。
     * スプライトシートがある場合はメモリ内で即切り出し（O(1)）、ない場合は thumb_%d.jpg にフォールバック。
     */
    suspend fun getThumbnailAt(sec: Double): Bitmap? = withContext(Dispatchers.IO) {
        val list = cues
        if (list.isNotEmpty()) {
            val idx = findCueIndex(list, sec)
            if (idx == lastCueIdx && lastCueBitmap != null && lastCueBitmap?.isRecycled == false) {
                return@withContext lastCueBitmap
            }
            val cue = list[idx]
            val bmp = decodeCueRegion(cue)
            if (bmp != null) {
                lastCueIdx = idx
                lastCueBitmap = bmp
                return@withContext bmp
            }
        }

        // 旧形式 (thumb_%d.jpg: 10秒刻み) へフォールバック
        val vid = videoId
        if (vid.isNotBlank() && serverBaseUrl.isNotBlank()) {
            val thumbIdx = (sec / 10.0).toInt().coerceAtLeast(0) + 1
            synchronized(fallbackCache) {
                fallbackCache[thumbIdx]?.takeIf { !it.isRecycled }?.let { return@withContext it }
            }
            val stQ = if (streamToken.isNotBlank()) "?st=$streamToken" else ""
            val url = "$serverBaseUrl/video/stream/$vid/thumb_$thumbIdx.jpg$stQ"
            val bytes = fetchBytes(url, extraHeaders)
            if (bytes != null && bytes.isNotEmpty()) {
                val bmp = try { BitmapFactory.decodeByteArray(bytes, 0, bytes.size) } catch (_: Exception) { null }
                if (bmp != null) {
                    synchronized(fallbackCache) {
                        fallbackCache[thumbIdx] = bmp
                        if (fallbackCache.size > 24) {
                            val oldest = fallbackCache.entries.firstOrNull()?.key
                            if (oldest != null) fallbackCache.remove(oldest)
                        }
                    }
                    return@withContext bmp
                }
            }
        }
        return@withContext fallbackPoster?.takeIf { !it.isRecycled }
    }

    private fun decodeCueRegion(cue: SeekSpriteCue): Bitmap? {
        if (cue.w <= 0 || cue.h <= 0) return null
        val dec = regionDecoder
        if (dec != null) {
            try {
                val left = cue.x.coerceIn(0, (dec.width - 1).coerceAtLeast(0))
                val top = cue.y.coerceIn(0, (dec.height - 1).coerceAtLeast(0))
                val right = (left + cue.w).coerceAtMost(dec.width)
                val bottom = (top + cue.h).coerceAtMost(dec.height)
                if (right > left && bottom > top) {
                    val opts = BitmapFactory.Options().apply { inPreferredConfig = Bitmap.Config.RGB_565 }
                    return dec.decodeRegion(Rect(left, top, right, bottom), opts)
                }
            } catch (_: Exception) {}
        }
        val full = fullSpriteBitmap
        if (full != null && !full.isRecycled) {
            try {
                val left = cue.x.coerceIn(0, (full.width - 1).coerceAtLeast(0))
                val top = cue.y.coerceIn(0, (full.height - 1).coerceAtLeast(0))
                val w = cue.w.coerceAtMost(full.width - left)
                val h = cue.h.coerceAtMost(full.height - top)
                if (w > 0 && h > 0) return Bitmap.createBitmap(full, left, top, w, h)
            } catch (_: Exception) {}
        }
        return null
    }

    private fun resolveSpriteUrl(vttUrl: String, refFile: String): String {
        if (refFile.startsWith("http://") || refFile.startsWith("https://")) return refFile
        val baseNoQuery = vttUrl.substringBefore("?")
        val query = vttUrl.substringAfter("?", "")
        val dir = baseNoQuery.substringBeforeLast("/")
        val cleanRef = refFile.substringBefore("#").trimStart('/')
        return if (query.isNotBlank()) "$dir/$cleanRef?$query" else "$dir/$cleanRef"
    }

    private fun fetchBytes(url: String, headers: Map<String, String>): ByteArray? {
        return try {
            val b = Request.Builder().url(url).get()
                .header("User-Agent", StreamCastApi.ANDROID_UA)
                .header("X-SC-Client", "native_app")
            headers.forEach { (k, v) -> b.header(k, v) }
            api.httpClient.newCall(b.build()).execute().use { res ->
                if (res.isSuccessful) res.body?.bytes() else null
            }
        } catch (_: Exception) {
            null
        }
    }

    fun release() {
        cues = emptyList()
        lastCueIdx = -1
        lastCueBitmap = null
        try { regionDecoder?.recycle() } catch (_: Exception) {}
        regionDecoder = null
        try { fullSpriteBitmap?.recycle() } catch (_: Exception) {}
        fullSpriteBitmap = null
        fallbackPoster = null
        synchronized(fallbackCache) { fallbackCache.clear() }
    }

    companion object {
        private val XYWH_REGEX = Regex("([^#\\s]*)#xywh=(\\d+),(\\d+),(\\d+),(\\d+)")

        fun parseTimestamp(raw: String): Double {
            val clean = raw.trim().replace(",", ".")
            val parts = clean.split(":")
            return try {
                when (parts.size) {
                    3 -> parts[0].toDouble() * 3600.0 + parts[1].toDouble() * 60.0 + parts[2].toDouble()
                    2 -> parts[0].toDouble() * 60.0 + parts[1].toDouble()
                    1 -> parts[0].toDouble()
                    else -> 0.0
                }
            } catch (_: Exception) { 0.0 }
        }

        fun parseSeekVtt(vttText: String): List<SeekSpriteCue> {
            val lines = vttText.split(Regex("\\r?\\n"))
            val out = mutableListOf<SeekSpriteCue>()
            var i = 0
            while (i < lines.size) {
                val line = lines[i]
                if (line.contains("-->")) {
                    val segs = line.split("-->")
                    val start = parseTimestamp(segs.getOrNull(0) ?: "")
                    val end = parseTimestamp((segs.getOrNull(1) ?: "").trim().substringBefore(" "))
                    var j = i + 1
                    while (j < lines.size && lines[j].isBlank()) j++
                    if (j < lines.size) {
                        val m = XYWH_REGEX.find(lines[j].trim())
                        if (m != null) {
                            out.add(
                                SeekSpriteCue(
                                    startSec = start,
                                    endSec = end,
                                    imageRef = m.groupValues[1].trim(),
                                    x = m.groupValues[2].toIntOrNull() ?: 0,
                                    y = m.groupValues[3].toIntOrNull() ?: 0,
                                    w = m.groupValues[4].toIntOrNull() ?: 0,
                                    h = m.groupValues[5].toIntOrNull() ?: 0
                                )
                            )
                        }
                        i = j
                    }
                }
                i++
            }
            return out
        }

        fun findCueIndex(list: List<SeekSpriteCue>, sec: Double): Int {
            if (list.isEmpty()) return -1
            var lo = 0
            var hi = list.lastIndex
            while (lo <= hi) {
                val mid = (lo + hi) ushr 1
                val c = list[mid]
                when {
                    sec < c.startSec -> hi = mid - 1
                    sec >= c.endSec -> lo = mid + 1
                    else -> return mid
                }
            }
            return lo.coerceIn(0, list.lastIndex)
        }
    }
}
