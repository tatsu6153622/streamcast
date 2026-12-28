package com.streamcast.app.tv

import androidx.appcompat.app.AlertDialog
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Color
import android.graphics.Typeface
import android.view.Gravity
import android.widget.ImageView
import android.widget.LinearLayout
import android.widget.TextView
import com.google.zxing.BarcodeFormat
import com.google.zxing.EncodeHintType
import com.google.zxing.qrcode.QRCodeWriter
import com.google.zxing.qrcode.decoder.ErrorCorrectionLevel
import com.streamcast.app.R

/**
 * TV画面向け QRコード生成 & 横並び見やすさ重視ダイアログユーティリティ
 * (ウォッチパーティー招待 / TVかんたんログイン共通)
 */
object TvQrHelper {

    fun createQrBitmap(content: String, sizePx: Int = 512): Bitmap? {
        if (content.isBlank()) return null
        return try {
            val hints = mapOf(
                EncodeHintType.CHARACTER_SET to "UTF-8",
                EncodeHintType.ERROR_CORRECTION to ErrorCorrectionLevel.M,
                EncodeHintType.MARGIN to 2
            )
            val matrix = QRCodeWriter().encode(content, BarcodeFormat.QR_CODE, sizePx, sizePx, hints)
            val w = matrix.width
            val h = matrix.height
            val pixels = IntArray(w * h)
            for (y in 0 until h) {
                val offset = y * w
                for (x in 0 until w) {
                    pixels[offset + x] = if (matrix[x, y]) Color.BLACK else Color.WHITE
                }
            }
            Bitmap.createBitmap(pixels, w, h, Bitmap.Config.ARGB_8888)
        } catch (_: Exception) {
            null
        }
    }

    /**
     * 左にクワイエットゾーン付きQRコード、右にコード大きく表示＋URL表示の
     * TV大画面向けカスタムビューを構築する。
     */
    fun buildTvQrContentView(
        context: Context,
        qrUrl: String,
        codeLabel: String,
        codeValue: String,
        subtitle: String,
        footerNote: String
    ): LinearLayout {
        val d = context.resources.displayMetrics.density
        fun dp(v: Int) = (v * d).toInt()

        val root = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(22), dp(18), dp(22), dp(14))
        }

        // 左: 白背景フレーム付き QRコード (スマホカメラで確実に認識)
        val qrFrame = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            setBackgroundColor(Color.WHITE)
            setPadding(dp(10), dp(10), dp(10), dp(10))
        }
        val qrView = ImageView(context).apply {
            layoutParams = LinearLayout.LayoutParams(dp(188), dp(188))
            scaleType = ImageView.ScaleType.FIT_CENTER
            contentDescription = "QRコード"
        }
        createQrBitmap(qrUrl, 512)?.let { qrView.setImageBitmap(it) }
        qrFrame.addView(qrView)
        root.addView(qrFrame)

        // 右: 従来通りコード表示 + URL + 説明
        val infoCol = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f).apply {
                marginStart = dp(20)
            }
        }
        if (subtitle.isNotBlank()) {
            infoCol.addView(TextView(context).apply {
                text = subtitle
                setTextColor(0xFFCBD5E1.toInt())
                textSize = 12.5f
            })
        }
        infoCol.addView(TextView(context).apply {
            text = codeLabel
            setTextColor(0xFF94A3B8.toInt())
            textSize = 11f
            setPadding(0, dp(10), 0, dp(4))
        })
        infoCol.addView(TextView(context).apply {
            text = codeValue
            setTextColor(0xFF38BDF8.toInt())
            textSize = if (codeValue.length <= 10) 28f else 20f
            typeface = Typeface.MONOSPACE
            setTypeface(typeface, Typeface.BOLD)
            setPadding(dp(14), dp(8), dp(14), dp(8))
            setBackgroundResource(R.drawable.bg_card_rounded)
        })
        infoCol.addView(TextView(context).apply {
            text = qrUrl
            setTextColor(0xFF7DD3FC.toInt())
            textSize = 11f
            setPadding(0, dp(10), 0, 0)
        })
        if (footerNote.isNotBlank()) {
            infoCol.addView(TextView(context).apply {
                text = footerNote
                setTextColor(0xFF94A3B8.toInt())
                textSize = 11f
                setPadding(0, dp(8), 0, 0)
            })
        }
        root.addView(infoCol)
        return root
    }

    fun showWatchPartyDialog(
        context: Context,
        roomId: String,
        fullUrl: String,
        videoTitle: String,
        primaryActionLabel: String? = null,
        onPrimaryAction: (() -> Unit)? = null,
        neutralActionLabel: String? = null,
        onNeutralAction: (() -> Unit)? = null
    ): AlertDialog {
        val view = buildTvQrContentView(
            context = context,
            qrUrl = fullUrl,
            codeLabel = "ルームコード（手入力でも参加可能）",
            codeValue = roomId,
            subtitle = "スマホのカメラまたはスマホアプリのQRリーダーで読み込むと、\n「$videoTitle」の同時視聴にすぐ参加できます。",
            footerNote = "このTVも同時視聴ルームに参加中です。スマホから読み込むと即同期されます。"
        )
        val b = AlertDialog.Builder(context)
            .setTitle("ウォッチパーティー（同時視聴中）")
            .setView(view)
            .setNegativeButton("閉じる", null)
        if (!primaryActionLabel.isNullOrBlank() && onPrimaryAction != null) {
            b.setPositiveButton(primaryActionLabel) { _, _ -> onPrimaryAction() }
        }
        if (!neutralActionLabel.isNullOrBlank() && onNeutralAction != null) {
            b.setNeutralButton(neutralActionLabel) { _, _ -> onNeutralAction() }
        }
        return b.show()
    }
}
