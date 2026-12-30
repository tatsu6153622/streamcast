package com.streamcast.app.ui

import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.net.Uri
import android.os.Bundle
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.TextPaint
import android.text.method.LinkMovementMethod
import android.text.style.ClickableSpan
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.Button
import android.widget.LinearLayout
import android.widget.ScrollView
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import com.streamcast.app.R

/**
 * StreamCast 外の外部サイトへ移動する直前に必ず経由するネイティブ確認画面。
 * http / https 以外の危険なスキームは拒否し、移動先ドメインとフル URL を明示した上で外部ブラウザを開く。
 */
class ExternalLinkActivity : AppCompatActivity() {

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val rawUrl = intent.getStringExtra(EXTRA_URL)?.trim().orEmpty()
        val parsed = parseSafeHttpUri(rawUrl)
        if (parsed == null) {
            Toast.makeText(this, "安全でない、または無効なリンクのため開けません", Toast.LENGTH_SHORT).show()
            finish()
            return
        }

        val dm = resources.displayMetrics
        fun dp(v: Int): Int = (v * dm.density).toInt()

        val root = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setBackgroundColor(Color.parseColor("#070B14"))
            layoutParams = ViewGroup.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                ViewGroup.LayoutParams.MATCH_PARENT
            )
        }
        WindowInsetsHelper.applySystemBarPadding(root, applyTop = true, applyBottom = true)

        // 上部バー
        val topBar = LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setBackgroundColor(Color.parseColor("#0B111E"))
            setPadding(dp(12), dp(12), dp(16), dp(12))
        }
        val btnBackTop = TextView(this).apply {
            text = "← 戻る"
            setTextColor(Color.parseColor("#38BDF8"))
            textSize = 14f
            setTypeface(null, Typeface.BOLD)
            setPadding(dp(4), dp(4), dp(12), dp(4))
            setOnClickListener { finish() }
        }
        val titleTop = TextView(this).apply {
            text = "外部サイトへの移動確認"
            setTextColor(Color.WHITE)
            textSize = 15f
            setTypeface(null, Typeface.BOLD)
        }
        topBar.addView(btnBackTop)
        topBar.addView(titleTop)
        root.addView(topBar)

        val scroll = ScrollView(this).apply {
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                0,
                1f
            )
        }
        val cardWrap = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(18), dp(28), dp(18), dp(24))
        }
        val card = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(20), dp(22), dp(20), dp(22))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#111827"))
                cornerRadius = dp(16).toFloat()
                setStroke(dp(1), Color.parseColor("#25324A"))
            }
        }

        val warnBadge = TextView(this).apply {
            text = "外部リンク警告"
            setTextColor(Color.parseColor("#FBBF24"))
            textSize = 11f
            setTypeface(null, Typeface.BOLD)
            setPadding(dp(10), dp(4), dp(10), dp(4))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#29F59E0B"))
                cornerRadius = dp(99).toFloat()
                setStroke(dp(1), Color.parseColor("#66F59E0B"))
            }
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.WRAP_CONTENT,
                ViewGroup.LayoutParams.WRAP_CONTENT
            )
        }
        card.addView(warnBadge)

        val heading = TextView(this).apply {
            text = "StreamCast 外のページへ移動しようとしています"
            setTextColor(Color.WHITE)
            textSize = 18f
            setTypeface(null, Typeface.BOLD)
            setPadding(0, dp(12), 0, dp(6))
        }
        card.addView(heading)

        val sub = TextView(this).apply {
            text = "ここから先は StreamCast の管理外の外部サイトです。信頼できるリンク先であることを確認してから進んでください。"
            setTextColor(Color.parseColor("#94A3B8"))
            textSize = 13f
            setLineSpacing(dp(3).toFloat(), 1f)
            setPadding(0, 0, 0, dp(16))
        }
        card.addView(sub)

        val urlBox = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(dp(14), dp(14), dp(14), dp(14))
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#070C17"))
                cornerRadius = dp(12).toFloat()
                setStroke(dp(1), Color.parseColor("#1E293B"))
            }
        }
        val hostLabel = TextView(this).apply {
            text = "移動先ドメイン: ${parsed.host.orEmpty()}"
            setTextColor(Color.parseColor("#38BDF8"))
            textSize = 13f
            setTypeface(Typeface.MONOSPACE, Typeface.BOLD)
        }
        val fullUrlView = TextView(this).apply {
            text = parsed.toString()
            setTextColor(Color.parseColor("#E2E8F0"))
            textSize = 12f
            typeface = Typeface.MONOSPACE
            setTextIsSelectable(true)
            setPadding(0, dp(8), 0, 0)
        }
        urlBox.addView(hostLabel)
        urlBox.addView(fullUrlView)
        card.addView(urlBox)

        val btnRow = LinearLayout(this).apply {
            orientation = LinearLayout.VERTICAL
            setPadding(0, dp(20), 0, 0)
        }
        val btnProceed = Button(this).apply {
            text = "外部ブラウザで開く"
            setTextColor(Color.parseColor("#050A14"))
            textSize = 14f
            setTypeface(null, Typeface.BOLD)
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#00A8E1"))
                cornerRadius = dp(12).toFloat()
            }
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(46)
            )
            setOnClickListener {
                try {
                    startActivity(Intent(Intent.ACTION_VIEW, parsed))
                } catch (_: Exception) {
                    Toast.makeText(this@ExternalLinkActivity, "ブラウザを開けませんでした", Toast.LENGTH_SHORT).show()
                }
            }
        }
        val btnCancel = Button(this).apply {
            text = "StreamCast に戻る"
            setTextColor(Color.WHITE)
            textSize = 14f
            background = GradientDrawable().apply {
                setColor(Color.parseColor("#1E293B"))
                cornerRadius = dp(12).toFloat()
            }
            layoutParams = LinearLayout.LayoutParams(
                ViewGroup.LayoutParams.MATCH_PARENT,
                dp(44)
            ).apply { topMargin = dp(10) }
            setOnClickListener { finish() }
        }
        btnRow.addView(btnProceed)
        btnRow.addView(btnCancel)
        card.addView(btnRow)

        cardWrap.addView(card)
        scroll.addView(cardWrap)
        root.addView(scroll)
        setContentView(root)
    }

    companion object {
        private const val EXTRA_URL = "external_url"
        private val URL_REGEX = Regex("""https?://[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+""", RegexOption.IGNORE_CASE)
        private val TRIM_TRAIL = Regex("""[.,;:!?)\]]+$""")

        fun parseSafeHttpUri(raw: String): Uri? {
            val trimmed = raw.trim()
            if (trimmed.isBlank()) return null
            val uri = try { Uri.parse(trimmed) } catch (_: Exception) { return null }
            val scheme = uri.scheme?.lowercase() ?: return null
            if (scheme != "http" && scheme != "https") return null
            if (uri.host.isNullOrBlank()) return null
            return uri
        }

        fun open(context: Context, url: String) {
            if (parseSafeHttpUri(url) == null) return
            context.startActivity(Intent(context, ExternalLinkActivity::class.java).apply {
                putExtra(EXTRA_URL, url)
            })
        }

        /**
         * 概要欄の URL を安全にリンク化し、長すぎる URL は表示省略する。
         * 同一 StreamCast サーバーの動画リンクはアプリ内再生、外部リンクは必ず ExternalLinkActivity を経由する。
         */
        fun applyLinkifiedText(
            textView: TextView,
            rawText: String,
            serverUrl: String,
            maxUrlLen: Int = 34,
            onPlainTap: (() -> Unit)? = null
        ) {
            val serverHost = try { Uri.parse(serverUrl).host?.lowercase().orEmpty() } catch (_: Exception) { "" }
            val ssb = SpannableStringBuilder()
            var lastIdx = 0
            var linkClickedRecently = false

            for (m in URL_REGEX.findAll(rawText)) {
                val start = m.range.first
                if (start > lastIdx) {
                    ssb.append(rawText.substring(lastIdx, start))
                }
                var rawUrl = m.value
                var trailing = ""
                while (rawUrl.isNotEmpty()) {
                    val tm = TRIM_TRAIL.find(rawUrl) ?: break
                    val cut = tm.value
                    if (cut == ")" && rawUrl.count { it == '(' } >= rawUrl.count { it == ')' }) break
                    trailing = cut + trailing
                    rawUrl = rawUrl.dropLast(cut.length)
                }

                val safeUri = parseSafeHttpUri(rawUrl)
                if (safeUri != null) {
                    val compact = rawUrl.replace(Regex("^https?://(?:www\\.)?", RegexOption.IGNORE_CASE), "")
                    val display = if (compact.length > maxUrlLen) compact.take(maxUrlLen - 1) + "…" else compact
                    val spanStart = ssb.length
                    ssb.append(display)
                    val spanEnd = ssb.length
                    val targetHref = safeUri.toString()
                    ssb.setSpan(object : ClickableSpan() {
                        override fun onClick(widget: View) {
                            linkClickedRecently = true
                            val ctx = widget.context
                            val host = safeUri.host?.lowercase().orEmpty()
                            if (serverHost.isNotBlank() && host == serverHost && safeUri.path?.contains("/watch.html") == true) {
                                val vid = safeUri.getQueryParameter("id")?.trim().orEmpty()
                                if (vid.isNotBlank()) {
                                    WatchActivity.open(ctx, vid, "")
                                    return
                                }
                            }
                            open(ctx, targetHref)
                        }

                        override fun updateDrawState(ds: TextPaint) {
                            ds.color = Color.parseColor("#38BDF8")
                            ds.isUnderlineText = true
                        }
                    }, spanStart, spanEnd, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
                    if (trailing.isNotEmpty()) ssb.append(trailing)
                } else {
                    ssb.append(m.value)
                }
                lastIdx = m.range.last + 1
            }
            if (lastIdx < rawText.length) {
                ssb.append(rawText.substring(lastIdx))
            }

            textView.text = ssb
            textView.movementMethod = LinkMovementMethod.getInstance()
            textView.highlightColor = Color.TRANSPARENT
            if (onPlainTap != null) {
                textView.setOnClickListener {
                    if (linkClickedRecently) {
                        linkClickedRecently = false
                        return@setOnClickListener
                    }
                    onPlainTap()
                }
            }
        }
    }
}
