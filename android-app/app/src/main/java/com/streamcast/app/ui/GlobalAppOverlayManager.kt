package com.streamcast.app.ui

import android.app.Activity
import android.app.Application
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.graphics.drawable.GradientDrawable
import android.os.Bundle
import android.text.TextUtils
import android.view.Gravity
import android.view.View
import android.view.ViewGroup
import android.widget.FrameLayout
import android.widget.ImageButton
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.core.app.NotificationCompat
import com.streamcast.app.R
import com.streamcast.app.StreamCastApp
import com.streamcast.app.audio.NotificationSoundPlayer
import com.streamcast.app.audio.NotificationSoundPlayer.SoundKind
import com.streamcast.app.network.PresenceSessionManager
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.network.WatchPartySessionManager
import com.streamcast.app.network.WpAutoJoinItem
import com.streamcast.app.network.WpInviteItem
import com.streamcast.app.offline.OfflinePlayerActivity
import com.streamcast.app.player.MiniPlayerHolder
import com.streamcast.app.prefs.AppPrefs
import com.streamcast.app.tv.TvMainActivity
import com.streamcast.app.tv.TvPlayerActivity
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.lang.ref.WeakReference

/**
 * アプリ内の全ページで以下を統一提供するグローバルマネージャ:
 * 1. どのページへ移動しても画面下部に「動画再生中ミニプレイヤーバー」を表示 (MainActivity 以外の全画面にも自動配置)
 * 2. 同一アカウント他端末からの Watch Party 即時開始 (wp_auto_join) をどの画面でも即時実行
 * 3. フレンドからの Watch Party 招待 (wp_invite_received) をどの画面でも承認ダイアログで表示
 */
object GlobalAppOverlayManager : Application.ActivityLifecycleCallbacks {

    private const val OVERLAY_TAG = "sc_global_mini_bar_v1"
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.Main)

    private var appContext: Context? = null
    private var currentActivityRef: WeakReference<Activity>? = null
    private var activeInviteDialog: AlertDialog? = null
    private var activeInviteId: String = ""

    private fun postBackgroundSocialNotification(title: String, body: String, openIntent: Intent) {
        val ctx = appContext ?: return
        try {
            val nm = ctx.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            val pi = PendingIntent.getActivity(
                ctx,
                (System.currentTimeMillis() and 0x7FFF).toInt(),
                openIntent.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_CLEAR_TOP),
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            val notif = NotificationCompat.Builder(ctx, StreamCastApp.CHANNEL_SOCIAL)
                .setSmallIcon(R.drawable.ic_play)
                .setContentTitle(title)
                .setContentText(body)
                .setPriority(NotificationCompat.PRIORITY_HIGH)
                .setAutoCancel(true)
                .setContentIntent(pi)
                .build()
            nm.notify(4201, notif)
        } catch (_: Exception) {}
    }

    private val miniListener: (MiniPlayerHolder.State) -> Unit = { st ->
        val act = currentActivityRef?.get()
        if (act != null && !act.isFinishing && !act.isDestroyed) {
            act.runOnUiThread { updateOverlayForActivity(act, st) }
        }
    }

    private val presenceListener = object : PresenceSessionManager.Listener {
        override fun onWpAutoJoin(item: WpAutoJoinItem) {
            val act = currentActivityRef?.get() ?: return
            if (act.isFinishing || act.isDestroyed) return
            if (WatchPartySessionManager.isActive() &&
                WatchPartySessionManager.roomId == item.roomId &&
                WatchPartySessionManager.videoId == item.videoId
            ) return
            NotificationSoundPlayer.play(SoundKind.JOIN, context = act)
            Toast.makeText(act, "${item.fromDeviceName} から Watch Party を開始します", Toast.LENGTH_SHORT).show()
            WatchActivity.openParty(act, item.videoId, item.videoTitle, item.roomId)
        }

        override fun onWpInviteReceived(item: WpInviteItem) {
            val act = currentActivityRef?.get()
            if (act == null || act.isFinishing || act.isDestroyed) {
                NotificationSoundPlayer.play(SoundKind.INVITE)
                appContext?.let { ctx ->
                    val intent = Intent(ctx, MainActivity::class.java)
                    postBackgroundSocialNotification(
                        "Watch Party の招待が届きました",
                        "${item.fromName} さん: ${item.videoTitle}",
                        intent
                    )
                }
                return
            }
            if (activeInviteId == item.inviteId && activeInviteDialog?.isShowing == true) return
            NotificationSoundPlayer.play(SoundKind.INVITE, context = act)
            try { activeInviteDialog?.dismiss() } catch (_: Exception) {}
            activeInviteId = item.inviteId
            val prefs = AppPrefs(act)
            val api = StreamCastApi(prefs)
            activeInviteDialog = AlertDialog.Builder(act)
                .setTitle("Watch Party の招待が届きました")
                .setMessage("${item.fromName} さんから一緒に視聴する招待です。\n\n動画: ${item.videoTitle}\n\n「承認して参加」を押すとウォッチパーティが始まります。")
                .setPositiveButton("承認して参加") { _, _ ->
                    activeInviteId = ""
                    scope.launch {
                        val (ok, obj, err) = withContext(Dispatchers.IO) {
                            api.respondWatchPartyInvite(item.inviteId, accept = true)
                        }
                        if (ok && obj != null) {
                            val rid = obj.optString("roomId", item.roomId)
                            val vid = obj.optString("videoId", item.videoId)
                            val vTitle = obj.optString("videoTitle", item.videoTitle)
                            WatchActivity.openParty(act, vid, vTitle, rid)
                        } else {
                            Toast.makeText(act, err.ifBlank { "参加できませんでした" }, Toast.LENGTH_SHORT).show()
                        }
                    }
                }
                .setNegativeButton("辞退") { _, _ ->
                    activeInviteId = ""
                    scope.launch {
                        withContext(Dispatchers.IO) { api.respondWatchPartyInvite(item.inviteId, accept = false) }
                        Toast.makeText(act, "招待を辞退しました", Toast.LENGTH_SHORT).show()
                    }
                }
                .setCancelable(true)
                .show()
        }

        override fun onWpInviteResolved(inviteId: String) {
            if (inviteId.isBlank() || inviteId == activeInviteId) {
                try { activeInviteDialog?.dismiss() } catch (_: Exception) {}
                activeInviteDialog = null
                activeInviteId = ""
            }
        }

        override fun onWpInviteResult(accepted: Boolean, responderName: String) {
            val act = currentActivityRef?.get() ?: return
            if (act.isFinishing || act.isDestroyed) return
            NotificationSoundPlayer.play(if (accepted) SoundKind.JOIN else SoundKind.SUBTLE, context = act)
            val msg = if (accepted) "${responderName} さんが Watch Party に参加しました！" else "${responderName} さんが招待を辞退しました"
            Toast.makeText(act, msg, Toast.LENGTH_LONG).show()
        }

        override fun onFriendNotification(message: String) {
            val isRequest = message.contains("申請")
            val act = currentActivityRef?.get()
            if (act == null || act.isFinishing || act.isDestroyed) {
                NotificationSoundPlayer.play(if (isRequest) SoundKind.FRIEND else SoundKind.JOIN)
                appContext?.let { ctx ->
                    postBackgroundSocialNotification("StreamCast フレンド通知", message, Intent(ctx, MainActivity::class.java))
                }
                return
            }
            NotificationSoundPlayer.play(if (isRequest) SoundKind.FRIEND else SoundKind.JOIN, context = act)
            Toast.makeText(act, message, Toast.LENGTH_LONG).show()
        }
    }

    fun install(app: Application) {
        appContext = app.applicationContext
        app.registerActivityLifecycleCallbacks(this)
        MiniPlayerHolder.addListener(miniListener)
        PresenceSessionManager.addListener(presenceListener)
    }

    private fun shouldAttachMiniBar(activity: Activity): Boolean {
        return activity !is WatchActivity &&
            activity !is OfflinePlayerActivity &&
            activity !is com.streamcast.app.audio.MusicPlayerActivity &&
            activity !is TvPlayerActivity &&
            activity !is TvMainActivity &&
            activity !is MainActivity &&
            activity !is BroadcastActivity &&
            activity !is QrScannerActivity
    }

    override fun onActivityResumed(activity: Activity) {
        currentActivityRef = WeakReference(activity)
        PresenceSessionManager.ensureConnected()
        if (shouldAttachMiniBar(activity)) {
            updateOverlayForActivity(activity, MiniPlayerHolder.currentState())
        }
    }

    override fun onActivityPaused(activity: Activity) {
        if (currentActivityRef?.get() === activity) {
            try { activeInviteDialog?.dismiss() } catch (_: Exception) {}
            activeInviteDialog = null
        }
    }

    override fun onActivityCreated(activity: Activity, savedInstanceState: Bundle?) {}
    override fun onActivityStarted(activity: Activity) {}
    override fun onActivityStopped(activity: Activity) {}
    override fun onActivitySaveInstanceState(activity: Activity, outState: Bundle) {}
    override fun onActivityDestroyed(activity: Activity) {}

    private fun updateOverlayForActivity(activity: Activity, st: MiniPlayerHolder.State) {
        if (!shouldAttachMiniBar(activity)) return
        val content = activity.findViewById<ViewGroup>(android.R.id.content) ?: return
        var bar = content.findViewWithTag<LinearLayout>(OVERLAY_TAG)

        if (!st.active) {
            bar?.visibility = View.GONE
            return
        }

        val density = activity.resources.displayMetrics.density
        fun dp(v: Int) = (v * density).toInt()

        if (bar == null) {
            bar = LinearLayout(activity).apply {
                tag = OVERLAY_TAG
                orientation = LinearLayout.HORIZONTAL
                gravity = Gravity.CENTER_VERTICAL
                setPadding(dp(14), dp(8), dp(8), dp(8))
                elevation = dp(10).toFloat()
                background = GradientDrawable().apply {
                    setColor(Color.parseColor("#F2111B2E"))
                    cornerRadius = dp(14).toFloat()
                    setStroke(dp(1), Color.parseColor("#5500A8E1"))
                }
                val lp = FrameLayout.LayoutParams(
                    ViewGroup.LayoutParams.MATCH_PARENT,
                    dp(58),
                    Gravity.BOTTOM
                ).apply {
                    leftMargin = dp(10)
                    rightMargin = dp(10)
                    bottomMargin = dp(14)
                }
                layoutParams = lp

                val infoCol = LinearLayout(activity).apply {
                    orientation = LinearLayout.VERTICAL
                    layoutParams = LinearLayout.LayoutParams(0, ViewGroup.LayoutParams.WRAP_CONTENT, 1f)
                }
                val tvTitle = TextView(activity).apply {
                    id = View.generateViewId()
                    tag = "title"
                    setTextColor(Color.WHITE)
                    textSize = 13f
                    maxLines = 1
                    ellipsize = TextUtils.TruncateAt.END
                }
                val tvSub = TextView(activity).apply {
                    id = View.generateViewId()
                    tag = "sub"
                    setTextColor(Color.parseColor("#94A3B8"))
                    textSize = 11f
                    maxLines = 1
                    ellipsize = TextUtils.TruncateAt.END
                }
                infoCol.addView(tvTitle)
                infoCol.addView(tvSub)
                addView(infoCol)

                val btnToggle = ImageButton(activity).apply {
                    tag = "toggle"
                    layoutParams = LinearLayout.LayoutParams(dp(40), dp(40))
                    setBackgroundColor(Color.TRANSPARENT)
                    setColorFilter(Color.WHITE)
                    setImageResource(R.drawable.ic_pause)
                    setOnClickListener {
                        if (WatchPartySessionManager.isActive() && !WatchPartySessionManager.isHost) {
                            Toast.makeText(activity, "同時視聴中: 操作はホストのみ可能です", Toast.LENGTH_SHORT).show()
                            return@setOnClickListener
                        }
                        MiniPlayerHolder.togglePlayPause()
                    }
                }
                addView(btnToggle)

                val btnClose = ImageButton(activity).apply {
                    tag = "close"
                    layoutParams = LinearLayout.LayoutParams(dp(38), dp(38))
                    setBackgroundColor(Color.TRANSPARENT)
                    setColorFilter(Color.parseColor("#94A3B8"))
                    setImageResource(R.drawable.ic_close)
                    setOnClickListener { MiniPlayerHolder.stopAndRelease() }
                }
                addView(btnClose)

                setOnClickListener {
                    val cur = MiniPlayerHolder.currentState()
                    if (!cur.active) return@setOnClickListener
                    if (cur.partyRoomId.isNotBlank() && WatchPartySessionManager.isActive()) {
                        WatchActivity.openParty(activity, cur.videoId, cur.title, cur.partyRoomId)
                    } else if (cur.isOffline) {
                        WatchActivity.openOffline(activity, cur.videoId, cur.title)
                    } else {
                        WatchActivity.open(activity, cur.videoId, cur.title)
                    }
                }
            }
            content.addView(bar)
        }

        val wpPrefix = if (WatchPartySessionManager.isActive()) "Watch Party · " else ""
        val playTxt = if (st.isPlaying) "再生中" else "一時停止中"
        bar.findViewWithTag<TextView>("title")?.text = st.title.ifBlank { "再生中" }
        bar.findViewWithTag<TextView>("sub")?.text = "${wpPrefix}${st.uploader.ifBlank { "StreamCast" }} · $playTxt（タップで戻る）"
        bar.findViewWithTag<ImageButton>("toggle")?.setImageResource(if (st.isPlaying) R.drawable.ic_pause else R.drawable.ic_play)
        bar.visibility = View.VISIBLE
    }
}
