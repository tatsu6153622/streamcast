package com.streamcast.app.ui

import android.Manifest
import android.annotation.SuppressLint
import android.app.Activity
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.SurfaceTexture
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.view.Surface
import android.view.TextureView
import android.view.View
import android.widget.ArrayAdapter
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import com.streamcast.app.databinding.ActivityBroadcastBinding
import com.streamcast.app.live.LiveBroadcastService
import com.streamcast.app.live.LiveBroadcastState
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.prefs.AppPrefs
import kotlinx.coroutines.launch

class BroadcastActivity : AppCompatActivity() {

    private lateinit var binding: ActivityBroadcastBinding
    private lateinit var prefs: AppPrefs
    private lateinit var api: StreamCastApi

    private var selectedMode: String = LiveBroadcastService.MODE_CAMERA
    private var frontCamera: Boolean = true
    private var micEnabled: Boolean = true
    private var currentWatchUrl: String = ""
    private var pendingPreparedWatchUrl: String = ""

    // 配信開始前のカメラプレビュー用
    private var idleCameraDevice: CameraDevice? = null
    private var idleCameraSession: CameraCaptureSession? = null
    private var idleCameraThread: HandlerThread? = null
    private var idlePreviewSurface: Surface? = null

    private val visValues = listOf("public", "unlisted", "private")
    private val visLabels = listOf("公開", "限定公開", "非公開")
    private val qualityValues = listOf(720, 1080, 480)
    private val qualityLabels = listOf("720p / 30fps (推奨)", "1080p / 30fps (高画質)", "480p / 30fps (軽量)")

    private val stateListener: (LiveBroadcastState) -> Unit = { st ->
        runOnUiThread { if (!isDestroyed && !isFinishing) renderState(st) }
    }

    private val permLauncher = registerForActivityResult(ActivityResultContracts.RequestMultiplePermissions()) {
        val camOk = selectedMode != LiveBroadcastService.MODE_CAMERA ||
            ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
        if (!camOk) {
            Toast.makeText(this, "カメラ配信にはカメラ権限が必要です", Toast.LENGTH_LONG).show()
            return@registerForActivityResult
        }
        val micOk = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        if (!micOk) micEnabled = false
        prepareAndBeginBroadcast()
    }

    private val screenCaptureLauncher = registerForActivityResult(ActivityResultContracts.StartActivityForResult()) { res ->
        if (res.resultCode == Activity.RESULT_OK && res.data != null) {
            launchService(LiveBroadcastService.MODE_SCREEN, pendingPreparedWatchUrl, res.resultCode, res.data)
        } else {
            Toast.makeText(this, "画面録画の許可がキャンセルされました", Toast.LENGTH_SHORT).show()
            binding.btnBcStartStop.isEnabled = true
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = AppPrefs(this)
        api = StreamCastApi(prefs)
        binding = ActivityBroadcastBinding.inflate(layoutInflater)
        setContentView(binding.root)
        WindowInsetsHelper.applySystemBarPadding(binding.broadcastRoot)

        binding.spBcVisibility.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, visLabels)
        binding.spBcQuality.adapter = ArrayAdapter(this, android.R.layout.simple_spinner_dropdown_item, qualityLabels)

        binding.btnBcBack.setOnClickListener { finish() }
        binding.btnBcModeCamera.setOnClickListener { setMode(LiveBroadcastService.MODE_CAMERA) }
        binding.btnBcModeScreen.setOnClickListener { setMode(LiveBroadcastService.MODE_SCREEN) }

        binding.btnBcFlipCam.setOnClickListener {
            frontCamera = !frontCamera
            if (LiveBroadcastService.currentState.active && LiveBroadcastService.currentState.mode == LiveBroadcastService.MODE_CAMERA) {
                startService(Intent(this, LiveBroadcastService::class.java).setAction(LiveBroadcastService.ACTION_SWITCH_CAMERA))
            } else {
                Toast.makeText(this, if (frontCamera) "フロントカメラを選択" else "リアカメラを選択", Toast.LENGTH_SHORT).show()
                startIdleCameraPreview()
            }
        }

        binding.btnBcMicToggle.setOnClickListener {
            micEnabled = !micEnabled
            binding.btnBcMicToggle.text = if (micEnabled) "マイク: ON" else "マイク: OFF"
            if (LiveBroadcastService.currentState.active) {
                startService(
                    Intent(this, LiveBroadcastService::class.java)
                        .setAction(LiveBroadcastService.ACTION_TOGGLE_MIC)
                        .putExtra(LiveBroadcastService.EXTRA_MIC_ENABLED, micEnabled)
                )
            }
        }

        binding.btnBcStartStop.setOnClickListener {
            if (LiveBroadcastService.currentState.active) {
                startService(Intent(this, LiveBroadcastService::class.java).setAction(LiveBroadcastService.ACTION_STOP))
            } else {
                requestPermissionsAndStart()
            }
        }

        binding.btnBcCopyUrl.setOnClickListener {
            if (currentWatchUrl.isNotBlank()) {
                val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                cm.setPrimaryClip(ClipData.newPlainText("StreamCast Live URL", currentWatchUrl))
                Toast.makeText(this, "視聴URLをコピーしました", Toast.LENGTH_SHORT).show()
            }
        }

        binding.tvBcCameraPreview.surfaceTextureListener = object : TextureView.SurfaceTextureListener {
            override fun onSurfaceTextureAvailable(st: SurfaceTexture, w: Int, h: Int) {
                val surf = Surface(st)
                idlePreviewSurface = surf
                LiveBroadcastService.previewSurface = surf
                if (!LiveBroadcastService.currentState.active && selectedMode == LiveBroadcastService.MODE_CAMERA) {
                    startIdleCameraPreview()
                }
            }
            override fun onSurfaceTextureSizeChanged(st: SurfaceTexture, w: Int, h: Int) {}
            override fun onSurfaceTextureDestroyed(st: SurfaceTexture): Boolean {
                stopIdleCameraPreview()
                LiveBroadcastService.previewSurface = null
                idlePreviewSurface = null
                return true
            }
            override fun onSurfaceTextureUpdated(st: SurfaceTexture) {}
        }

        setMode(LiveBroadcastService.currentState.mode.ifBlank { LiveBroadcastService.MODE_CAMERA })
        LiveBroadcastService.addListener(stateListener)
    }

    override fun onResume() {
        super.onResume()
        if (!LiveBroadcastService.currentState.active && selectedMode == LiveBroadcastService.MODE_CAMERA) {
            startIdleCameraPreview()
        }
    }

    override fun onPause() {
        stopIdleCameraPreview()
        super.onPause()
    }

    override fun onDestroy() {
        stopIdleCameraPreview()
        LiveBroadcastService.removeListener(stateListener)
        LiveBroadcastService.previewSurface = null
        super.onDestroy()
    }

    @SuppressLint("MissingPermission")
    @Suppress("DEPRECATION")
    private fun startIdleCameraPreview() {
        stopIdleCameraPreview()
        if (LiveBroadcastService.currentState.active || selectedMode != LiveBroadcastService.MODE_CAMERA) return
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) return
        val surf = idlePreviewSurface ?: binding.tvBcCameraPreview.surfaceTexture?.let { Surface(it).also { s -> idlePreviewSurface = s; LiveBroadcastService.previewSurface = s } } ?: return
        if (!surf.isValid) return

        try {
            val cm = getSystemService(Context.CAMERA_SERVICE) as CameraManager
            val targetFacing = if (frontCamera) CameraCharacteristics.LENS_FACING_FRONT else CameraCharacteristics.LENS_FACING_BACK
            val camId = cm.cameraIdList.firstOrNull { id ->
                cm.getCameraCharacteristics(id).get(CameraCharacteristics.LENS_FACING) == targetFacing
            } ?: cm.cameraIdList.firstOrNull() ?: return

            val ht = HandlerThread("sc-bc-idle-cam").apply { start() }
            idleCameraThread = ht
            val handler = Handler(ht.looper)
            cm.openCamera(camId, object : CameraDevice.StateCallback() {
                override fun onOpened(camera: CameraDevice) {
                    if (isDestroyed || isFinishing || LiveBroadcastService.currentState.active) {
                        camera.close()
                        return
                    }
                    idleCameraDevice = camera
                    try {
                        val req = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply { addTarget(surf) }
                        camera.createCaptureSession(listOf(surf), object : CameraCaptureSession.StateCallback() {
                            override fun onConfigured(session: CameraCaptureSession) {
                                if (idleCameraDevice !== camera) return
                                idleCameraSession = session
                                try { session.setRepeatingRequest(req.build(), null, handler) } catch (_: Exception) {}
                            }
                            override fun onConfigureFailed(session: CameraCaptureSession) {}
                        }, handler)
                    } catch (_: Exception) {}
                }
                override fun onDisconnected(camera: CameraDevice) {
                    camera.close()
                    if (idleCameraDevice === camera) idleCameraDevice = null
                }
                override fun onError(camera: CameraDevice, error: Int) {
                    camera.close()
                    if (idleCameraDevice === camera) idleCameraDevice = null
                }
            }, handler)
        } catch (_: Exception) {}
    }

    private fun stopIdleCameraPreview() {
        try { idleCameraSession?.close() } catch (_: Exception) {}
        idleCameraSession = null
        try { idleCameraDevice?.close() } catch (_: Exception) {}
        idleCameraDevice = null
        try { idleCameraThread?.quitSafely() } catch (_: Exception) {}
        idleCameraThread = null
    }

    private fun setMode(mode: String) {
        if (LiveBroadcastService.currentState.active && mode != LiveBroadcastService.currentState.mode) {
            Toast.makeText(this, "配信中はモードを切り替えられません", Toast.LENGTH_SHORT).show()
            return
        }
        selectedMode = mode
        val isCam = mode == LiveBroadcastService.MODE_CAMERA
        binding.tvBcCameraPreview.visibility = if (isCam) View.VISIBLE else View.GONE
        binding.llBcScreenPlaceholder.visibility = if (isCam) View.GONE else View.VISIBLE
        binding.btnBcFlipCam.visibility = if (isCam) View.VISIBLE else View.GONE
        binding.btnBcModeCamera.alpha = if (isCam) 1.0f else 0.55f
        binding.btnBcModeScreen.alpha = if (isCam) 0.55f else 1.0f
        if (isCam) startIdleCameraPreview() else stopIdleCameraPreview()
    }

    private fun requestPermissionsAndStart() {
        if (prefs.authToken.isBlank()) {
            Toast.makeText(this, "ライブ配信にはログインが必要です", Toast.LENGTH_LONG).show()
            return
        }
        val needed = mutableListOf<String>()
        if (selectedMode == LiveBroadcastService.MODE_CAMERA &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED
        ) {
            needed.add(Manifest.permission.CAMERA)
        }
        if (micEnabled &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED
        ) {
            needed.add(Manifest.permission.RECORD_AUDIO)
        }
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
            ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
        ) {
            needed.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        if (needed.isNotEmpty()) {
            permLauncher.launch(needed.toTypedArray())
        } else {
            prepareAndBeginBroadcast()
        }
    }

    private fun prepareAndBeginBroadcast() {
        binding.btnBcStartStop.isEnabled = false
        binding.tvBcStatus.text = "配信枠を準備しています..."
        val title = binding.etBcTitle.text.toString().trim().ifBlank { "モバイルライブ配信" }
        val desc = binding.etBcDesc.text.toString().trim()
        val vis = visValues.getOrElse(binding.spBcVisibility.selectedItemPosition) { "public" }
        val saveArch = binding.swBcArchive.isChecked

        lifecycleScope.launch {
            val (ok, resObj, errMsg) = api.prepareAppBroadcast(title, desc, vis, saveArch)
            if (!ok || resObj == null) {
                binding.btnBcStartStop.isEnabled = true
                binding.tvBcStatus.text = errMsg.ifBlank { "配信準備に失敗しました" }
                Toast.makeText(this@BroadcastActivity, errMsg.ifBlank { "配信準備に失敗しました" }, Toast.LENGTH_LONG).show()
                return@launch
            }
            val watchUrl = resObj.optString("watchUrl", "")
            pendingPreparedWatchUrl = watchUrl
            if (selectedMode == LiveBroadcastService.MODE_SCREEN) {
                stopIdleCameraPreview()
                val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
                screenCaptureLauncher.launch(mpm.createScreenCaptureIntent())
            } else {
                // カメラ権限ハンドオフのためプレビュー用カメラを先にクローズ
                stopIdleCameraPreview()
                launchService(LiveBroadcastService.MODE_CAMERA, watchUrl, Activity.RESULT_CANCELED, null)
            }
        }
    }

    private fun launchService(mode: String, watchUrl: String, projCode: Int, projData: Intent?) {
        val title = binding.etBcTitle.text.toString().trim().ifBlank { "モバイルライブ配信" }
        val desc = binding.etBcDesc.text.toString().trim()
        val vis = visValues.getOrElse(binding.spBcVisibility.selectedItemPosition) { "public" }
        val qH = qualityValues.getOrElse(binding.spBcQuality.selectedItemPosition) { 720 }
        val saveArch = binding.swBcArchive.isChecked

        val intent = Intent(this, LiveBroadcastService::class.java).apply {
            action = LiveBroadcastService.ACTION_START
            putExtra(LiveBroadcastService.EXTRA_MODE, mode)
            putExtra(LiveBroadcastService.EXTRA_TITLE, title)
            putExtra(LiveBroadcastService.EXTRA_DESC, desc)
            putExtra(LiveBroadcastService.EXTRA_VISIBILITY, vis)
            putExtra(LiveBroadcastService.EXTRA_SAVE_ARCHIVE, saveArch)
            putExtra(LiveBroadcastService.EXTRA_QUALITY_HEIGHT, qH)
            putExtra(LiveBroadcastService.EXTRA_WATCH_URL, watchUrl)
            putExtra(LiveBroadcastService.EXTRA_FRONT_CAMERA, frontCamera)
            putExtra(LiveBroadcastService.EXTRA_MIC_ENABLED, micEnabled)
            putExtra(LiveBroadcastService.EXTRA_PROJECTION_CODE, projCode)
            if (projData != null) putExtra(LiveBroadcastService.EXTRA_PROJECTION_DATA, projData)
        }
        ContextCompat.startForegroundService(this, intent)
        binding.btnBcStartStop.isEnabled = true
    }

    private fun renderState(st: LiveBroadcastState) {
        currentWatchUrl = st.watchUrl
        binding.btnBcStartStop.isEnabled = true
        binding.tvBcOnairBadge.text = if (st.active) "● LIVE 配信中" else "待機中"
        binding.tvBcOnairBadge.setTextColor(if (st.active) 0xFFFFFFFF.toInt() else 0xFFCBD5E1.toInt())
        binding.tvBcOnairBadge.setBackgroundColor(if (st.active) 0xFFDC2626.toInt() else 0xFF1E293B.toInt())
        binding.btnBcStartStop.text = if (st.active) "■ ライブ配信を終了" else "● ライブ配信を開始"
        binding.btnBcStartStop.backgroundTintList = android.content.res.ColorStateList.valueOf(
            if (st.active) 0xFF334155.toInt() else 0xFFEF4444.toInt()
        )
        binding.btnBcCopyUrl.visibility = if (st.watchUrl.isNotBlank()) View.VISIBLE else View.GONE
        val h = st.elapsedSec / 3600
        val m = (st.elapsedSec % 3600) / 60
        val s = st.elapsedSec % 60
        val mb = String.format("%.1f MB", st.bytesSent / (1024.0 * 1024.0))
        binding.tvBcTimer.text = if (st.active) String.format("%02d:%02d:%02d  ·  %s", h, m, s, mb) else "00:00:00"
        binding.tvBcStatus.text = st.error.ifBlank { st.statusText }
        if (!st.active && selectedMode == LiveBroadcastService.MODE_CAMERA && idleCameraDevice == null) {
            startIdleCameraPreview()
        }
    }

    companion object {
        fun open(context: Context) {
            context.startActivity(Intent(context, BroadcastActivity::class.java))
        }
    }
}
