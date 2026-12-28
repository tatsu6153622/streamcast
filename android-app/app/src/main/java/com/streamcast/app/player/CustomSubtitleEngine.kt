package com.streamcast.app.player

import android.app.Activity
import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import com.streamcast.app.network.StreamCastApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.launch
import org.json.JSONObject

data class SubtitleCue(val startSec: Double, val endSec: Double, val text: String)

data class SubtitleTrackItem(
    val label: String,
    val lang: String,
    val filename: String,
    val url: String,
    var cues: List<SubtitleCue>? = null
)

data class SubtitleStyleConfig(
    var fontFamily: String = "gothic",
    var fontSize: Int = 100,
    var color: String = "#ffffff",
    var edgeStyle: String = "outline",
    var bgColor: String = "#000000",
    var bgOpacity: Int = 0,
    var bottomOffsetPct: Int = 8,
    var timingOffsetSec: Double = 0.0
) {
    fun toJson(): JSONObject = JSONObject()
        .put("fontFamily", fontFamily)
        .put("fontSize", fontSize)
        .put("color", color)
        .put("edgeStyle", edgeStyle)
        .put("bgColor", bgColor)
        .put("bgOpacity", bgOpacity)
        .put("bottomOffsetPct", bottomOffsetPct)
        .put("timingOffsetSec", timingOffsetSec)

    companion object {
        fun fromJson(o: JSONObject?): SubtitleStyleConfig {
            if (o == null) return SubtitleStyleConfig()
            return SubtitleStyleConfig(
                fontFamily = o.optString("fontFamily", "gothic"),
                fontSize = o.optInt("fontSize", 100).coerceIn(60, 200),
                color = o.optString("color", "#ffffff"),
                edgeStyle = o.optString("edgeStyle", "outline"),
                bgColor = o.optString("bgColor", "#000000"),
                bgOpacity = o.optInt("bgOpacity", 0).coerceIn(0, 100),
                bottomOffsetPct = o.optInt("bottomOffsetPct", 8).coerceIn(2, 86),
                timingOffsetSec = o.optDouble("timingOffsetSec", 0.0)
            )
        }
    }
}

/**
 * Web版・Windows版と完全共通仕様のフレーム同期カスタム字幕エンジン。
 * VTTパース・タイミング微調整・フォント/サイズ/色/縁取り/背景透明度/表示高さ・アカウント自動同期に対応。
 */
class CustomSubtitleEngine(
    private val context: Context,
    private val api: StreamCastApi
) {
    private val sp = context.getSharedPreferences("streamcast_sub_style", Context.MODE_PRIVATE)
    var style: SubtitleStyleConfig = loadLocal()
    val tracks: MutableList<SubtitleTrackItem> = mutableListOf()
    var activeIndex: Int = -1
    private var activeCues: List<SubtitleCue> = emptyList()
    private var lastRenderedText: String = "__init__"

    private fun loadLocal(): SubtitleStyleConfig {
        val raw = sp.getString("style_json", "") ?: ""
        return try {
            if (raw.startsWith("{")) SubtitleStyleConfig.fromJson(JSONObject(raw)) else SubtitleStyleConfig()
        } catch (_: Exception) { SubtitleStyleConfig() }
    }

    fun saveStyle(scope: CoroutineScope) {
        sp.edit().putString("style_json", style.toJson().toString()).apply()
        scope.launch {
            api.savePlayerSettings(JSONObject().put("subtitleStyle", style.toJson()))
        }
    }

    suspend fun syncFromServer() {
        val res = api.getPlayerSettings() ?: return
        val subObj = res.optJSONObject("settings")?.optJSONObject("subtitleStyle") ?: return
        style = SubtitleStyleConfig.fromJson(subObj)
        sp.edit().putString("style_json", style.toJson().toString()).apply()
    }

    fun setTracks(list: List<SubtitleTrackItem>) {
        tracks.clear()
        tracks.addAll(list)
        activeIndex = -1
        activeCues = emptyList()
        lastRenderedText = "__reset__"
    }

    suspend fun selectTrack(index: Int, headers: Map<String, String> = emptyMap()) {
        activeIndex = index
        activeCues = emptyList()
        lastRenderedText = "__reset__"
        val tr = tracks.getOrNull(index) ?: return
        if (tr.cues == null && tr.url.isNotBlank()) {
            val raw = if (tr.url.startsWith("file://")) {
                try {
                    val f = java.io.File(android.net.Uri.parse(tr.url).path ?: "")
                    if (f.exists()) f.readText() else null
                } catch (_: Exception) { null }
            } else {
                api.fetchTextUrl(tr.url, headers)
            }
            tr.cues = if (raw != null) parseVtt(raw) else emptyList()
        }
        activeCues = tr.cues ?: emptyList()
    }

    suspend fun translateActive(videoId: String, targetLang: String): Pair<Boolean, String> {
        val src = tracks.getOrNull(if (activeIndex >= 0) activeIndex else 0)
            ?: return false to "翻訳元の字幕がありません"
        val vtt = api.translateSubtitle(videoId, src.filename, targetLang)
            ?: return false to "字幕の自動翻訳に失敗しました"
        val label = when (targetLang) {
            "ja" -> "自動翻訳 (日本語)"
            "en" -> "自動翻訳 (EN)"
            "ko" -> "自動翻訳 (한국)"
            "zh-CN" -> "自動翻訳 (中文)"
            else -> "自動翻訳 ($targetLang)"
        }
        val item = SubtitleTrackItem(label, targetLang, "tr_${targetLang}_${src.filename}", "", parseVtt(vtt))
        tracks.add(item)
        activeIndex = tracks.lastIndex
        activeCues = item.cues ?: emptyList()
        lastRenderedText = "__reset__"
        return true to "$label を表示中"
    }

    fun renderAt(positionSec: Double, targetView: TextView, containerHeightPx: Int) {
        if (activeIndex < 0 || activeCues.isEmpty()) {
            if (targetView.visibility != View.GONE) {
                targetView.visibility = View.GONE
                targetView.text = ""
                lastRenderedText = ""
            }
            return
        }
        val t = positionSec + style.timingOffsetSec
        val lines = ArrayList<String>(2)
        for (c in activeCues) {
            if (t in c.startSec..c.endSec) lines.add(c.text)
            else if (c.startSec > t + 0.5) break
        }
        val joined = lines.joinToString("\n")
        if (joined == lastRenderedText) return
        lastRenderedText = joined
        if (joined.isBlank()) {
            targetView.visibility = View.GONE
            targetView.text = ""
            return
        }
        targetView.text = joined
        targetView.visibility = View.VISIBLE
        applyStyleToView(targetView, containerHeightPx, isPreview = false)
    }

    fun applyStyleToView(tv: TextView, containerHeightPx: Int, isPreview: Boolean = false) {
        val s = style
        val dm = context.resources.displayMetrics
        // Web版・Windows版・Android版で全画面サイズ共通の映像高さ比 (4.6%) に完全統一
        val stageH = if (isPreview) {
            (180f * dm.density)
        } else if (containerHeightPx > 0) {
            containerHeightPx.toFloat()
        } else {
            (220f * dm.density)
        }
        val stageW = if (isPreview) stageH * (16f / 9f) else {
            val parentW = (tv.parent as? View)?.width?.takeIf { it > 0 }?.toFloat() ?: dm.widthPixels.toFloat()
            parentW
        }
        val basePx = minOf(stageH * 0.046f, stageW * 0.068f).coerceAtLeast(10f * dm.density)
        val finalPx = basePx * (s.fontSize / 100f)
        tv.setTextSize(TypedValue.COMPLEX_UNIT_PX, finalPx)
        tv.typeface = when (s.fontFamily) {
            "mincho" -> Typeface.SERIF
            "mono" -> Typeface.MONOSPACE
            "bold" -> Typeface.create(Typeface.SANS_SERIF, Typeface.BOLD)
            else -> Typeface.SANS_SERIF
        }
        tv.setTextColor(safeColor(s.color, Color.WHITE))
        val strokeScale = (finalPx / 22f).coerceIn(0.6f, 2.2f)
        when (s.edgeStyle) {
            "none" -> tv.setShadowLayer(0f, 0f, 0f, Color.TRANSPARENT)
            "shadow" -> tv.setShadowLayer(4f * strokeScale, 0f, 1.5f * strokeScale, Color.BLACK)
            "heavy" -> tv.setShadowLayer(8f * strokeScale, 0f, 2.5f * strokeScale, Color.BLACK)
            else -> tv.setShadowLayer(5f * strokeScale, 0f, 1.2f * strokeScale, Color.BLACK)
        }
        if (s.bgOpacity > 0) {
            val baseBg = safeColor(s.bgColor, Color.BLACK)
            val alpha = ((s.bgOpacity.coerceIn(0, 100) * 255) / 100)
            val argb = Color.argb(alpha, Color.red(baseBg), Color.green(baseBg), Color.blue(baseBg))
            tv.background = GradientDrawable().apply {
                setColor(argb)
                cornerRadius = finalPx * 0.35f
            }
            val padH = (finalPx * 0.52f).toInt().coerceAtLeast(6)
            val padV = (finalPx * 0.18f).toInt().coerceAtLeast(2)
            tv.setPadding(padH, padV, padH, padV)
        } else {
            tv.background = null
            tv.setPadding((finalPx * 0.25f).toInt(), (finalPx * 0.08f).toInt(), (finalPx * 0.25f).toInt(), (finalPx * 0.08f).toInt())
        }

        if (!isPreview && containerHeightPx > 0) {
            val lp = tv.layoutParams as? FrameLayout.LayoutParams
            if (lp != null) {
                lp.gravity = Gravity.BOTTOM or Gravity.CENTER_HORIZONTAL
                lp.bottomMargin = ((containerHeightPx * s.bottomOffsetPct) / 100).coerceAtLeast(4)
                tv.layoutParams = lp
            }
        }
    }

    fun showStyleDialog(activity: Activity, scope: CoroutineScope, onUpdated: () -> Unit) {
        val d = activity.resources.displayMetrics.density
        val pad = (16 * d).toInt()
        val scroll = ScrollView(activity)
        val root = LinearLayout(activity).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(pad, pad, pad, pad)
        }

        val preview = TextView(activity).apply {
            text = "これは字幕のサンプルです。"
            gravity = Gravity.CENTER
            setPadding((10 * d).toInt(), (18 * d).toInt(), (10 * d).toInt(), (18 * d).toInt())
            setBackgroundColor(0xFF141E33.toInt())
        }
        root.addView(preview)

        fun refreshPreview() {
            applyStyleToView(preview, 0, isPreview = true)
            saveStyle(scope)
            lastRenderedText = "__style__"
            onUpdated()
        }

        fun addSectionLabel(txt: String) {
            root.addView(TextView(activity).apply {
                text = txt
                setTextColor(0xFF94A3B8.toInt())
                textSize = 12f
                setPadding(0, (12 * d).toInt(), 0, (4 * d).toInt())
            })
        }

        fun addRowButtons(items: List<Pair<String, () -> Unit>>) {
            val row = LinearLayout(activity).apply { orientation = LinearLayout.HORIZONTAL }
            items.forEach { (label, act) ->
                row.addView(Button(activity).apply {
                    text = label
                    textSize = 11f
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                        setMargins(3, 0, 3, 0)
                    }
                    setOnClickListener { act(); refreshPreview() }
                })
            }
            root.addView(row)
        }

        addSectionLabel("プリセット")
        addRowButtons(listOf(
            "標準フチ" to { style = SubtitleStyleConfig() },
            "映画・明朝" to { style = style.copy(fontFamily = "mincho", fontSize = 110, color = "#ffffff", edgeStyle = "shadow", bgOpacity = 0) },
            "黄文字" to { style = style.copy(fontFamily = "bold", fontSize = 115, color = "#fde047", edgeStyle = "outline", bgOpacity = 0) },
            "大・黒背景" to { style = style.copy(fontFamily = "gothic", fontSize = 135, color = "#ffffff", edgeStyle = "none", bgColor = "#000000", bgOpacity = 75) }
        ))

        addSectionLabel("フォント")
        addRowButtons(listOf(
            "ゴシック" to { style.fontFamily = "gothic" },
            "明朝" to { style.fontFamily = "mincho" },
            "極太" to { style.fontFamily = "bold" },
            "等幅" to { style.fontFamily = "mono" }
        ))

        addSectionLabel("文字色")
        addRowButtons(listOf(
            "白" to { style.color = "#ffffff" },
            "黄" to { style.color = "#fde047" },
            "水色" to { style.color = "#38bdf8" },
            "緑" to { style.color = "#4ade80" }
        ))

        val tvSize = TextView(activity).apply { text = "文字サイズ: ${style.fontSize}%"; setTextColor(Color.WHITE); textSize = 12f; setPadding(0, (10 * d).toInt(), 0, 0) }
        root.addView(tvSize)
        root.addView(SeekBar(activity).apply {
            max = 140
            progress = (style.fontSize - 60).coerceIn(0, 140)
            setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(sb: SeekBar?, p: Int, fromUser: Boolean) {
                    if (fromUser) { style.fontSize = 60 + p; tvSize.text = "文字サイズ: ${style.fontSize}%"; refreshPreview() }
                }
                override fun onStartTrackingTouch(sb: SeekBar?) {}
                override fun onStopTrackingTouch(sb: SeekBar?) {}
            })
        })

        val tvHeight = TextView(activity).apply { text = "表示高さ: 下 ${style.bottomOffsetPct}%"; setTextColor(Color.WHITE); textSize = 12f; setPadding(0, (8 * d).toInt(), 0, 0) }
        root.addView(tvHeight)
        root.addView(SeekBar(activity).apply {
            max = 84
            progress = (style.bottomOffsetPct - 2).coerceIn(0, 84)
            setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(sb: SeekBar?, p: Int, fromUser: Boolean) {
                    if (fromUser) { style.bottomOffsetPct = 2 + p; tvHeight.text = "表示高さ: 下 ${style.bottomOffsetPct}%"; refreshPreview() }
                }
                override fun onStartTrackingTouch(sb: SeekBar?) {}
                override fun onStopTrackingTouch(sb: SeekBar?) {}
            })
        })

        val tvBg = TextView(activity).apply { text = "背景透明度: ${style.bgOpacity}%"; setTextColor(Color.WHITE); textSize = 12f; setPadding(0, (8 * d).toInt(), 0, 0) }
        root.addView(tvBg)
        root.addView(SeekBar(activity).apply {
            max = 100
            progress = style.bgOpacity.coerceIn(0, 100)
            setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                override fun onProgressChanged(sb: SeekBar?, p: Int, fromUser: Boolean) {
                    if (fromUser) { style.bgOpacity = p; tvBg.text = "背景透明度: ${style.bgOpacity}%"; refreshPreview() }
                }
                override fun onStartTrackingTouch(sb: SeekBar?) {}
                override fun onStopTrackingTouch(sb: SeekBar?) {}
            })
        })

        val tvOffset = TextView(activity).apply { text = "タイミング微調整: ${String.format("%+.1f秒", style.timingOffsetSec)}"; setTextColor(Color.WHITE); textSize = 12f; setPadding(0, (10 * d).toInt(), 0, (4 * d).toInt()) }
        root.addView(tvOffset)
        addRowButtons(listOf(
            "-0.5s" to { style.timingOffsetSec = Math.round((style.timingOffsetSec - 0.5) * 10) / 10.0; tvOffset.text = "タイミング微調整: ${String.format("%+.1f秒", style.timingOffsetSec)}" },
            "-0.1s" to { style.timingOffsetSec = Math.round((style.timingOffsetSec - 0.1) * 10) / 10.0; tvOffset.text = "タイミング微調整: ${String.format("%+.1f秒", style.timingOffsetSec)}" },
            "0.0s" to { style.timingOffsetSec = 0.0; tvOffset.text = "タイミング微調整: +0.0秒" },
            "+0.1s" to { style.timingOffsetSec = Math.round((style.timingOffsetSec + 0.1) * 10) / 10.0; tvOffset.text = "タイミング微調整: ${String.format("%+.1f秒", style.timingOffsetSec)}" },
            "+0.5s" to { style.timingOffsetSec = Math.round((style.timingOffsetSec + 0.5) * 10) / 10.0; tvOffset.text = "タイミング微調整: ${String.format("%+.1f秒", style.timingOffsetSec)}" }
        ))

        applyStyleToView(preview, 0, isPreview = true)
        scroll.addView(root)
        AlertDialog.Builder(activity)
            .setTitle("字幕の見た目・位置・ズレ設定")
            .setView(scroll)
            .setPositiveButton("完了", null)
            .show()
    }

    private fun safeColor(hex: String, fallback: Int): Int = try { Color.parseColor(hex) } catch (_: Exception) { fallback }

    companion object {
        private fun parseTime(raw: String): Double {
            val s = raw.trim().replace(',', '.')
            val parts = s.split(':')
            return when (parts.size) {
                3 -> (parts[0].toDoubleOrNull() ?: 0.0) * 3600 + (parts[1].toDoubleOrNull() ?: 0.0) * 60 + (parts[2].toDoubleOrNull() ?: 0.0)
                2 -> (parts[0].toDoubleOrNull() ?: 0.0) * 60 + (parts[1].toDoubleOrNull() ?: 0.0)
                else -> s.toDoubleOrNull() ?: 0.0
            }
        }

        fun parseVtt(raw: String): List<SubtitleCue> {
            val clean = raw.removePrefix("\uFEFF").replace("\r\n", "\n")
            val blocks = clean.split(Regex("\n{2,}"))
            val cues = mutableListOf<SubtitleCue>()
            val tagRegex = Regex("<[^>]+>")
            for (blk in blocks) {
                val lines = blk.split('\n').map { it.trim() }.filter { it.isNotEmpty() }
                val idx = lines.indexOfFirst { it.contains("-->") }
                if (idx < 0) continue
                val parts = lines[idx].split("-->")
                if (parts.size < 2) continue
                val start = parseTime(parts[0])
                val end = parseTime(parts[1].trim().split(Regex("\\s+"))[0])
                if (end <= start) continue
                val txt = lines.drop(idx + 1).joinToString("\n").replace(tagRegex, "").trim()
                if (txt.isNotEmpty()) cues.add(SubtitleCue(start, end, txt))
            }
            return cues
        }
    }
}
