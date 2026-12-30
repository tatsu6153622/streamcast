package com.streamcast.app.audio

import android.content.Context
import android.media.AudioAttributes
import android.media.AudioFormat
import android.media.AudioManager
import android.media.AudioTrack
import android.media.RingtoneManager
import android.os.Build
import android.os.VibrationEffect
import android.os.Vibrator
import android.os.VibratorManager
import com.streamcast.app.prefs.AppPrefs
import java.util.concurrent.Executors
import kotlin.math.PI
import kotlin.math.exp
import kotlin.math.sin

/**
 * Watch Party 招待・自動参加・フレンド申請・チャット受信用の合成チャイム再生エンジン。
 * 外部音源ファイル不要で軽量に心地よい通知音を再生し、マナーモード設定も尊重する。
 */
object NotificationSoundPlayer {

    enum class SoundKind {
        INVITE,   // Watch Party 招待 (C5 -> E5 -> G5 -> C6)
        JOIN,     // 自動参加 / 承諾 / フレンド成立 / ホスト昇格 (E5 -> B5)
        FRIEND,   // フレンド申請着信 (G5 -> C6)
        SUBTLE,   // 控えめ通知 (辞退など)
        CHAT      // Watch Party チャット着信 (軽い単音・1.5秒スロットリング)
    }

    private data class Note(val freqHz: Double, val startSec: Double, val durSec: Double, val amp: Double, val harmonic: Boolean = false)

    private const val SAMPLE_RATE = 24000
    private val executor = Executors.newSingleThreadExecutor { r ->
        Thread(r, "sc-notify-sound").apply { isDaemon = true }
    }

    @Volatile
    private var appContext: Context? = null

    @Volatile
    private var lastChatPlayedAt: Long = 0L

    fun init(context: Context) {
        appContext = context.applicationContext
    }

    fun play(kind: SoundKind, force: Boolean = false, context: Context? = null) {
        val ctx = context?.applicationContext ?: appContext ?: return
        val prefs = AppPrefs(ctx)
        if (!force && !prefs.notifySoundEnabled) return

        val now = System.currentTimeMillis()
        if (kind == SoundKind.CHAT) {
            if (now - lastChatPlayedAt < 1500L) return
            lastChatPlayedAt = now
        }

        val am = ctx.getSystemService(Context.AUDIO_SERVICE) as? AudioManager
        val ringerMode = am?.ringerMode ?: AudioManager.RINGER_MODE_NORMAL

        if (kind == SoundKind.INVITE || kind == SoundKind.FRIEND) {
            if (ringerMode != AudioManager.RINGER_MODE_SILENT) {
                vibrateGentle(ctx, kind == SoundKind.INVITE)
            }
        }

        if (!force && ringerMode != AudioManager.RINGER_MODE_NORMAL) {
            return
        }

        executor.execute {
            val ok = playSynthPcm(kind)
            if (!ok && (kind == SoundKind.INVITE || kind == SoundKind.FRIEND)) {
                playFallbackNotificationTone(ctx)
            }
        }
    }

    private fun vibrateGentle(ctx: Context, doublePulse: Boolean) {
        try {
            val vibrator = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                (ctx.getSystemService(Context.VIBRATOR_MANAGER_SERVICE) as? VibratorManager)?.defaultVibrator
            } else {
                @Suppress("DEPRECATION")
                ctx.getSystemService(Context.VIBRATOR_SERVICE) as? Vibrator
            } ?: return
            if (!vibrator.hasVibrator()) return
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                val effect = if (doublePulse) {
                    VibrationEffect.createWaveform(longArrayOf(0, 55, 65, 85), intArrayOf(0, 150, 0, 200), -1)
                } else {
                    VibrationEffect.createOneShot(50, 140)
                }
                vibrator.vibrate(effect)
            } else {
                @Suppress("DEPRECATION")
                vibrator.vibrate(if (doublePulse) 140L else 50L)
            }
        } catch (_: Exception) {}
    }

    private fun notesFor(kind: SoundKind): List<Note> = when (kind) {
        SoundKind.INVITE -> listOf(
            Note(523.25, 0.00, 0.24, 0.24),
            Note(659.25, 0.09, 0.24, 0.23),
            Note(783.99, 0.18, 0.26, 0.22, harmonic = true),
            Note(1046.50, 0.27, 0.42, 0.26)
        )
        SoundKind.JOIN -> listOf(
            Note(659.25, 0.00, 0.20, 0.20),
            Note(987.77, 0.10, 0.30, 0.22)
        )
        SoundKind.FRIEND -> listOf(
            Note(783.99, 0.00, 0.18, 0.20),
            Note(1046.50, 0.11, 0.28, 0.22)
        )
        SoundKind.SUBTLE -> listOf(
            Note(587.33, 0.00, 0.14, 0.14),
            Note(440.00, 0.09, 0.18, 0.12)
        )
        SoundKind.CHAT -> listOf(
            Note(880.00, 0.00, 0.12, 0.14)
        )
    }

    private fun playSynthPcm(kind: SoundKind): Boolean {
        var track: AudioTrack? = null
        return try {
            val notes = notesFor(kind)
            val totalSec = (notes.maxOfOrNull { it.startSec + it.durSec } ?: 0.3) + 0.04
            val totalSamples = (totalSec * SAMPLE_RATE).toInt().coerceAtLeast(1024)
            val pcm = ShortArray(totalSamples)

            for (i in 0 until totalSamples) {
                val t = i.toDouble() / SAMPLE_RATE
                var sum = 0.0
                for (n in notes) {
                    val dt = t - n.startSec
                    if (dt < 0.0 || dt > n.durSec) continue
                    val attack = (dt / 0.014).coerceIn(0.0, 1.0)
                    val decay = exp(-dt * (5.2 / n.durSec))
                    val env = attack * decay
                    val phase = 2.0 * PI * n.freqHz * dt
                    var sample = sin(phase)
                    if (n.harmonic) {
                        sample = sample * 0.78 + sin(phase * 2.0) * 0.22
                    }
                    sum += sample * n.amp * env
                }
                val clamped = sum.coerceIn(-0.92, 0.92)
                pcm[i] = (clamped * Short.MAX_VALUE).toInt().toShort()
            }

            val byteSize = pcm.size * 2
            val attrs = AudioAttributes.Builder()
                .setUsage(AudioAttributes.USAGE_NOTIFICATION)
                .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                .build()
            val fmt = AudioFormat.Builder()
                .setSampleRate(SAMPLE_RATE)
                .setEncoding(AudioFormat.ENCODING_PCM_16BIT)
                .setChannelMask(AudioFormat.CHANNEL_OUT_MONO)
                .build()

            track = AudioTrack.Builder()
                .setAudioAttributes(attrs)
                .setAudioFormat(fmt)
                .setBufferSizeInBytes(byteSize)
                .setTransferMode(AudioTrack.MODE_STATIC)
                .build()

            if (track.state != AudioTrack.STATE_INITIALIZED) return false
            track.write(pcm, 0, pcm.size)
            track.play()
            Thread.sleep(((totalSec * 1000).toLong() + 60L).coerceAtMost(1200L))
            true
        } catch (_: Exception) {
            false
        } finally {
            try { track?.stop() } catch (_: Exception) {}
            try { track?.release() } catch (_: Exception) {}
        }
    }

    private fun playFallbackNotificationTone(ctx: Context) {
        try {
            val uri = RingtoneManager.getDefaultUri(RingtoneManager.TYPE_NOTIFICATION) ?: return
            val ringtone = RingtoneManager.getRingtone(ctx, uri) ?: return
            ringtone.play()
        } catch (_: Exception) {}
    }
}
