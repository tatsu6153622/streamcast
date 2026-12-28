package com.streamcast.app.model

data class VideoCardItem(
    val id: String,
    val title: String,
    val description: String = "",
    val thumbnailUrl: String = "",
    val durationSec: Double = 0.0,
    val views: Long = 0,
    val category: String = "movie",
    val rating: String = "G",
    val uploaderName: String = "",
    val uploaderIconUrl: String = "",
    val progressSec: Double = 0.0,
    val progressRatio: Float = 0f,
    val isLive: Boolean = false,
    val viewerCount: Int = 0,
    val isSeries: Boolean = false,
    val seriesId: String = "",
    val episodeCount: Int = 0
)

data class HomeSection(
    val key: String,
    val title: String,
    val items: List<VideoCardItem>,
    val isWideCard: Boolean = false
)

data class CommentItem(
    val id: Long,
    val username: String,
    val content: String,
    val createdAt: String,
    val likesCount: Int,
    val isPinned: Boolean,
    val userIconUrl: String,
    val userId: Long = 0L,
    val parentId: Long = 0L
)

data class UserProfileInfo(
    val authenticated: Boolean = false,
    val id: Long = 0,
    val username: String = "",
    val displayName: String = "",
    val role: String = "user",
    val iconUrl: String = ""
)

object FormatUtils {
    fun duration(sec: Double): String {
        val total = sec.toLong().coerceAtLeast(0L)
        val h = total / 3600
        val m = (total % 3600) / 60
        val s = total % 60
        return if (h > 0) String.format("%d:%02d:%02d", h, m, s)
        else String.format("%d:%02d", m, s)
    }

    fun views(v: Long): String = when {
        v >= 10000 -> String.format("%.1f万回視聴", v / 10000.0)
        v >= 1000 -> String.format("%,d回視聴", v)
        else -> "${v}回視聴"
    }
}
