package com.streamcast.app.live

import android.annotation.SuppressLint
import android.app.Activity
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.display.DisplayManager
import android.hardware.display.VirtualDisplay
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaCodec
import android.media.MediaCodecInfo
import android.media.MediaFormat
import android.media.MediaRecorder
import android.media.projection.MediaProjection
import android.media.projection.MediaProjectionManager
import android.os.Build
import android.os.Handler
import android.os.HandlerThread
import android.os.IBinder
import android.os.Looper
import android.os.SystemClock
import android.view.Surface
import androidx.core.app.NotificationCompat
import com.streamcast.app.R
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.prefs.AppPrefs
import com.streamcast.app.ui.BroadcastActivity
import okhttp3.OkHttpClient
import okhttp3.Request
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.util.concurrent.CopyOnWriteArraySet
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean
import java.util.concurrent.atomic.AtomicLong

data class LiveBroadcastState(
    val active: Boolean = false,
    val mode: String = LiveBroadcastService.MODE_CAMERA,
    val statusText: String = "待機中",
    val watchUrl: String = "",
    val elapsedSec: Long = 0L,
    val bytesSent: Long = 0L,
    val error: String = ""
)

/**
 * Android ネイティブライブ配信 Foreground Service
 * - カメラ配信 (Camera2 -> MediaCodec H.264 + AudioRecord -> MediaCodec AAC)
 * - 画面録画配信 (MediaProjection -> VirtualDisplay -> MediaCodec H.264 + AudioRecord -> AAC)
 * FLV リアルタイムマルチプレクスして WSS (/video/ws/live-ingest?format=flv) へ送信します。
 */
class LiveBroadcastService : Service() {

    private lateinit var prefs: AppPrefs
    private val muxer = FlvMuxer()
    private val wsSendLock = Any()

    private var okClient: OkHttpClient? = null
    private var ws: WebSocket? = null
    private var videoEncoder: MediaCodec? = null
    private var videoInputSurface: Surface? = null
    private var audioEncoder: MediaCodec? = null
    private var audioRecord: AudioRecord? = null

    private var mediaProjection: MediaProjection? = null
    private var virtualDisplay: VirtualDisplay? = null
    private var cameraDevice: CameraDevice? = null
    private var cameraSession: CameraCaptureSession? = null
    private var cameraThread: HandlerThread? = null
    private var cameraHandler: Handler? = null

    private val running = AtomicBoolean(false)
    private val headerSent = AtomicBoolean(false)
    private val bytesSent = AtomicLong(0L)
    private var startTimeMs = 0L
    private var broadcastStartElapsedMs = 0L
    private var lastFlvTsMs = 0L
    private var currentMode = MODE_CAMERA
    private var useFrontCamera = true
    private var micEnabled = true
    private var videoWidth = 1280
    private var videoHeight = 720
    private var videoBitrateBps = 2_500_000

    private var videoDrainThread: Thread? = null
    private var audioCaptureThread: Thread? = null
    private var audioDrainThread: Thread? = null
    private var clockThread: Thread? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        prefs = AppPrefs(this)
        ensureChannel()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP -> {
                stopBroadcastInternal("ライブ配信を終了しました")
                stopSelf()
                return START_NOT_STICKY
            }
            ACTION_SWITCH_CAMERA -> {
                if (running.get() && currentMode == MODE_CAMERA) {
                    useFrontCamera = !useFrontCamera
                    reopenCameraSession()
                }
                return START_STICKY
            }
            ACTION_TOGGLE_MIC -> {
                micEnabled = intent.getBooleanExtra(EXTRA_MIC_ENABLED, true)
                return START_STICKY
            }
            ACTION_START -> {
                val mode = intent.getStringExtra(EXTRA_MODE) ?: MODE_CAMERA
                val title = intent.getStringExtra(EXTRA_TITLE) ?: "ライブ配信"
                val desc = intent.getStringExtra(EXTRA_DESC) ?: ""
                val vis = intent.getStringExtra(EXTRA_VISIBILITY) ?: "public"
                val saveArch = intent.getBooleanExtra(EXTRA_SAVE_ARCHIVE, true)
                val height = intent.getIntExtra(EXTRA_QUALITY_HEIGHT, 720)
                val watchUrl = intent.getStringExtra(EXTRA_WATCH_URL) ?: ""
                useFrontCamera = intent.getBooleanExtra(EXTRA_FRONT_CAMERA, true)
                micEnabled = intent.getBooleanExtra(EXTRA_MIC_ENABLED, true)
                val projCode = intent.getIntExtra(EXTRA_PROJECTION_CODE, Activity.RESULT_CANCELED)
                @Suppress("DEPRECATION")
                val projData = intent.getParcelableExtra<Intent>(EXTRA_PROJECTION_DATA)

                startForegroundSafe(mode, title)
                startBroadcastInternal(mode, title, desc, vis, saveArch, height, watchUrl, projCode, projData)
                return START_STICKY
            }
        }
        return START_NOT_STICKY
    }

    private fun ensureChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = getSystemService(NotificationManager::class.java)
            if (nm.getNotificationChannel(CHANNEL_ID) == null) {
                nm.createNotificationChannel(
                    NotificationChannel(CHANNEL_ID, "ライブ配信", NotificationManager.IMPORTANCE_LOW)
                )
            }
        }
    }

    private fun buildNotification(mode: String, title: String): Notification {
        val openPi = PendingIntent.getActivity(
            this, 10,
            Intent(this, BroadcastActivity::class.java).addFlags(Intent.FLAG_ACTIVITY_SINGLE_TOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val stopPi = PendingIntent.getService(
            this, 11,
            Intent(this, LiveBroadcastService::class.java).setAction(ACTION_STOP),
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
        val modeLabel = if (mode == MODE_SCREEN) "画面録画配信中" else "カメラ配信中"
        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_live)
            .setContentTitle("StreamCast $modeLabel")
            .setContentText(title)
            .setOngoing(true)
            .setContentIntent(openPi)
            .addAction(android.R.drawable.ic_media_pause, "配信終了", stopPi)
            .build()
    }

    private fun startForegroundSafe(mode: String, title: String) {
        val notif = buildNotification(mode, title)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            val fgsType = if (mode == MODE_SCREEN) {
                var t = ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R && micEnabled) {
                    t = t or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                }
                t
            } else {
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
                    var t = ServiceInfo.FOREGROUND_SERVICE_TYPE_CAMERA
                    if (micEnabled) t = t or ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE
                    t
                } else {
                    0
                }
            }
            try {
                if (fgsType != 0) startForeground(NOTIF_ID, notif, fgsType)
                else startForeground(NOTIF_ID, notif)
            } catch (_: Exception) {
                try {
                    val fallbackType = if (mode == MODE_SCREEN) ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PROJECTION else 0
                    if (fallbackType != 0) startForeground(NOTIF_ID, notif, fallbackType)
                    else startForeground(NOTIF_ID, notif)
                } catch (_: Exception) {
                    startForeground(NOTIF_ID, notif)
                }
            }
        } else {
            startForeground(NOTIF_ID, notif)
        }
    }

    private fun startBroadcastInternal(
        mode: String,
        title: String,
        desc: String,
        visibility: String,
        saveArchive: Boolean,
        qualityHeight: Int,
        watchUrl: String,
        projCode: Int,
        projData: Intent?
    ) {
        stopBroadcastInternal("")
        currentMode = mode
        val token = prefs.authToken
        if (token.isBlank()) {
            publishState(LiveBroadcastState(active = false, mode = mode, statusText = "ログインが必要です", error = "ログインが必要です"))
            stopSelf()
            return
        }

        // 解像度・ビットレート決定（画面録画は端末画面の縦横比に合わせる）
        val dm = resources.displayMetrics
        val isPortraitScreen = dm.heightPixels > dm.widthPixels
        when (qualityHeight) {
            1080 -> {
                videoBitrateBps = 4_000_000
                if (mode == MODE_SCREEN && isPortraitScreen) { videoWidth = 720; videoHeight = 1280 }
                else { videoWidth = 1920; videoHeight = 1080 }
            }
            480 -> {
                videoBitrateBps = 1_200_000
                if (mode == MODE_SCREEN && isPortraitScreen) { videoWidth = 480; videoHeight = 854 }
                else { videoWidth = 854; videoHeight = 480 }
            }
            else -> {
                videoBitrateBps = 2_500_000
                if (mode == MODE_SCREEN && isPortraitScreen) { videoWidth = 720; videoHeight = 1280 }
                else { videoWidth = 1280; videoHeight = 720 }
            }
        }
        // MediaCodec 互換のため必ず16の倍数に丸める
        videoWidth = ((videoWidth + 15) / 16) * 16
        videoHeight = ((videoHeight + 15) / 16) * 16

        running.set(true)
        headerSent.set(false)
        bytesSent.set(0L)
        broadcastStartElapsedMs = SystemClock.elapsedRealtime()
        lastFlvTsMs = 0L
        startTimeMs = System.currentTimeMillis()
        publishState(LiveBroadcastState(active = true, mode = mode, statusText = "配信サーバーへ接続中...", watchUrl = watchUrl))

        val baseUrl = prefs.serverUrl.trimEnd('/')
        val wsProto = if (baseUrl.startsWith("https://", ignoreCase = true)) "wss://" else "ws://"
        val hostPart = baseUrl.removePrefix("https://").removePrefix("http://")
        val hasAudioFlag = if (micEnabled) "1" else "0"
        val wsUrl = "$wsProto$hostPart/video/ws/live-ingest?format=flv&hasAudio=$hasAudioFlag&bitrate=${videoBitrateBps / 1000}"

        val client = OkHttpClient.Builder()
            .connectTimeout(12, TimeUnit.SECONDS)
            .readTimeout(0, TimeUnit.MILLISECONDS)
            .pingInterval(20, TimeUnit.SECONDS)
            .build()
        okClient = client

        val req = Request.Builder()
            .url(wsUrl)
            .header("Authorization", "Bearer $token")
            .header("User-Agent", StreamCastApi.ANDROID_UA)
            .build()

        ws = client.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(webSocket: WebSocket, response: Response) {
                val startMsg = JSONObject()
                    .put("type", "start")
                    .put("format", "flv")
                    .put("hasAudio", micEnabled)
                    .put("bitrate", videoBitrateBps / 1000)
                    .put("title", title)
                    .put("description", desc)
                    .put("visibility", visibility)
                    .put("saveArchive", saveArchive)
                webSocket.send(startMsg.toString())
                sendBinarySafe(muxer.buildFlvHeader(hasVideo = true, hasAudio = micEnabled))
                headerSent.set(true)

                Handler(Looper.getMainLooper()).post {
                    if (!running.get()) return@post
                    try {
                        startEncodersAndSource(mode, projCode, projData)
                        publishState(
                            currentState.copy(
                                active = true,
                                mode = mode,
                                statusText = if (mode == MODE_SCREEN) "画面録画をライブ配信中" else "カメラ映像をライブ配信中",
                                watchUrl = watchUrl
                            )
                        )
                        startClockThread()
                    } catch (e: Exception) {
                        stopBroadcastInternal("配信開始エラー: ${e.message}")
                        stopSelf()
                    }
                }
            }

            override fun onMessage(webSocket: WebSocket, text: String) {
                try {
                    val obj = JSONObject(text)
                    when (obj.optString("type")) {
                        "ready" -> {
                            val wu = obj.optString("watchUrl", watchUrl)
                            publishState(currentState.copy(watchUrl = wu))
                        }
                        "error" -> {
                            val err = obj.optString("error", "サーバーエラー")
                            Handler(Looper.getMainLooper()).post {
                                stopBroadcastInternal("配信エラー: $err")
                                stopSelf()
                            }
                        }
                    }
                } catch (_: Exception) {}
            }

            override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
                Handler(Looper.getMainLooper()).post {
                    if (running.get()) {
                        stopBroadcastInternal("接続エラー: ${t.message ?: "切断されました"}")
                        stopSelf()
                    }
                }
            }

            override fun onClosed(webSocket: WebSocket, code: Int, reason: String) {
                Handler(Looper.getMainLooper()).post {
                    if (running.get()) {
                        stopBroadcastInternal("配信サーバーから切断されました")
                        stopSelf()
                    }
                }
            }
        })
    }

    private fun startEncodersAndSource(mode: String, projCode: Int, projData: Intent?) {
        // 1. Video H.264 Hardware Encoder
        val vFmt = MediaFormat.createVideoFormat(MediaFormat.MIMETYPE_VIDEO_AVC, videoWidth, videoHeight).apply {
            setInteger(MediaFormat.KEY_COLOR_FORMAT, MediaCodecInfo.CodecCapabilities.COLOR_FormatSurface)
            setInteger(MediaFormat.KEY_BIT_RATE, videoBitrateBps)
            setInteger(MediaFormat.KEY_FRAME_RATE, 30)
            setInteger(MediaFormat.KEY_I_FRAME_INTERVAL, 2)
        }
        val vCodec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_VIDEO_AVC)
        vCodec.configure(vFmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        val inputSurface = vCodec.createInputSurface()
        vCodec.start()
        videoEncoder = vCodec
        videoInputSurface = inputSurface

        // 2. Audio AAC Encoder (マイク有効時)
        if (micEnabled) {
            try {
                startAudioPipeline()
            } catch (_: Exception) {
                micEnabled = false
            }
        }

        // 3. Video Drain Thread
        videoDrainThread = Thread({ drainVideoLoop(vCodec) }, "sc-live-vdrain").apply { start() }

        // 4. Source: Camera2 or MediaProjection Screen
        if (mode == MODE_SCREEN) {
            if (projData == null || projCode != Activity.RESULT_OK) {
                throw IllegalStateException("画面録画の許可が取得できませんでした")
            }
            val mpm = getSystemService(Context.MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
            val proj = mpm.getMediaProjection(projCode, projData)
                ?: throw IllegalStateException("MediaProjection を初期化できませんでした")
            mediaProjection = proj
            proj.registerCallback(object : MediaProjection.Callback() {
                override fun onStop() {
                    Handler(Looper.getMainLooper()).post {
                        if (running.get()) {
                            stopBroadcastInternal("画面共有が停止されました")
                            stopSelf()
                        }
                    }
                }
            }, Handler(Looper.getMainLooper()))
            virtualDisplay = proj.createVirtualDisplay(
                "StreamCastLive",
                videoWidth,
                videoHeight,
                resources.displayMetrics.densityDpi,
                DisplayManager.VIRTUAL_DISPLAY_FLAG_AUTO_MIRROR,
                inputSurface,
                null,
                null
            )
        } else {
            openCameraToEncoder(inputSurface)
        }
    }

    @SuppressLint("MissingPermission")
    private fun startAudioPipeline() {
        val sampleRate = 44100
        val chanCfg = AudioFormat.CHANNEL_IN_MONO
        val minBuf = AudioRecord.getMinBufferSize(sampleRate, chanCfg, AudioFormat.ENCODING_PCM_16BIT).coerceAtLeast(4096)
        val recorder = AudioRecord(
            MediaRecorder.AudioSource.MIC,
            sampleRate,
            chanCfg,
            AudioFormat.ENCODING_PCM_16BIT,
            minBuf * 2
        )
        if (recorder.state != AudioRecord.STATE_INITIALIZED) {
            recorder.release()
            throw IllegalStateException("AudioRecord init failed")
        }
        val aFmt = MediaFormat.createAudioFormat(MediaFormat.MIMETYPE_AUDIO_AAC, sampleRate, 1).apply {
            setInteger(MediaFormat.KEY_AAC_PROFILE, MediaCodecInfo.CodecProfileLevel.AACObjectLC)
            setInteger(MediaFormat.KEY_BIT_RATE, 128_000)
            setInteger(MediaFormat.KEY_MAX_INPUT_SIZE, 16384)
        }
        val aCodec = MediaCodec.createEncoderByType(MediaFormat.MIMETYPE_AUDIO_AAC)
        aCodec.configure(aFmt, null, null, MediaCodec.CONFIGURE_FLAG_ENCODE)
        aCodec.start()
        recorder.startRecording()

        audioRecord = recorder
        audioEncoder = aCodec

        audioCaptureThread = Thread({
            val pcm = ByteArray(2048)
            while (running.get()) {
                val read = try { recorder.read(pcm, 0, pcm.size) } catch (_: Exception) { -1 }
                if (read <= 0) continue
                if (!micEnabled) pcm.fill(0, 0, read)
                try {
                    val inIdx = aCodec.dequeueInputBuffer(10_000)
                    if (inIdx >= 0) {
                        val ib = aCodec.getInputBuffer(inIdx) ?: continue
                        ib.clear()
                        ib.put(pcm, 0, read)
                        val ptsUs = System.nanoTime() / 1000L
                        aCodec.queueInputBuffer(inIdx, 0, read, ptsUs, 0)
                    }
                } catch (_: Exception) { break }
            }
        }, "sc-live-acapture").apply { start() }

        audioDrainThread = Thread({ drainAudioLoop(aCodec) }, "sc-live-adrain").apply { start() }
    }

    private fun drainVideoLoop(codec: MediaCodec) {
        val info = MediaCodec.BufferInfo()
        var seqSent = false
        while (running.get()) {
            try {
                val outIdx = codec.dequeueOutputBuffer(info, 25_000)
                if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    val fmt = codec.outputFormat
                    val csd0 = fmt.getByteBuffer("csd-0")
                    val csd1 = fmt.getByteBuffer("csd-1")
                    if (csd0 != null && csd1 != null) {
                        val sps = ByteArray(csd0.remaining()).also { csd0.get(it); csd0.rewind() }
                        val pps = ByteArray(csd1.remaining()).also { csd1.get(it); csd1.rewind() }
                        sendBinarySafe(muxer.buildAvcSequenceHeader(sps, pps))
                        seqSent = true
                    }
                } else if (outIdx >= 0) {
                    val outBuf = codec.getOutputBuffer(outIdx)
                    if (outBuf != null && info.size > 0) {
                        val data = ByteArray(info.size)
                        outBuf.position(info.offset)
                        outBuf.get(data)
                        val isCfg = (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0
                        if (isCfg) {
                            // 端末によっては csd-0/1 ではなく BUFFER_FLAG_CODEC_CONFIG で結合 SPS+PPS が届く
                            if (!seqSent) {
                                val pair = extractSpsPpsFromAnnexB(data)
                                if (pair != null) {
                                    sendBinarySafe(muxer.buildAvcSequenceHeader(pair.first, pair.second))
                                    seqSent = true
                                }
                            }
                        } else if (seqSent) {
                            val tsMs = nextMonotonicFlvTsMs()
                            val isKey = (info.flags and MediaCodec.BUFFER_FLAG_KEY_FRAME) != 0
                            muxer.buildAvcVideoTag(data, tsMs, isKey)?.let { sendBinarySafe(it) }
                        }
                    }
                    codec.releaseOutputBuffer(outIdx, false)
                }
            } catch (_: Exception) {
                break
            }
        }
    }

    private fun drainAudioLoop(codec: MediaCodec) {
        val info = MediaCodec.BufferInfo()
        var seqSent = false
        while (running.get()) {
            try {
                val outIdx = codec.dequeueOutputBuffer(info, 25_000)
                if (outIdx == MediaCodec.INFO_OUTPUT_FORMAT_CHANGED) {
                    val csd0 = codec.outputFormat.getByteBuffer("csd-0")
                    if (csd0 != null) {
                        val asc = ByteArray(csd0.remaining()).also { csd0.get(it); csd0.rewind() }
                        sendBinarySafe(muxer.buildAacSequenceHeader(asc))
                        seqSent = true
                    }
                } else if (outIdx >= 0) {
                    val outBuf = codec.getOutputBuffer(outIdx)
                    if (outBuf != null && info.size > 0) {
                        val data = ByteArray(info.size)
                        outBuf.position(info.offset)
                        outBuf.get(data)
                        val isCfg = (info.flags and MediaCodec.BUFFER_FLAG_CODEC_CONFIG) != 0
                        if (isCfg) {
                            if (!seqSent) {
                                sendBinarySafe(muxer.buildAacSequenceHeader(data))
                                seqSent = true
                            }
                        } else if (seqSent) {
                            val tsMs = nextMonotonicFlvTsMs()
                            muxer.buildAacAudioTag(data, tsMs)?.let { sendBinarySafe(it) }
                        }
                    }
                    codec.releaseOutputBuffer(outIdx, false)
                }
            } catch (_: Exception) {
                break
            }
        }
    }

    // 映像(Camera/Surface)と音声(AudioRecord)で単一の単調増加クロックを使用し、FLVのDTS逆転によるFFmpegエラーを完全防止
    @Synchronized
    private fun nextMonotonicFlvTsMs(): Long {
        val elapsed = (SystemClock.elapsedRealtime() - broadcastStartElapsedMs).coerceAtLeast(0L)
        val ts = if (elapsed < lastFlvTsMs) lastFlvTsMs else elapsed
        lastFlvTsMs = ts
        return ts
    }

    private fun extractSpsPpsFromAnnexB(data: ByteArray): Pair<ByteArray, ByteArray>? {
        val starts = mutableListOf<Int>()
        var i = 0
        while (i + 3 < data.size) {
            if (data[i] == 0.toByte() && data[i + 1] == 0.toByte()) {
                if (data[i + 2] == 0.toByte() && data[i + 3] == 1.toByte()) {
                    starts.add(i + 4); i += 4; continue
                } else if (data[i + 2] == 1.toByte()) {
                    starts.add(i + 3); i += 3; continue
                }
            }
            i++
        }
        var sps: ByteArray? = null
        var pps: ByteArray? = null
        for (idx in starts.indices) {
            val s = starts[idx]
            val e = if (idx + 1 < starts.size) {
                var end = starts[idx + 1] - 3
                if (end > s && data[end - 1] == 0.toByte()) end--
                end
            } else data.size
            if (e <= s) continue
            val nalu = data.copyOfRange(s, e)
            val nType = nalu[0].toInt() and 0x1F
            if (nType == 7) sps = nalu
            else if (nType == 8) pps = nalu
        }
        return if (sps != null && pps != null) sps to pps else null
    }

    @SuppressLint("MissingPermission")
    private fun openCameraToEncoder(encSurface: Surface) {
        closeCameraOnly()
        val cm = getSystemService(Context.CAMERA_SERVICE) as CameraManager
        val targetFacing = if (useFrontCamera) CameraCharacteristics.LENS_FACING_FRONT else CameraCharacteristics.LENS_FACING_BACK
        val camId = cm.cameraIdList.firstOrNull { id ->
            cm.getCameraCharacteristics(id).get(CameraCharacteristics.LENS_FACING) == targetFacing
        } ?: cm.cameraIdList.firstOrNull() ?: throw IllegalStateException("利用可能なカメラが見つかりません")

        val ht = HandlerThread("sc-live-cam").apply { start() }
        cameraThread = ht
        val ch = Handler(ht.looper)
        cameraHandler = ch

        cm.openCamera(camId, object : CameraDevice.StateCallback() {
            override fun onOpened(camera: CameraDevice) {
                if (!running.get()) { camera.close(); return }
                cameraDevice = camera
                createCameraSession(camera, encSurface, ch)
            }
            override fun onDisconnected(camera: CameraDevice) {
                camera.close()
                if (cameraDevice === camera) cameraDevice = null
            }
            override fun onError(camera: CameraDevice, error: Int) {
                camera.close()
                if (cameraDevice === camera) cameraDevice = null
                Handler(Looper.getMainLooper()).post {
                    stopBroadcastInternal("カメラエラー (code=$error)")
                    stopSelf()
                }
            }
        }, ch)
    }

    private fun reopenCameraSession() {
        val encSurf = videoInputSurface ?: return
        try { openCameraToEncoder(encSurf) } catch (_: Exception) {}
    }

    @Suppress("DEPRECATION")
    private fun createCameraSession(camera: CameraDevice, encSurface: Surface, ch: Handler) {
        val targets = mutableListOf(encSurface)
        val preview = previewSurface
        if (preview != null && preview.isValid) targets.add(preview)
        try {
            val reqBuilder = camera.createCaptureRequest(CameraDevice.TEMPLATE_RECORD).apply {
                targets.forEach { addTarget(it) }
            }
            camera.createCaptureSession(targets, object : CameraCaptureSession.StateCallback() {
                override fun onConfigured(session: CameraCaptureSession) {
                    if (!running.get()) return
                    cameraSession = session
                    try { session.setRepeatingRequest(reqBuilder.build(), null, ch) } catch (_: Exception) {}
                }
                override fun onConfigureFailed(session: CameraCaptureSession) {
                    // プレビューSurface非互換時はエンコーダSurfaceのみでフォールバック
                    if (targets.size > 1) {
                        val encOnly = camera.createCaptureRequest(CameraDevice.TEMPLATE_RECORD).apply { addTarget(encSurface) }
                        camera.createCaptureSession(listOf(encSurface), object : CameraCaptureSession.StateCallback() {
                            override fun onConfigured(s2: CameraCaptureSession) {
                                cameraSession = s2
                                try { s2.setRepeatingRequest(encOnly.build(), null, ch) } catch (_: Exception) {}
                            }
                            override fun onConfigureFailed(s2: CameraCaptureSession) {}
                        }, ch)
                    }
                }
            }, ch)
        } catch (_: Exception) {}
    }

    private fun sendBinarySafe(bytes: ByteArray) {
        val socket = ws ?: return
        synchronized(wsSendLock) {
            if (socket.queueSize() > 4 * 1024 * 1024L) return
            if (socket.send(bytes.toByteString())) {
                bytesSent.addAndGet(bytes.size.toLong())
            }
        }
    }

    private fun startClockThread() {
        clockThread?.interrupt()
        clockThread = Thread({
            while (running.get()) {
                val sec = ((System.currentTimeMillis() - startTimeMs) / 1000L).coerceAtLeast(0L)
                publishState(currentState.copy(elapsedSec = sec, bytesSent = bytesSent.get()))
                try { Thread.sleep(1000) } catch (_: InterruptedException) { break }
            }
        }, "sc-live-clock").apply { start() }
    }

    private fun closeCameraOnly() {
        try { cameraSession?.close() } catch (_: Exception) {}
        cameraSession = null
        try { cameraDevice?.close() } catch (_: Exception) {}
        cameraDevice = null
        try { cameraThread?.quitSafely() } catch (_: Exception) {}
        cameraThread = null
        cameraHandler = null
    }

    private fun stopBroadcastInternal(finalStatus: String) {
        val wasRunning = running.getAndSet(false)
        clockThread?.interrupt(); clockThread = null
        closeCameraOnly()
        try { virtualDisplay?.release() } catch (_: Exception) {}
        virtualDisplay = null
        try { mediaProjection?.stop() } catch (_: Exception) {}
        mediaProjection = null

        try { audioRecord?.stop() } catch (_: Exception) {}
        try { audioRecord?.release() } catch (_: Exception) {}
        audioRecord = null
        try { audioEncoder?.stop() } catch (_: Exception) {}
        try { audioEncoder?.release() } catch (_: Exception) {}
        audioEncoder = null

        try { videoEncoder?.stop() } catch (_: Exception) {}
        try { videoEncoder?.release() } catch (_: Exception) {}
        videoEncoder = null
        try { videoInputSurface?.release() } catch (_: Exception) {}
        videoInputSurface = null

        try { ws?.send("{\"type\":\"stop\"}") } catch (_: Exception) {}
        try { ws?.close(1000, "Stopped") } catch (_: Exception) {}
        ws = null
        try { okClient?.dispatcher?.executorService?.shutdown() } catch (_: Exception) {}
        okClient = null

        if (wasRunning || finalStatus.isNotBlank()) {
            publishState(
                LiveBroadcastState(
                    active = false,
                    mode = currentMode,
                    statusText = finalStatus.ifBlank { "待機中" },
                    watchUrl = currentState.watchUrl
                )
            )
        }
    }

    override fun onDestroy() {
        stopBroadcastInternal("ライブ配信を終了しました")
        super.onDestroy()
    }

    companion object {
        const val MODE_CAMERA = "camera"
        const val MODE_SCREEN = "screen"
        const val ACTION_START = "com.streamcast.app.live.START"
        const val ACTION_STOP = "com.streamcast.app.live.STOP"
        const val ACTION_SWITCH_CAMERA = "com.streamcast.app.live.SWITCH_CAM"
        const val ACTION_TOGGLE_MIC = "com.streamcast.app.live.TOGGLE_MIC"

        const val EXTRA_MODE = "mode"
        const val EXTRA_TITLE = "title"
        const val EXTRA_DESC = "desc"
        const val EXTRA_VISIBILITY = "visibility"
        const val EXTRA_SAVE_ARCHIVE = "save_archive"
        const val EXTRA_QUALITY_HEIGHT = "quality_height"
        const val EXTRA_WATCH_URL = "watch_url"
        const val EXTRA_FRONT_CAMERA = "front_camera"
        const val EXTRA_MIC_ENABLED = "mic_enabled"
        const val EXTRA_PROJECTION_CODE = "proj_code"
        const val EXTRA_PROJECTION_DATA = "proj_data"

        private const val CHANNEL_ID = "streamcast_live_broadcast"
        private const val NOTIF_ID = 4102

        @Volatile var previewSurface: Surface? = null
        @Volatile var currentState: LiveBroadcastState = LiveBroadcastState()
            private set

        private val listeners = CopyOnWriteArraySet<(LiveBroadcastState) -> Unit>()

        fun addListener(l: (LiveBroadcastState) -> Unit) {
            listeners.add(l)
            l(currentState)
        }

        fun removeListener(l: (LiveBroadcastState) -> Unit) {
            listeners.remove(l)
        }

        private fun publishState(st: LiveBroadcastState) {
            currentState = st
            Handler(Looper.getMainLooper()).post {
                listeners.forEach { try { it(st) } catch (_: Exception) {} }
            }
        }
    }
}
