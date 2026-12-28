package com.streamcast.app.offline

import android.content.Context
import org.json.JSONArray
import org.json.JSONObject
import java.io.File

data class OfflineVideoItem(
    val videoId: String,
    val title: String,
    val uploaderName: String,
    val durationSec: Double,
    val quality: String,
    val status: String, // "downloading" | "done" | "error"
    val progress: Int,
    val sizeBytes: Long,
    val subtitleFiles: List<String> = emptyList(),
    val description: String = "",
    val errorMessage: String = "",
    val savedAt: Long = System.currentTimeMillis()
)

class OfflineRepository(context: Context) {
    private val baseDir = File(context.filesDir, "offline").apply { mkdirs() }
    private val indexFile = File(baseDir, "index.json")

    fun dirFor(videoId: String): File = File(baseDir, videoId).apply { mkdirs() }
    fun getVideoFile(videoId: String): File = File(dirFor(videoId), "video.mp4")
    fun getAudioFile(videoId: String): File = File(dirFor(videoId), "audio.m4a")
    fun getThumbFile(videoId: String): File = File(dirFor(videoId), "thumb.jpg")
    fun getChaptersFile(videoId: String): File = File(dirFor(videoId), "chapters.json")

    fun getVideoFileIfReady(videoId: String): File? {
        val f = getVideoFile(videoId)
        return if (f.exists() && f.length() > 1024) f else null
    }

    fun getAudioFileIfReady(videoId: String): File? {
        val f = getAudioFile(videoId)
        return if (f.exists() && f.length() > 1024) f else null
    }

    @Synchronized
    fun listAll(): List<OfflineVideoItem> {
        if (!indexFile.exists()) return emptyList()
        return try {
            val arr = JSONArray(indexFile.readText())
            (0 until arr.length()).map { i ->
                val o = arr.getJSONObject(i)
                val subs = mutableListOf<String>()
                val sa = o.optJSONArray("subtitleFiles")
                if (sa != null) {
                    for (k in 0 until sa.length()) subs.add(sa.getString(k))
                }
                OfflineVideoItem(
                    videoId = o.getString("videoId"),
                    title = o.optString("title", "無題"),
                    uploaderName = o.optString("uploaderName", ""),
                    durationSec = o.optDouble("durationSec", 0.0),
                    quality = o.optString("quality", "720p"),
                    status = o.optString("status", "done"),
                    progress = o.optInt("progress", 100),
                    sizeBytes = o.optLong("sizeBytes", 0L),
                    subtitleFiles = subs,
                    description = o.optString("description", ""),
                    errorMessage = o.optString("errorMessage", ""),
                    savedAt = o.optLong("savedAt", 0L)
                )
            }.sortedByDescending { it.savedAt }
        } catch (_: Exception) {
            emptyList()
        }
    }

    @Synchronized
    fun upsert(item: OfflineVideoItem) {
        val list = listAll().filterNot { it.videoId == item.videoId }.toMutableList()
        list.add(0, item)
        saveIndex(list)
    }

    @Synchronized
    fun delete(videoId: String) {
        dirFor(videoId).deleteRecursively()
        val list = listAll().filterNot { it.videoId == videoId }
        saveIndex(list)
    }

    fun totalUsedBytes(): Long = listAll().sumOf { it.sizeBytes }

    private fun saveIndex(items: List<OfflineVideoItem>) {
        val arr = JSONArray()
        for (it in items) {
            arr.put(JSONObject().apply {
                put("videoId", it.videoId)
                put("title", it.title)
                put("uploaderName", it.uploaderName)
                put("durationSec", it.durationSec)
                put("quality", it.quality)
                put("status", it.status)
                put("progress", it.progress)
                put("sizeBytes", it.sizeBytes)
                put("subtitleFiles", JSONArray(it.subtitleFiles))
                put("description", it.description)
                put("errorMessage", it.errorMessage)
                put("savedAt", it.savedAt)
            })
        }
        indexFile.writeText(arr.toString())
    }
}
