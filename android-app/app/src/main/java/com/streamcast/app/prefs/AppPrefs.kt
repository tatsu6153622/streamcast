package com.streamcast.app.prefs

import android.app.UiModeManager
import android.content.Context
import android.content.res.Configuration
import com.streamcast.app.BuildConfig
import java.util.UUID

class AppPrefs(private val context: Context) {
    private val sp = context.getSharedPreferences("streamcast_app_prefs", Context.MODE_PRIVATE)

    var serverUrl: String
        get() = (sp.getString("server_url", BuildConfig.DEFAULT_SERVER_URL) ?: BuildConfig.DEFAULT_SERVER_URL).trimEnd('/')
        set(value) { sp.edit().putString("server_url", value.trim().trimEnd('/')).apply() }

    /**
     * 実JWTのみを安全に永続化します。Web用のダミー値 ("cookie-session" 等) による誤上書きを拒否し、
     * 勝手にログアウトされる不具合を完全に防止します。
     */
    var authToken: String
        get() {
            val t = (sp.getString("auth_token", "") ?: "").trim()
            return if (isInvalidToken(t)) "" else t
        }
        set(value) {
            val cleaned = value.trim()
            if (cleaned.isEmpty()) {
                sp.edit().remove("auth_token").remove("cached_user_json").commit()
            } else if (!isInvalidToken(cleaned)) {
                sp.edit().putString("auth_token", cleaned).commit()
            }
        }

    var cachedUserJson: String
        get() = sp.getString("cached_user_json", "") ?: ""
        set(value) { sp.edit().putString("cached_user_json", value).apply() }

    var remoteTargetDeviceId: String
        get() = sp.getString("remote_target_device_id", "") ?: ""
        set(value) { sp.edit().putString("remote_target_device_id", value).apply() }

    var remoteGrantToken: String
        get() = sp.getString("remote_grant_token", "") ?: ""
        set(value) { sp.edit().putString("remote_grant_token", value).apply() }

    var cellularMaxQualityHeight: Int
        get() = sp.getInt("cellular_max_q", 480)
        set(value) { sp.edit().putInt("cellular_max_q", value).apply() }

    var wifiMaxQualityHeight: Int
        get() = sp.getInt("wifi_max_q", 0)
        set(value) { sp.edit().putInt("wifi_max_q", value).apply() }

    var offlineQuality: String
        get() = sp.getString("offline_q", "720p") ?: "720p"
        set(value) { sp.edit().putString("offline_q", value).apply() }

    var audioDownloadQuality: String
        get() = sp.getString("audio_dl_q", "opus_hi") ?: "opus_hi"
        set(value) { sp.edit().putString("audio_dl_q", value).apply() }

    var audioQualityWifi: String
        get() = sp.getString("audio_q_wifi", "auto") ?: "auto"
        set(value) { sp.edit().putString("audio_q_wifi", value).apply() }

    var audioQualityCellular: String
        get() = sp.getString("audio_q_cell", "saver") ?: "saver"
        set(value) { sp.edit().putString("audio_q_cell", value).apply() }

    var dspEnabled: Boolean
        get() = sp.getBoolean("dsp_enabled", true)
        set(value) { sp.edit().putBoolean("dsp_enabled", value).apply() }

    var dspPreset: String
        get() = sp.getString("dsp_preset", "flat") ?: "flat"
        set(value) { sp.edit().putString("dsp_preset", value).apply() }

    var dspBandsDb: FloatArray
        get() {
            val raw = sp.getString("dsp_bands_db", "") ?: ""
            val parts = raw.split(",").mapNotNull { it.trim().toFloatOrNull() }
            return if (parts.size == 10) parts.map { it.coerceIn(-12f, 12f) }.toFloatArray()
            else FloatArray(10) { 0f }
        }
        set(value) {
            val csv = (0 until 10).joinToString(",") { i ->
                String.format(java.util.Locale.US, "%.1f", value.getOrElse(i) { 0f }.coerceIn(-12f, 12f))
            }
            sp.edit().putString("dsp_bands_db", csv).apply()
        }

    var dspPreampDb: Float
        get() = sp.getFloat("dsp_preamp_db", 0f).coerceIn(-12f, 12f)
        set(value) { sp.edit().putFloat("dsp_preamp_db", value.coerceIn(-12f, 12f)).apply() }

    var dspBassBoost: Int
        get() = sp.getInt("dsp_bass_boost", 0).coerceIn(0, 1000)
        set(value) { sp.edit().putInt("dsp_bass_boost", value.coerceIn(0, 1000)).apply() }

    var dspClarity: Int
        get() = sp.getInt("dsp_clarity", 0).coerceIn(0, 100)
        set(value) { sp.edit().putInt("dsp_clarity", value.coerceIn(0, 100)).apply() }

    var dspSpatialMode: String
        get() = sp.getString("dsp_spatial_mode", "off") ?: "off"
        set(value) { sp.edit().putString("dsp_spatial_mode", value).apply() }

    var dspSpatialStrength: Int
        get() = sp.getInt("dsp_spatial_strength", 480).coerceIn(0, 1000)
        set(value) { sp.edit().putInt("dsp_spatial_strength", value.coerceIn(0, 1000)).apply() }

    var dspNightMode: Boolean
        get() = sp.getBoolean("dsp_night_mode", false)
        set(value) { sp.edit().putBoolean("dsp_night_mode", value).apply() }

    var wifiOnlyDownload: Boolean
        get() = sp.getBoolean("wifi_only_dl", true)
        set(value) { sp.edit().putBoolean("wifi_only_dl", value).apply() }

    var autoBackgroundAudio: Boolean
        get() = sp.getBoolean("auto_bg_audio", false)
        set(value) { sp.edit().putBoolean("auto_bg_audio", value).apply() }

    var defaultPlaybackSpeed: Float
        get() = sp.getFloat("default_speed", 1.0f)
        set(value) { sp.edit().putFloat("default_speed", value).apply() }

    var autoPlayNext: Boolean
        get() = sp.getBoolean("auto_play_next", true)
        set(value) { sp.edit().putBoolean("auto_play_next", value).apply() }

    var autoSkipIntro: Boolean
        get() = sp.getBoolean("auto_skip_intro", false)
        set(value) { sp.edit().putBoolean("auto_skip_intro", value).apply() }

    var defaultSubtitlesEnabled: Boolean
        get() = sp.getBoolean("default_subtitles", true)
        set(value) { sp.edit().putBoolean("default_subtitles", value).apply() }

    var seekIncrementSec: Int
        get() = sp.getInt("seek_increment_sec", 10)
        set(value) { sp.edit().putInt("seek_increment_sec", value).apply() }

    var pipEnabled: Boolean
        get() = sp.getBoolean("pip_enabled", true)
        set(value) { sp.edit().putBoolean("pip_enabled", value).apply() }

    var lowBandwidthFastStart: Boolean
        get() = sp.getBoolean("low_bw_fast_start", true)
        set(value) { sp.edit().putBoolean("low_bw_fast_start", value).apply() }

    var notifySoundEnabled: Boolean
        get() = sp.getBoolean("notify_sound_enabled", true)
        set(value) { sp.edit().putBoolean("notify_sound_enabled", value).apply() }

    var activeProfileId: Int
        get() = sp.getInt("active_profile_id", 0)
        set(value) { sp.edit().putInt("active_profile_id", value).apply() }

    var activeProfileName: String
        get() = sp.getString("active_profile_name", "") ?: ""
        set(value) { sp.edit().putString("active_profile_name", value).apply() }

    var biometricCredentialId: String
        get() = sp.getString("biometric_cred_id", "") ?: ""
        set(value) { sp.edit().putString("biometric_cred_id", value.trim()).apply() }

    var biometricUsername: String
        get() = sp.getString("biometric_username", "") ?: ""
        set(value) { sp.edit().putString("biometric_username", value.trim()).apply() }

    fun saveLocalProgress(videoId: String, posSec: Double, durSec: Double) {
        if (videoId.isBlank() || posSec < 2.0) return
        try {
            val raw = sp.getString("local_progress_map", "{}") ?: "{}"
            val obj = org.json.JSONObject(raw)
            obj.put(
                videoId,
                org.json.JSONObject()
                    .put("pos", posSec)
                    .put("dur", durSec)
                    .put("ts", System.currentTimeMillis())
            )
            // 最大200件に制限
            if (obj.length() > 200) {
                val keys = mutableListOf<Pair<String, Long>>()
                val it = obj.keys()
                while (it.hasNext()) {
                    val k = it.next()
                    keys.add(k to (obj.optJSONObject(k)?.optLong("ts", 0L) ?: 0L))
                }
                keys.sortedBy { it.second }.take(obj.length() - 200).forEach { obj.remove(it.first) }
            }
            sp.edit().putString("local_progress_map", obj.toString()).apply()
        } catch (_: Exception) {}
    }

    fun getLocalProgressMap(): Map<String, Pair<Double, Double>> {
        val out = mutableMapOf<String, Pair<Double, Double>>()
        try {
            val raw = sp.getString("local_progress_map", "{}") ?: "{}"
            val obj = org.json.JSONObject(raw)
            val it = obj.keys()
            while (it.hasNext()) {
                val k = it.next()
                val e = obj.optJSONObject(k) ?: continue
                out[k] = e.optDouble("pos", 0.0) to e.optDouble("dur", 0.0)
            }
        } catch (_: Exception) {}
        return out
    }

    fun clearSession() {
        sp.edit()
            .remove("auth_token")
            .remove("cached_user_json")
            .remove("active_profile_id")
            .remove("active_profile_name")
            .commit()
    }

    fun getOrCreateDeviceId(prefix: String = "android"): String {
        val key = "device_id_$prefix"
        val existing = sp.getString(key, null)
        if (!existing.isNullOrBlank()) return existing
        val created = "${prefix}_${UUID.randomUUID().toString().replace("-", "").take(12)}"
        sp.edit().putString(key, created).apply()
        return created
    }

    fun isTvDevice(): Boolean {
        val uiModeManager = context.getSystemService(Context.UI_MODE_SERVICE) as? UiModeManager
        return uiModeManager?.currentModeType == Configuration.UI_MODE_TYPE_TELEVISION
    }

    fun isTablet(): Boolean {
        return !isTvDevice() && context.resources.configuration.smallestScreenWidthDp >= 600
    }

    private fun isInvalidToken(t: String): Boolean {
        return t.isBlank() || t == "cookie-session" || t == "cookie" || t == "null" || t == "undefined"
    }
}
