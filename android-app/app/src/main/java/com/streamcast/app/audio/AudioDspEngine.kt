package com.streamcast.app.audio

import android.content.Context
import android.graphics.Typeface
import android.media.AudioManager
import android.media.audiofx.BassBoost
import android.media.audiofx.DynamicsProcessing
import android.media.audiofx.Equalizer
import android.media.audiofx.LoudnessEnhancer
import android.media.audiofx.Virtualizer
import android.os.Build
import android.view.Gravity
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.SeekBar
import android.widget.TextView
import androidx.appcompat.app.AlertDialog
import com.google.android.material.switchmaterial.SwitchMaterial
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.prefs.AppPrefs
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject
import java.util.concurrent.CopyOnWriteArraySet
import kotlin.math.abs

/**
 * StreamCast Android Audiophile DSP Engine
 * - API 28+: DynamicsProcessing (10-band precision EQ + Pre-Gain + Limiter/Night Compressor)
 * - Fallback: Hardware Equalizer + BassBoost + Virtualizer + LoudnessEnhancer
 * - API 32+: Android Spatializer availability/status detection
 */
class AudioDspEngine(private val context: Context, private val prefs: AppPrefs) {

    private var sessionId: Int = 0
    private var dynamics: DynamicsProcessing? = null
    private var equalizer: Equalizer? = null
    private var bassBoost: BassBoost? = null
    private var virtualizer: Virtualizer? = null
    private var loudness: LoudnessEnhancer? = null

    private val changeListener: () -> Unit = { applyCurrentSettings() }

    fun attach(audioSessionId: Int) {
        if (audioSessionId <= 0) return
        if (audioSessionId == sessionId && (dynamics != null || equalizer != null)) {
            applyCurrentSettings()
            return
        }
        release()
        sessionId = audioSessionId
        listeners.add(changeListener)

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            try {
                val cfg = DynamicsProcessing.Config.Builder(
                    DynamicsProcessing.VARIANT_FAVOR_FREQUENCY_RESOLUTION,
                    2,
                    true, 10,
                    true, 3,
                    false, 0,
                    true
                ).build()
                dynamics = DynamicsProcessing(0, audioSessionId, cfg).apply { enabled = true }
            } catch (_: Exception) {
                dynamics = null
            }
        }

        if (dynamics == null) {
            try {
                equalizer = Equalizer(0, audioSessionId).apply { enabled = true }
            } catch (_: Exception) {
                equalizer = null
            }
        }

        try {
            bassBoost = BassBoost(0, audioSessionId)
        } catch (_: Exception) {
            bassBoost = null
        }

        try {
            @Suppress("DEPRECATION")
            virtualizer = Virtualizer(0, audioSessionId)
        } catch (_: Exception) {
            virtualizer = null
        }

        try {
            loudness = LoudnessEnhancer(audioSessionId)
        } catch (_: Exception) {
            loudness = null
        }

        applyCurrentSettings()
    }

    fun applyCurrentSettings() {
        val on = prefs.dspEnabled
        val bands = prefs.dspBandsDb
        val preamp = prefs.dspPreampDb
        val bassStrength = prefs.dspBassBoost
        val clarity = prefs.dspClarity
        val spatialMode = prefs.dspSpatialMode
        val spatialStrength = prefs.dspSpatialStrength
        val night = prefs.dspNightMode

        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.P) {
            dynamics?.let { dp ->
                try {
                    dp.enabled = on
                    if (on) {
                        val maxBoost = bands.maxOrNull()?.coerceAtLeast(0f) ?: 0f
                        val headroom = if (maxBoost > 2f) -((maxBoost - 2f) * 0.4f).coerceAtMost(5f) else 0f
                        val totalPre = (preamp + headroom + if (night) 3.0f else 0f).coerceIn(-12f, 12f)
                        dp.setInputGainAllChannelsTo(totalPre)

                        val eq = DynamicsProcessing.Eq(true, true, 10)
                        for (i in 0 until 10) {
                            var g = bands.getOrElse(i) { 0f }
                            if (i == 6 || i == 7) g += (clarity / 100f) * 3.2f
                            if (i == 8 || i == 9) g += (clarity / 100f) * 3.8f
                            if (spatialMode == "cinema" && (i <= 1 || i >= 8)) g += 1.2f
                            if (spatialMode == "hall" && (i == 2 || i == 7)) g += 1.0f
                            val b = DynamicsProcessing.EqBand(true, EQ_FREQS_HZ[i].toFloat(), g.coerceIn(-12f, 12f))
                            eq.setBand(i, b)
                        }
                        dp.setPreEqAllChannelsTo(eq)

                        val mbc = DynamicsProcessing.Mbc(true, night, 3)
                        val cutoffs = floatArrayOf(250f, 3000f, 20000f)
                        for (i in 0 until 3) {
                            val mb = DynamicsProcessing.MbcBand(
                                night,
                                cutoffs[i],
                                8f, 160f,
                                4.0f, -22f, 10f,
                                -70f, 1.0f, 0f,
                                if (i == 1) 2.5f else 1.5f
                            )
                            mbc.setBand(i, mb)
                        }
                        dp.setMbcAllChannelsTo(mbc)

                        val lim = DynamicsProcessing.Limiter(true, true, 0, 2f, 60f, 10f, -1.0f, 0f)
                        dp.setLimiterAllChannelsTo(lim)
                    }
                } catch (_: Exception) {}
            }
        }

        equalizer?.let { eq ->
            try {
                eq.enabled = on
                if (on) {
                    val range = eq.bandLevelRange
                    val minMb = range[0].toInt()
                    val maxMb = range[1].toInt()
                    val numBands = eq.numberOfBands.toInt()
                    for (b in 0 until numBands) {
                        val centerHz = (eq.getCenterFreq(b.toShort()) / 1000).coerceAtLeast(20)
                        val nearestIdx = EQ_FREQS_HZ.indices.minByOrNull { abs(EQ_FREQS_HZ[it] - centerHz) } ?: 0
                        var g = bands.getOrElse(nearestIdx) { 0f }
                        if (centerHz >= 2000) g += (clarity / 100f) * 3.0f
                        val targetMb = (g * 100f).toInt().coerceIn(minMb, maxMb)
                        eq.setBandLevel(b.toShort(), targetMb.toShort())
                    }
                }
            } catch (_: Exception) {}
        }

        bassBoost?.let { bb ->
            try {
                val active = on && bassStrength > 0 && bb.strengthSupported
                bb.enabled = active
                if (active) bb.setStrength(bassStrength.coerceIn(0, 1000).toShort())
            } catch (_: Exception) {}
        }

        virtualizer?.let { vz ->
            try {
                val spatialOn = on && spatialMode != "off" && spatialStrength > 0
                val modeScale = when (spatialMode) {
                    "cinema" -> 1.0f
                    "hall" -> 0.92f
                    "headphone" -> 0.72f
                    "studio" -> 0.50f
                    else -> 0f
                }
                val finalStr = (spatialStrength * modeScale).toInt().coerceIn(0, 1000)
                vz.enabled = spatialOn && finalStr > 0
                if (spatialOn && finalStr > 0 && vz.strengthSupported) {
                    vz.setStrength(finalStr.toShort())
                }
            } catch (_: Exception) {}
        }

        loudness?.let { le ->
            try {
                val boostMb = if (!on) 0 else {
                    val clarMb = (clarity * 2).coerceIn(0, 220)
                    val nightMb = if (night && dynamics == null) 350 else 0
                    (clarMb + nightMb).coerceIn(0, 600)
                }
                le.enabled = boostMb > 0
                if (boostMb > 0) le.setTargetGain(boostMb)
            } catch (_: Exception) {}
        }
    }

    fun release() {
        listeners.remove(changeListener)
        try { dynamics?.release() } catch (_: Exception) {}
        try { equalizer?.release() } catch (_: Exception) {}
        try { bassBoost?.release() } catch (_: Exception) {}
        try { virtualizer?.release() } catch (_: Exception) {}
        try { loudness?.release() } catch (_: Exception) {}
        dynamics = null
        equalizer = null
        bassBoost = null
        virtualizer = null
        loudness = null
        sessionId = 0
    }

    data class PresetDef(
        val id: String,
        val label: String,
        val bands: FloatArray,
        val spatialMode: String,
        val bassBoost: Int,
        val clarity: Int,
        val nightMode: Boolean
    )

    companion object {
        val EQ_FREQS_HZ = intArrayOf(32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000)
        val EQ_LABELS = arrayOf("32Hz", "64Hz", "125Hz", "250Hz", "500Hz", "1kHz", "2kHz", "4kHz", "8kHz", "16kHz")

        val PRESETS = listOf(
            PresetDef("flat", "フラット", floatArrayOf(0f, 0f, 0f, 0f, 0f, 0f, 0f, 0f, 0f, 0f), "off", 0, 0, false),
            PresetDef("hires", "ハイレゾ原音", floatArrayOf(1f, 1.5f, 0.5f, 0f, 0f, 0.5f, 1f, 2f, 2.5f, 3f), "studio", 100, 25, false),
            PresetDef("vocal", "クリアボーカル", floatArrayOf(-2f, -1f, 0f, 1.5f, 3f, 4f, 3.5f, 2f, 1f, 0.5f), "off", 0, 40, false),
            PresetDef("bass", "ディープベース", floatArrayOf(5.5f, 5f, 3.5f, 1.5f, 0f, 0f, 0.5f, 1.5f, 2f, 1.5f), "headphone", 620, 15, false),
            PresetDef("cinema", "シネマ空間", floatArrayOf(3.5f, 3f, 1.5f, 0f, 0.5f, 1.5f, 2.5f, 2f, 2.5f, 3f), "cinema", 400, 25, false),
            PresetDef("live", "ライブ", floatArrayOf(2.5f, 2f, 1f, -0.5f, 0.5f, 1.5f, 2.5f, 3f, 3.5f, 2.5f), "hall", 250, 20, false),
            PresetDef("night", "ナイトモード", floatArrayOf(-3.5f, -2.5f, 0f, 1.5f, 2.5f, 3f, 2f, 0.5f, -1f, -2f), "off", 0, 20, true)
        )

        val SPATIAL_MODES = listOf(
            "off" to "オフ",
            "headphone" to "ヘッドホン空間",
            "cinema" to "シネマ",
            "hall" to "ホール",
            "studio" to "スタジオ"
        )

        val AUDIO_QUALITIES = listOf(
            "auto" to "自動",
            "atmos" to "Dolby Atmos / E-AC-3",
            "lossless" to "ロスレス FLAC",
            "opus_hi" to "高音質 Opus 256k",
            "aac_hi" to "高音質 AAC 320k",
            "standard" to "標準 AAC 192k",
            "saver" to "低速回線・節約 Opus 96k"
        )

        private val listeners = CopyOnWriteArraySet<() -> Unit>()
        private val syncScope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
        private var pushJob: Job? = null

        fun notifyChanged() {
            listeners.forEach { try { it() } catch (_: Exception) {} }
        }

        fun toJson(prefs: AppPrefs): JSONObject {
            val bandsArr = JSONArray()
            for (v in prefs.dspBandsDb) bandsArr.put(v.toDouble())
            return JSONObject().apply {
                put("enabled", prefs.dspEnabled)
                put("preset", prefs.dspPreset)
                put("preampDb", prefs.dspPreampDb.toDouble())
                put("bands", bandsArr)
                put("bassBoost", (prefs.dspBassBoost / 10).coerceIn(0, 100))
                put("clarity", prefs.dspClarity.coerceIn(0, 100))
                put("spatialMode", prefs.dspSpatialMode)
                put("spatialMix", (prefs.dspSpatialStrength / 10).coerceIn(0, 100))
                put("nightMode", prefs.dspNightMode)
                put("audioQuality", prefs.audioQualityWifi)
                put("audioQualityWifi", prefs.audioQualityWifi)
                put("audioQualityCellular", prefs.audioQualityCellular)
                put("audioDownloadQuality", prefs.audioDownloadQuality)
                put("updatedAt", System.currentTimeMillis())
            }
        }

        fun applyFromJson(prefs: AppPrefs, obj: JSONObject?) {
            if (obj == null) return
            if (obj.has("enabled")) prefs.dspEnabled = obj.optBoolean("enabled", prefs.dspEnabled)
            val preset = obj.optString("preset", "")
            if (preset.isNotBlank()) prefs.dspPreset = preset
            if (obj.has("preampDb")) prefs.dspPreampDb = obj.optDouble("preampDb", prefs.dspPreampDb.toDouble()).toFloat()
            val ba = obj.optJSONArray("bands")
            if (ba != null && ba.length() == 10) {
                val arr = FloatArray(10) { i -> ba.optDouble(i, 0.0).toFloat().coerceIn(-12f, 12f) }
                prefs.dspBandsDb = arr
            }
            if (obj.has("bassBoost")) prefs.dspBassBoost = (obj.optInt("bassBoost", 0).coerceIn(0, 100) * 10)
            if (obj.has("clarity")) prefs.dspClarity = obj.optInt("clarity", 0).coerceIn(0, 100)
            val spm = obj.optString("spatialMode", "")
            if (spm in listOf("off", "headphone", "cinema", "hall", "studio")) prefs.dspSpatialMode = spm
            if (obj.has("spatialMix")) prefs.dspSpatialStrength = (obj.optInt("spatialMix", 48).coerceIn(0, 100) * 10)
            if (obj.has("nightMode")) prefs.dspNightMode = obj.optBoolean("nightMode", prefs.dspNightMode)
            val aqWifi = obj.optString("audioQualityWifi", obj.optString("audioQuality", ""))
            if (aqWifi.isNotBlank()) prefs.audioQualityWifi = aqWifi
            val aqCell = obj.optString("audioQualityCellular", "")
            if (aqCell.isNotBlank()) prefs.audioQualityCellular = aqCell
            val aqDl = obj.optString("audioDownloadQuality", "")
            if (aqDl.isNotBlank()) prefs.audioDownloadQuality = aqDl
            notifyChanged()
        }

        fun syncFromServerAsync(api: StreamCastApi, prefs: AppPrefs) {
            if (prefs.authToken.isBlank()) return
            syncScope.launch {
                try {
                    val res = api.getPlayerSettings() ?: return@launch
                    val settings = res.optJSONObject("settings") ?: return@launch
                    val audioDsp = settings.optJSONObject("audioDsp") ?: return@launch
                    applyFromJson(prefs, audioDsp)
                } catch (_: Exception) {}
            }
        }

        fun pushToServerDebounced(prefs: AppPrefs) {
            if (prefs.authToken.isBlank()) return
            pushJob?.cancel()
            pushJob = syncScope.launch {
                delay(550L)
                try {
                    val api = StreamCastApi(prefs)
                    val payload = JSONObject().put("audioDsp", toJson(prefs))
                    api.savePlayerSettings(payload)
                } catch (_: Exception) {}
            }
        }

        fun getSpatializerSummary(context: Context): String {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S_V2) {
                try {
                    val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
                    val sp = am?.spatializer
                    if (sp != null && sp.isAvailable) {
                        val ht = if (sp.isHeadTrackerAvailable) " · ヘッドトラッキング対応" else ""
                        return if (sp.isEnabled) "OS空間オーディオ有効$ht" else "OS空間オーディオ対応$ht"
                    }
                } catch (_: Exception) {}
            }
            return "アプリ内蔵 空間DSP"
        }

        fun isSpatializerReady(context: Context): Boolean {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S_V2) {
                try {
                    val am = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
                    val sp = am?.spatializer
                    return sp != null && sp.isAvailable && sp.isEnabled
                } catch (_: Exception) {}
            }
            return false
        }

        fun applyPreset(prefs: AppPrefs, presetId: String) {
            val p = PRESETS.firstOrNull { it.id == presetId } ?: return
            prefs.dspEnabled = true
            prefs.dspPreset = p.id
            prefs.dspBandsDb = p.bands.copyOf()
            prefs.dspSpatialMode = p.spatialMode
            prefs.dspBassBoost = p.bassBoost
            prefs.dspClarity = p.clarity
            prefs.dspNightMode = p.nightMode
            notifyChanged()
        }

        fun showSettingsDialog(
            context: Context,
            prefs: AppPrefs,
            currentSpec: String = "",
            onQualityChanged: ((String) -> Unit)? = null
        ) {
            val dp = context.resources.displayMetrics.density
            fun d(v: Int) = (v * dp).toInt()

            val root = LinearLayout(context).apply {
                orientation = LinearLayout.VERTICAL
                setPadding(d(18), d(12), d(18), d(12))
            }

            fun sectionHeader(text: String) = TextView(context).apply {
                this.text = text
                setTextColor(0xFF38BDF8.toInt())
                textSize = 12f
                setTypeface(null, Typeface.BOLD)
                setPadding(0, d(12), 0, d(6))
            }

            if (currentSpec.isNotBlank()) {
                root.addView(TextView(context).apply {
                    text = "$currentSpec · ${getSpatializerSummary(context)}"
                    setTextColor(0xFFCBD5E1.toInt())
                    textSize = 12f
                    setPadding(0, 0, 0, d(6))
                })
            } else {
                root.addView(TextView(context).apply {
                    text = getSpatializerSummary(context)
                    setTextColor(0xFF94A3B8.toInt())
                    textSize = 12f
                    setPadding(0, 0, 0, d(6))
                })
            }

            val swEnabled = SwitchMaterial(context).apply {
                text = "イコライザー・空間オーディオを有効にする"
                isChecked = prefs.dspEnabled
                setOnCheckedChangeListener { _, checked ->
                    prefs.dspEnabled = checked
                    notifyChanged()
                    pushToServerDebounced(prefs)
                }
            }
            root.addView(swEnabled)

            // 1. 配信音質 (Wi-Fi / モバイル)
            root.addView(sectionHeader("配信音質・コーデック (Wi-Fi)"))
            val wifiQualBtn = Button(context).apply {
                val cur = AUDIO_QUALITIES.firstOrNull { it.first == prefs.audioQualityWifi }?.second ?: "自動"
                text = "Wi-Fi音質: $cur"
                setOnClickListener {
                    val labels = AUDIO_QUALITIES.map { it.second }.toTypedArray()
                    val selIdx = AUDIO_QUALITIES.indexOfFirst { it.first == prefs.audioQualityWifi }.coerceAtLeast(0)
                    AlertDialog.Builder(context)
                        .setTitle("Wi-Fi 配信音質")
                        .setSingleChoiceItems(labels, selIdx) { dlg, which ->
                            val picked = AUDIO_QUALITIES[which]
                            prefs.audioQualityWifi = picked.first
                            text = "Wi-Fi音質: ${picked.second}"
                            pushToServerDebounced(prefs)
                            onQualityChanged?.invoke(picked.first)
                            dlg.dismiss()
                        }
                        .show()
                }
            }
            root.addView(wifiQualBtn)

            val cellQualBtn = Button(context).apply {
                val cur = AUDIO_QUALITIES.firstOrNull { it.first == prefs.audioQualityCellular }?.second ?: "低速回線・節約 Opus 96k"
                text = "モバイル回線音質: $cur"
                setOnClickListener {
                    val labels = AUDIO_QUALITIES.map { it.second }.toTypedArray()
                    val selIdx = AUDIO_QUALITIES.indexOfFirst { it.first == prefs.audioQualityCellular }.coerceAtLeast(0)
                    AlertDialog.Builder(context)
                        .setTitle("モバイル回線 配信音質")
                        .setSingleChoiceItems(labels, selIdx) { dlg, which ->
                            val picked = AUDIO_QUALITIES[which]
                            prefs.audioQualityCellular = picked.first
                            text = "モバイル回線音質: ${picked.second}"
                            pushToServerDebounced(prefs)
                            onQualityChanged?.invoke(picked.first)
                            dlg.dismiss()
                        }
                        .show()
                }
            }
            root.addView(cellQualBtn)

            // 2. 空間オーディオ
            root.addView(sectionHeader("空間オーディオ"))
            val spatialBtn = Button(context).apply {
                val cur = SPATIAL_MODES.firstOrNull { it.first == prefs.dspSpatialMode }?.second ?: "オフ"
                text = "空間モード: $cur"
                setOnClickListener {
                    val labels = SPATIAL_MODES.map { it.second }.toTypedArray()
                    val idx = SPATIAL_MODES.indexOfFirst { it.first == prefs.dspSpatialMode }.coerceAtLeast(0)
                    AlertDialog.Builder(context)
                        .setTitle("空間オーディオモード")
                        .setSingleChoiceItems(labels, idx) { dlg, which ->
                            val picked = SPATIAL_MODES[which]
                            prefs.dspSpatialMode = picked.first
                            prefs.dspPreset = "custom"
                            text = "空間モード: ${picked.second}"
                            notifyChanged()
                            pushToServerDebounced(prefs)
                            dlg.dismiss()
                        }
                        .show()
                }
            }
            root.addView(spatialBtn)

            fun addSlider(label: String, max: Int, initial: Int, formatVal: (Int) -> String, onChange: (Int) -> Unit): Pair<SeekBar, TextView> {
                val row = LinearLayout(context).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    setPadding(0, d(6), 0, 0)
                }
                val tvL = TextView(context).apply {
                    text = label
                    textSize = 12f
                    layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                }
                val tvV = TextView(context).apply {
                    text = formatVal(initial)
                    textSize = 12f
                    setTextColor(0xFF38BDF8.toInt())
                }
                row.addView(tvL)
                row.addView(tvV)
                root.addView(row)
                val sb = SeekBar(context).apply {
                    this.max = max
                    progress = initial.coerceIn(0, max)
                    setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
                        override fun onProgressChanged(s: SeekBar?, p: Int, fromUser: Boolean) {
                            tvV.text = formatVal(p)
                            if (fromUser) onChange(p)
                        }
                        override fun onStartTrackingTouch(s: SeekBar?) {}
                        override fun onStopTrackingTouch(s: SeekBar?) {}
                    })
                }
                root.addView(sb)
                return sb to tvV
            }

            val (sbSpatial, tvSpatialVal) = addSlider("空間の広がり", 100, prefs.dspSpatialStrength / 10, { "$it%" }) { p ->
                prefs.dspSpatialStrength = p * 10
                notifyChanged()
                pushToServerDebounced(prefs)
            }
            val (sbBass, tvBassVal) = addSlider("低音ブースト", 100, prefs.dspBassBoost / 10, { "$it%" }) { p ->
                prefs.dspBassBoost = p * 10
                prefs.dspPreset = "custom"
                notifyChanged()
                pushToServerDebounced(prefs)
            }
            val (sbClarity, tvClarityVal) = addSlider("クリア・解像感", 100, prefs.dspClarity, { "$it%" }) { p ->
                prefs.dspClarity = p
                prefs.dspPreset = "custom"
                notifyChanged()
                pushToServerDebounced(prefs)
            }
            val (sbPreamp, tvPreampVal) = addSlider("プリアンプ", 48, ((prefs.dspPreampDb + 12f) * 2f).toInt(), { p ->
                val db = (p / 2f) - 12f
                String.format(java.util.Locale.US, "%+.1f dB", db)
            }) { p ->
                prefs.dspPreampDb = (p / 2f) - 12f
                notifyChanged()
                pushToServerDebounced(prefs)
            }

            val swNight = SwitchMaterial(context).apply {
                text = "ナイトモード"
                isChecked = prefs.dspNightMode
                setOnCheckedChangeListener { _, checked ->
                    prefs.dspNightMode = checked
                    notifyChanged()
                    pushToServerDebounced(prefs)
                }
            }
            root.addView(swNight)

            // 3. 10バンド イコライザー + プリセット
            root.addView(sectionHeader("10バンド イコライザー"))
            val bandSliders = mutableListOf<Pair<SeekBar, TextView>>()
            val presetBtn = Button(context).apply {
                val cur = PRESETS.firstOrNull { it.id == prefs.dspPreset }?.label ?: "カスタム"
                text = "プリセット: $cur"
                setOnClickListener {
                    val labels = PRESETS.map { it.label }.toTypedArray()
                    val idx = PRESETS.indexOfFirst { it.id == prefs.dspPreset }.coerceAtLeast(0)
                    AlertDialog.Builder(context)
                        .setTitle("イコライザー プリセット")
                        .setSingleChoiceItems(labels, idx) { dlg, which ->
                            val p = PRESETS[which]
                            applyPreset(prefs, p.id)
                            pushToServerDebounced(prefs)
                            text = "プリセット: ${p.label}"
                            spatialBtn.text = "空間モード: ${SPATIAL_MODES.firstOrNull { it.first == p.spatialMode }?.second ?: "オフ"}"
                            sbBass.progress = p.bassBoost / 10
                            tvBassVal.text = "${p.bassBoost / 10}%"
                            sbClarity.progress = p.clarity
                            tvClarityVal.text = "${p.clarity}%"
                            swNight.isChecked = p.nightMode
                            for (i in 0 until 10) {
                                val db = p.bands[i]
                                bandSliders[i].first.progress = ((db + 12f) * 2f).toInt()
                                bandSliders[i].second.text = String.format(java.util.Locale.US, "%+.1f dB", db)
                            }
                            dlg.dismiss()
                        }
                        .show()
                }
            }
            root.addView(presetBtn)

            val curBands = prefs.dspBandsDb
            for (i in 0 until 10) {
                val initP = ((curBands[i] + 12f) * 2f).toInt()
                val pair = addSlider(EQ_LABELS[i], 48, initP, { p ->
                    val db = (p / 2f) - 12f
                    String.format(java.util.Locale.US, "%+.1f dB", db)
                }) { p ->
                    val next = prefs.dspBandsDb
                    next[i] = (p / 2f) - 12f
                    prefs.dspBandsDb = next
                    prefs.dspPreset = "custom"
                    presetBtn.text = "プリセット: カスタム"
                    notifyChanged()
                    pushToServerDebounced(prefs)
                }
                bandSliders.add(pair)
            }

            val scroll = ScrollView(context).apply { addView(root) }
            AlertDialog.Builder(context)
                .setTitle("サウンド・空間オーディオ")
                .setView(scroll)
                .setNeutralButton("リセット") { _, _ ->
                    applyPreset(prefs, "flat")
                    prefs.dspPreampDb = 0f
                    prefs.dspSpatialStrength = 480
                    notifyChanged()
                    pushToServerDebounced(prefs)
                }
                .setPositiveButton("閉じる", null)
                .show()
        }
    }
}
