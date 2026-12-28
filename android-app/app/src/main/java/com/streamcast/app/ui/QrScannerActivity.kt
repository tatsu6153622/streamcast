package com.streamcast.app.ui

import android.Manifest
import android.annotation.SuppressLint
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.ImageFormat
import android.graphics.SurfaceTexture
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.media.ImageReader
import android.net.Uri
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.view.Surface
import android.view.TextureView
import android.widget.EditText
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.core.content.ContextCompat
import androidx.lifecycle.lifecycleScope
import com.google.zxing.BarcodeFormat
import com.google.zxing.BinaryBitmap
import com.google.zxing.DecodeHintType
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import com.streamcast.app.databinding.ActivityQrScannerBinding
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.prefs.AppPrefs
import kotlinx.coroutines.launch

sealed class QrActionResult {
    data class WatchParty(val videoId: String, val roomId: String) : QrActionResult()
    data class TvLoginCode(val code: String) : QrActionResult()
    data class WatchVideo(val videoId: String) : QrActionResult()
    data class TvPin(val pin: String) : QrActionResult()
    data class Unknown(val raw: String) : QrActionResult()
}

/**
 * スマホ・タブレット向け アプリ内蔵 QRコードスキャナー (Camera2 + ZXing オフライン高速認識)
 * - ウォッチパーティーQR → アプリ内 WatchActivity で即同時視聴参加
 * - TVかんたんログインQR → アプリ内からワンタップ直接承認 (/api/app/auth/tv-code/approve)
 * - 動画URL QR → アプリ内 WatchActivity で即再生
 */
class QrScannerActivity : AppCompatActivity() {

    private lateinit var binding: ActivityQrScannerBinding
    private lateinit var prefs: AppPrefs
    private lateinit var api: StreamCastApi

    private var cameraDevice: CameraDevice? = null
    private var captureSession: CameraCaptureSession? = null
    private var imageReader: ImageReader? = null
    private var bgThread: HandlerThread? = null
    private var bgHandler: Handler? = null
    @Volatile private var handledResult: Boolean = false
    @Volatile private var lastDecodeMs: Long = 0L

    private val qrReader = MultiFormatReader().apply {
        setHints(
            mapOf(
                DecodeHintType.POSSIBLE_FORMATS to listOf(BarcodeFormat.QR_CODE),
                DecodeHintType.CHARACTER_SET to "UTF-8",
                DecodeHintType.TRY_HARDER to true
            )
        )
    }

    private val cameraPermLauncher = registerForActivityResult(
        ActivityResultContracts.RequestPermission()
    ) { granted ->
        if (granted) {
            if (binding.qrTextureView.isAvailable) openCamera()
        } else {
            binding.tvQrStatus.text = "カメラ権限がありません。「コード / URLを手入力する」をご利用ください。"
        }
    }

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityQrScannerBinding.inflate(layoutInflater)
        setContentView(binding.root)
        WindowInsetsHelper.applySystemBarPadding(binding.qrTopBar, applyTop = true, applyBottom = false)
        WindowInsetsHelper.applySystemBarPadding(binding.qrBottomBar, applyTop = false, applyBottom = true)

        prefs = AppPrefs(this)
        api = StreamCastApi(prefs)

        binding.btnQrClose.setOnClickListener { finish() }
        binding.btnQrManual.setOnClickListener { promptManualInput() }

        binding.qrTextureView.surfaceTextureListener = object : TextureView.SurfaceTextureListener {
            override fun onSurfaceTextureAvailable(surface: SurfaceTexture, width: Int, height: Int) {
                ensureCameraPermissionAndOpen()
            }
            override fun onSurfaceTextureSizeChanged(surface: SurfaceTexture, width: Int, height: Int) {}
            override fun onSurfaceTextureDestroyed(surface: SurfaceTexture): Boolean = true
            override fun onSurfaceTextureUpdated(surface: SurfaceTexture) {}
        }
    }

    override fun onResume() {
        super.onResume()
        startBgThread()
        if (binding.qrTextureView.isAvailable) ensureCameraPermissionAndOpen()
    }

    override fun onPause() {
        closeCamera()
        stopBgThread()
        super.onPause()
    }

    private fun startBgThread() {
        if (bgThread != null) return
        bgThread = HandlerThread("QrCameraThread").also { it.start() }
        bgHandler = Handler(bgThread!!.looper)
    }

    private fun stopBgThread() {
        bgThread?.quitSafely()
        try { bgThread?.join(500) } catch (_: Exception) {}
        bgThread = null
        bgHandler = null
    }

    private fun ensureCameraPermissionAndOpen() {
        if (ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED) {
            openCamera()
        } else {
            cameraPermLauncher.launch(Manifest.permission.CAMERA)
        }
    }

    @SuppressLint("MissingPermission")
    private fun openCamera() {
        if (cameraDevice != null) return
        try {
            val mgr = getSystemService(Context.CAMERA_SERVICE) as? CameraManager ?: return
            val camId = mgr.cameraIdList.firstOrNull { id ->
                mgr.getCameraCharacteristics(id).get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_BACK
            } ?: mgr.cameraIdList.firstOrNull() ?: return

            imageReader?.close()
            imageReader = ImageReader.newInstance(640, 480, ImageFormat.YUV_420_888, 2).apply {
                setOnImageAvailableListener({ reader ->
                    val img = reader.acquireLatestImage() ?: return@setOnImageAvailableListener
                    try {
                        val now = System.currentTimeMillis()
                        if (handledResult || now - lastDecodeMs < 160L) return@setOnImageAvailableListener
                        lastDecodeMs = now
                        val yPlane = img.planes[0]
                        val buf = yPlane.buffer
                        val rowStride = yPlane.rowStride
                        val w = img.width
                        val h = img.height
                        val data = ByteArray(w * h)
                        if (rowStride == w) {
                            buf.get(data)
                        } else {
                            val rowBuf = ByteArray(rowStride)
                            for (r in 0 until h) {
                                val rem = buf.remaining()
                                val toRead = rowStride.coerceAtMost(rem)
                                if (toRead <= 0) break
                                buf.get(rowBuf, 0, toRead)
                                System.arraycopy(rowBuf, 0, data, r * w, w.coerceAtMost(toRead))
                            }
                        }
                        val source = PlanarYUVLuminanceSource(data, w, h, 0, 0, w, h, false)
                        val decoded = try {
                            qrReader.decodeWithState(BinaryBitmap(HybridBinarizer(source)))
                        } catch (_: Exception) {
                            null
                        } finally {
                            qrReader.reset()
                        }
                        val txt = decoded?.text?.trim()
                        if (!txt.isNullOrBlank() && !handledResult) {
                            handledResult = true
                            runOnUiThread { handleQrPayload(txt) }
                        }
                    } catch (_: Exception) {
                    } finally {
                        img.close()
                    }
                }, bgHandler)
            }

            mgr.openCamera(camId, object : CameraDevice.StateCallback() {
                override fun onOpened(camera: CameraDevice) {
                    cameraDevice = camera
                    startPreviewSession(camera)
                }
                override fun onDisconnected(camera: CameraDevice) {
                    camera.close()
                    cameraDevice = null
                }
                override fun onError(camera: CameraDevice, error: Int) {
                    camera.close()
                    cameraDevice = null
                    runOnUiThread { binding.tvQrStatus.text = "カメラを起動できませんでした。手入力をご利用ください。" }
                }
            }, bgHandler)
        } catch (_: Exception) {
            binding.tvQrStatus.text = "カメラを起動できませんでした。手入力をご利用ください。"
        }
    }

    @Suppress("DEPRECATION")
    private fun startPreviewSession(camera: CameraDevice) {
        try {
            val st = binding.qrTextureView.surfaceTexture ?: return
            st.setDefaultBufferSize(1280, 720)
            val previewSurface = Surface(st)
            val readerSurface = imageReader?.surface ?: return

            val reqBuilder = camera.createCaptureRequest(CameraDevice.TEMPLATE_PREVIEW).apply {
                addTarget(previewSurface)
                addTarget(readerSurface)
                set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_PICTURE)
            }

            camera.createCaptureSession(
                listOf(previewSurface, readerSurface),
                object : CameraCaptureSession.StateCallback() {
                    override fun onConfigured(session: CameraCaptureSession) {
                        captureSession = session
                        try {
                            session.setRepeatingRequest(reqBuilder.build(), null, bgHandler)
                        } catch (_: Exception) {}
                    }
                    override fun onConfigureFailed(session: CameraCaptureSession) {}
                },
                bgHandler
            )
        } catch (_: Exception) {}
    }

    private fun closeCamera() {
        try { captureSession?.close() } catch (_: Exception) {}
        captureSession = null
        try { cameraDevice?.close() } catch (_: Exception) {}
        cameraDevice = null
        try { imageReader?.close() } catch (_: Exception) {}
        imageReader = null
    }

    private fun promptManualInput() {
        val et = EditText(this).apply {
            hint = "認証コード / ルームコード / URL を入力"
            setSingleLine(true)
        }
        AlertDialog.Builder(this)
            .setTitle("コードまたはURLを手入力")
            .setView(et)
            .setPositiveButton("実行") { _, _ ->
                val raw = et.text.toString().trim()
                if (raw.isNotBlank()) handleQrPayload(raw)
            }
            .setNegativeButton("キャンセル", null)
            .show()
    }

    private fun handleQrPayload(raw: String) {
        when (val parsed = parseQrPayload(raw)) {
            is QrActionResult.WatchParty -> {
                Toast.makeText(this, "ウォッチパーティーに参加します (${parsed.roomId})", Toast.LENGTH_SHORT).show()
                startActivity(Intent(this, WatchActivity::class.java).apply {
                    putExtra(WatchActivity.EXTRA_VIDEO_ID, parsed.videoId)
                    putExtra(WatchActivity.EXTRA_PARTY_ROOM_ID, parsed.roomId)
                })
                finish()
            }
            is QrActionResult.TvLoginCode -> {
                if (prefs.authToken.isBlank()) {
                    Toast.makeText(this, "先にスマホアプリでログインしてください", Toast.LENGTH_LONG).show()
                    handledResult = false
                    return
                }
                AlertDialog.Builder(this)
                    .setTitle("TV かんたんログイン承認")
                    .setMessage("認証コード「${parsed.code}」のテレビを、現在のアカウントでログイン承認しますか？")
                    .setPositiveButton("承認する") { _, _ ->
                        lifecycleScope.launch {
                            val (ok, msg) = api.approveTvLoginCode(parsed.code, prefs.activeProfileId)
                            Toast.makeText(this@QrScannerActivity, msg, Toast.LENGTH_LONG).show()
                            if (ok) finish() else handledResult = false
                        }
                    }
                    .setNegativeButton("キャンセル") { _, _ -> handledResult = false }
                    .show()
            }
            is QrActionResult.WatchVideo -> {
                WatchActivity.open(this, parsed.videoId, "")
                finish()
            }
            is QrActionResult.TvPin -> {
                startActivity(Intent(this, RemoteActivity::class.java).apply {
                    putExtra("pin", parsed.pin)
                })
                finish()
            }
            is QrActionResult.Unknown -> {
                AlertDialog.Builder(this)
                    .setTitle("読み取り結果")
                    .setMessage(parsed.raw)
                    .setPositiveButton("再スキャン") { _, _ -> handledResult = false }
                    .setNegativeButton("閉じる") { _, _ -> finish() }
                    .show()
            }
        }
    }

    companion object {
        fun parseQrPayload(rawInput: String): QrActionResult {
            val raw = rawInput.trim()
            if (raw.isBlank()) return QrActionResult.Unknown(raw)

            // URL解析
            if (raw.startsWith("http://", true) || raw.startsWith("https://", true) || raw.contains("?")) {
                try {
                    val uri = Uri.parse(if (raw.startsWith("http", true)) raw else "https://streamcast.local/$raw")
                    val path = (uri.path ?: "").lowercase()
                    val code = uri.getQueryParameter("code")?.trim().orEmpty()
                    if (path.contains("tv-activate") && code.isNotBlank()) {
                        return QrActionResult.TvLoginCode(code)
                    }
                    val vid = uri.getQueryParameter("id")?.trim().orEmpty()
                    val party = uri.getQueryParameter("party")?.trim().orEmpty()
                    if (vid.isNotBlank() && party.isNotBlank()) {
                        return QrActionResult.WatchParty(vid, party)
                    }
                    if (vid.isNotBlank()) {
                        return QrActionResult.WatchVideo(vid)
                    }
                    if (code.isNotBlank()) {
                        return QrActionResult.TvLoginCode(code)
                    }
                } catch (_: Exception) {}
            }

            // 8桁 TV 認証コード (例: ABCD-EFGH / ABCDEFGH)
            if (Regex("^[A-Za-z0-9]{4}-?[A-Za-z0-9]{4}$").matches(raw) && !raw.startsWith("wp_", true)) {
                return QrActionResult.TvLoginCode(raw.uppercase())
            }
            // 6桁 TV リモコン PIN
            if (Regex("^\\d{6}$").matches(raw)) {
                return QrActionResult.TvPin(raw)
            }
            return QrActionResult.Unknown(raw)
        }
    }
}
