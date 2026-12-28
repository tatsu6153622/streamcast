package com.streamcast.app.offline

import android.os.Bundle
import androidx.appcompat.app.AppCompatActivity
import com.streamcast.app.ui.WatchActivity

/**
 * 後方互換ラッパー: オフライン再生は常に通常の動画視聴画面 (WatchActivity の完全オリジナルプレイヤー) へ転送する。
 */
class OfflinePlayerActivity : AppCompatActivity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val vid = intent.getStringExtra("video_id") ?: ""
        val title = intent.getStringExtra("title") ?: ""
        if (vid.isNotBlank()) {
            WatchActivity.openOffline(this, vid, title)
        }
        finish()
    }
}
