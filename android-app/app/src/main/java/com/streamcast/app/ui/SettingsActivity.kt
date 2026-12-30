package com.streamcast.app.ui

import android.os.Bundle
import android.widget.ArrayAdapter
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.streamcast.app.BuildConfig
import com.streamcast.app.audio.AudioDspEngine
import com.streamcast.app.audio.MusicPlayerActivity
import com.streamcast.app.databinding.ActivitySettingsBinding
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.offline.OfflineRepository
import com.streamcast.app.prefs.AppPrefs
import com.streamcast.app.update.AppUpdater
import kotlinx.coroutines.launch

class SettingsActivity : AppCompatActivity() {

    private lateinit var binding: ActivitySettingsBinding
    private lateinit var prefs: AppPrefs
    private lateinit var api: StreamCastApi
    private lateinit var offlineRepo: OfflineRepository

    private val speedOptions = listOf(
        "0.75x" to 0.75f,
        "1.0x (標準)" to 1.0f,
        "1.25x" to 1.25f,
        "1.5x" to 1.5f,
        "1.75x" to 1.75f,
        "2.0x" to 2.0f
    )

    private val seekOptions = listOf(
        "5秒" to 5,
        "10秒 (標準)" to 10,
        "15秒" to 15,
        "30秒" to 30
    )

    private val cellularOptions = listOf(
        "360p (通信量最小)" to 360,
        "480p (モバイル推奨)" to 480,
        "720p (標準HD)" to 720,
        "1080p (フルHD)" to 1080,
        "制限なし (自動)" to 0
    )

    private val wifiOptions = listOf(
        "制限なし (最高画質・自動)" to 0,
        "1080p まで" to 1080,
        "720p まで" to 720,
        "480p まで" to 480
    )

    private val offlineQualityOptions = listOf(
        "720p (バランス推奨)" to "720p",
        "1080p (高画質)" to "1080p",
        "480p (省容量)" to "480p",
        "360p (超省容量)" to "360p",
        "オリジナル画質" to "original"
    )

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivitySettingsBinding.inflate(layoutInflater)
        setContentView(binding.root)
        WindowInsetsHelper.applySystemBarPadding(binding.settingsRoot)

        prefs = AppPrefs(this)
        api = StreamCastApi(prefs)
        offlineRepo = OfflineRepository(this)

        binding.btnBack.setOnClickListener { finish() }
        binding.etServerUrl.setText(prefs.serverUrl)
        binding.tvAppVersion.text = "StreamCast Android v${BuildConfig.VERSION_NAME} (${BuildConfig.VERSION_CODE})"

        binding.spDefaultSpeed.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, speedOptions.map { it.first })
        binding.spDefaultSpeed.setSelection(speedOptions.indexOfFirst { it.second == prefs.defaultPlaybackSpeed }.coerceAtLeast(1))

        binding.spSeekSec.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, seekOptions.map { it.first })
        binding.spSeekSec.setSelection(seekOptions.indexOfFirst { it.second == prefs.seekIncrementSec }.coerceAtLeast(1))

        binding.spCellularQuality.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, cellularOptions.map { it.first })
        binding.spCellularQuality.setSelection(cellularOptions.indexOfFirst { it.second == prefs.cellularMaxQualityHeight }.coerceAtLeast(0))

        binding.spWifiQuality.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, wifiOptions.map { it.first })
        binding.spWifiQuality.setSelection(wifiOptions.indexOfFirst { it.second == prefs.wifiMaxQualityHeight }.coerceAtLeast(0))

        binding.spOfflineQuality.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, offlineQualityOptions.map { it.first })
        binding.spOfflineQuality.setSelection(offlineQualityOptions.indexOfFirst { it.second == prefs.offlineQuality }.coerceAtLeast(0))

        binding.swAutoPlayNext.isChecked = prefs.autoPlayNext
        binding.swAutoSkipIntro.isChecked = prefs.autoSkipIntro
        binding.swDefaultSubtitles.isChecked = prefs.defaultSubtitlesEnabled
        binding.swPipEnabled.isChecked = prefs.pipEnabled
        binding.swLowBwFastStart.isChecked = prefs.lowBandwidthFastStart
        binding.swWifiOnlyDownload.isChecked = prefs.wifiOnlyDownload
        binding.swAutoBgAudio.isChecked = prefs.autoBackgroundAudio
        binding.swNotifySound.isChecked = prefs.notifySoundEnabled
        binding.swNotifySound.setOnCheckedChangeListener { _, isChecked ->
            if (isChecked) {
                com.streamcast.app.audio.NotificationSoundPlayer.play(
                    com.streamcast.app.audio.NotificationSoundPlayer.SoundKind.INVITE,
                    force = true,
                    context = this
                )
            }
        }

        binding.btnTestConnection.setOnClickListener {
            val u = binding.etServerUrl.text.toString().trim()
            binding.tvConnStatus.text = "接続確認中..."
            lifecycleScope.launch {
                val (ok, msg) = api.testConnection(u)
                binding.tvConnStatus.text = msg
                binding.tvConnStatus.setTextColor(if (ok) 0xFF10B981.toInt() else 0xFFEF4444.toInt())
            }
        }

        binding.btnClearCache.setOnClickListener {
            try {
                cacheDir.deleteRecursively()
                Toast.makeText(this, "アプリキャッシュを削除しました", Toast.LENGTH_SHORT).show()
            } catch (_: Exception) {
                Toast.makeText(this, "キャッシュ削除に失敗しました", Toast.LENGTH_SHORT).show()
            }
        }

        binding.btnClearOffline.setOnClickListener {
            val items = offlineRepo.listAll()
            if (items.isEmpty()) {
                Toast.makeText(this, "保存済みの動画はありません", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            AlertDialog.Builder(this)
                .setTitle("オフライン動画をすべて削除")
                .setMessage("${items.size}件の保存済みデータを削除しますか？")
                .setPositiveButton("削除") { _, _ ->
                    items.forEach { offlineRepo.delete(it.videoId) }
                    Toast.makeText(this, "オフラインデータをすべて削除しました", Toast.LENGTH_SHORT).show()
                }
                .setNegativeButton("キャンセル", null)
                .show()
        }

        val saveAction = {
            val url = binding.etServerUrl.text.toString().trim()
            if (url.startsWith("http://") || url.startsWith("https://")) {
                prefs.serverUrl = url
            }
            prefs.defaultPlaybackSpeed = speedOptions[binding.spDefaultSpeed.selectedItemPosition].second
            prefs.seekIncrementSec = seekOptions[binding.spSeekSec.selectedItemPosition].second
            prefs.autoPlayNext = binding.swAutoPlayNext.isChecked
            prefs.autoSkipIntro = binding.swAutoSkipIntro.isChecked
            prefs.defaultSubtitlesEnabled = binding.swDefaultSubtitles.isChecked
            prefs.pipEnabled = binding.swPipEnabled.isChecked
            prefs.lowBandwidthFastStart = binding.swLowBwFastStart.isChecked
            prefs.cellularMaxQualityHeight = cellularOptions[binding.spCellularQuality.selectedItemPosition].second
            prefs.wifiMaxQualityHeight = wifiOptions[binding.spWifiQuality.selectedItemPosition].second
            prefs.offlineQuality = offlineQualityOptions[binding.spOfflineQuality.selectedItemPosition].second
            prefs.wifiOnlyDownload = binding.swWifiOnlyDownload.isChecked
            prefs.autoBackgroundAudio = binding.swAutoBgAudio.isChecked
            prefs.notifySoundEnabled = binding.swNotifySound.isChecked

            Toast.makeText(this, "設定を保存しました", Toast.LENGTH_SHORT).show()
            finish()
        }
        binding.btnAudioDspSettings.setOnClickListener {
            AudioDspEngine.showSettingsDialog(this, prefs)
        }
        binding.btnOpenMusicPlayer.setOnClickListener {
            MusicPlayerActivity.open(this)
        }
        binding.swAutoBgAudio.setOnCheckedChangeListener { _, isChecked ->
            if (isChecked && android.os.Build.VERSION.SDK_INT >= android.os.Build.VERSION_CODES.M) {
                val pm = getSystemService(android.content.Context.POWER_SERVICE) as? android.os.PowerManager
                if (pm != null && !pm.isIgnoringBatteryOptimizations(packageName)) {
                    com.google.android.material.dialog.MaterialAlertDialogBuilder(this)
                        .setTitle("バックグラウンド再生の省電力除外")
                        .setMessage("画面オフやアプリ終了後も再生が途中で止まらないよう、このアプリのバッテリー最適化を「制限なし」にすることをおすすめします。")
                        .setPositiveButton("設定を開く") { _, _ ->
                            try {
                                val intent = android.content.Intent(
                                    android.provider.Settings.ACTION_REQUEST_IGNORE_BATTERY_OPTIMIZATIONS,
                                    android.net.Uri.parse("package:$packageName")
                                )
                                startActivity(intent)
                            } catch (_: Exception) {
                                try {
                                    startActivity(android.content.Intent(android.provider.Settings.ACTION_IGNORE_BATTERY_OPTIMIZATION_SETTINGS))
                                } catch (_: Exception) {}
                            }
                        }
                        .setNegativeButton("あとで", null)
                        .show()
                }
            }
        }
        binding.btnSaveSettings.setOnClickListener { saveAction() }
        binding.btnSaveTop.setOnClickListener { saveAction() }
        binding.btnCheckUpdate.setOnClickListener {
            AppUpdater.checkAndPrompt(this, lifecycleScope, silentIfUpToDate = false)
        }
        binding.btnSendDiag.setOnClickListener {
            binding.btnSendDiag.isEnabled = false
            binding.tvDiagStatus.visibility = android.view.View.VISIBLE
            binding.tvDiagStatus.setTextColor(0xFF94A3B8.toInt())
            binding.tvDiagStatus.text = "診断レポートを送信中..."
            lifecycleScope.launch {
                val (ok, msg) = com.streamcast.app.diag.AppDiagReporter.sendDiagnosticSnapshot(this@SettingsActivity)
                binding.btnSendDiag.isEnabled = true
                binding.tvDiagStatus.setTextColor(if (ok) 0xFF10B981.toInt() else 0xFFEF4444.toInt())
                binding.tvDiagStatus.text = msg
                Toast.makeText(this@SettingsActivity, msg, Toast.LENGTH_SHORT).show()
            }
        }
    }
}
