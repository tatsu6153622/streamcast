package com.streamcast.app.ui

import android.app.Activity
import android.os.Handler
import android.os.Looper
import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import android.view.animation.DecelerateInterpolator
import android.widget.TextView
import com.streamcast.app.R

/**
 * YouTube / TVer 風のシネマティック起動画面オーバーレイ。
 * ロゴのスケール＆フェードイン + スリム進捗バーを表示し、初期読み込み完了後に滑らかにフェードアウトします。
 */
class LaunchSplashHelper private constructor(
    private val activity: Activity,
    private val rootView: View
) {
    private val handler = Handler(Looper.getMainLooper())
    private val shownAt = System.currentTimeMillis()
    private var dismissed = false

    fun dismiss(minDisplayMs: Long = 850L) {
        if (dismissed || activity.isDestroyed || activity.isFinishing) return
        dismissed = true
        val delay = (minDisplayMs - (System.currentTimeMillis() - shownAt)).coerceAtLeast(0L)
        handler.postDelayed({
            if (activity.isDestroyed || activity.isFinishing) return@postDelayed
            rootView.animate()
                .alpha(0f)
                .scaleX(1.03f)
                .scaleY(1.03f)
                .setDuration(300L)
                .withEndAction {
                    (rootView.parent as? ViewGroup)?.removeView(rootView)
                }
                .start()
        }, delay)
    }

    companion object {
        fun attach(activity: Activity, isTv: Boolean = false): LaunchSplashHelper {
            val content = activity.findViewById<ViewGroup>(android.R.id.content)
            val splash = LayoutInflater.from(activity).inflate(R.layout.view_launch_splash, content, false)
            if (isTv) {
                splash.findViewById<TextView>(R.id.tv_splash_brand_accent)?.text = "TV"
            }
            content.addView(splash)

            val emblem = splash.findViewById<View>(R.id.iv_splash_emblem)
            val wordmark = splash.findViewById<View>(R.id.splash_wordmark_row)
            emblem?.apply {
                alpha = 0f
                scaleX = 0.78f
                scaleY = 0.78f
                animate().alpha(1f).scaleX(1f).scaleY(1f).setDuration(380L)
                    .setInterpolator(DecelerateInterpolator()).start()
            }
            wordmark?.apply {
                alpha = 0f
                translationY = 18f
                animate().alpha(1f).translationY(0f).setStartDelay(110L).setDuration(380L)
                    .setInterpolator(DecelerateInterpolator()).start()
            }

            val helper = LaunchSplashHelper(activity, splash)
            helper.handler.postDelayed({ helper.dismiss(0L) }, 2200L)
            return helper
        }
    }
}
