package com.streamcast.app.ui

import android.view.View
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat

object WindowInsetsHelper {
    /**
     * Android 15 (targetSdk 35) の強制 Edge-to-Edge 環境で、ステータスバー・ノッチ・
     * ナビゲーションバーとアプリUIが重ならないよう安全にパディングを適用します。
     */
    fun applySystemBarPadding(
        view: View,
        applyTop: Boolean = true,
        applyBottom: Boolean = true,
        applyLeft: Boolean = true,
        applyRight: Boolean = true
    ) {
        val origLeft = view.paddingLeft
        val origTop = view.paddingTop
        val origRight = view.paddingRight
        val origBottom = view.paddingBottom
        ViewCompat.setOnApplyWindowInsetsListener(view) { v, insets ->
            val bars = insets.getInsets(
                WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout()
            )
            v.setPadding(
                if (applyLeft) origLeft + bars.left else origLeft,
                if (applyTop) origTop + bars.top else origTop,
                if (applyRight) origRight + bars.right else origRight,
                if (applyBottom) origBottom + bars.bottom else origBottom
            )
            insets
        }
        ViewCompat.requestApplyInsets(view)
    }
}
