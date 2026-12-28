package com.streamcast.app

import android.content.Intent
import androidx.test.core.app.ApplicationProvider
import com.streamcast.app.offline.OfflineActivity
import com.streamcast.app.player.CustomSubtitleEngine
import com.streamcast.app.player.SeekSpriteLoader
import com.streamcast.app.prefs.AppPrefs
import com.streamcast.app.tv.TvMainActivity
import com.streamcast.app.tv.TvPlayerActivity
import com.streamcast.app.tv.TvQrHelper
import com.streamcast.app.ui.ChannelActivity
import com.streamcast.app.ui.LiveActivity
import com.streamcast.app.ui.MainActivity
import com.streamcast.app.ui.PlaylistActivity
import com.streamcast.app.ui.QrActionResult
import com.streamcast.app.ui.QrScannerActivity
import com.streamcast.app.ui.RemoteActivity
import com.streamcast.app.ui.SearchActivity
import com.streamcast.app.ui.SettingsActivity
import com.streamcast.app.ui.StudioActivity
import com.streamcast.app.ui.WatchActivity
import org.junit.Assert.assertEquals
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.Robolectric
import org.robolectric.RobolectricTestRunner
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [34])
class ActivitySmokeTest {
    @Test fun testMainActivityAllTabs() {
        val c = Robolectric.buildActivity(MainActivity::class.java).create().start().resume()
        val act = c.get()
        act.findViewById<com.google.android.material.bottomnavigation.BottomNavigationView>(R.id.bottom_nav)?.apply {
            selectedItemId = R.id.nav_shorts
            selectedItemId = R.id.nav_offline
            selectedItemId = R.id.nav_library
            selectedItemId = R.id.nav_account
            selectedItemId = R.id.nav_home
        }
        c.pause().destroy()
    }

    @Test fun testWatchActivity() {
        val i = Intent().apply {
            putExtra(WatchActivity.EXTRA_VIDEO_ID, "test123")
            putExtra(WatchActivity.EXTRA_TITLE, "Test Video")
        }
        val c = Robolectric.buildActivity(WatchActivity::class.java, i).create().start().resume()
        assertEquals(android.view.View.GONE, c.get().findViewById<android.view.View>(R.id.watch_tablet_header).visibility)
        assertEquals(android.view.View.GONE, c.get().findViewById<android.view.View>(R.id.watch_sidebar_col).visibility)
        c.pause().destroy()
    }

    @Test fun testWatchActivityOfflineMode() {
        val i = Intent().apply {
            putExtra(WatchActivity.EXTRA_VIDEO_ID, "offline_missing")
            putExtra(WatchActivity.EXTRA_TITLE, "Offline Test")
            putExtra(WatchActivity.EXTRA_OFFLINE_MODE, true)
        }
        val c = Robolectric.buildActivity(WatchActivity::class.java, i).create().start().resume()
        assertEquals(android.view.View.GONE, c.get().findViewById<android.view.View>(R.id.watch_tablet_header).visibility)
        assertEquals(android.view.View.GONE, c.get().findViewById<android.view.View>(R.id.watch_sidebar_col).visibility)
        c.pause().destroy()
    }

    @Test fun testSearchActivity() {
        val c = Robolectric.buildActivity(SearchActivity::class.java).create().start().resume()
        c.pause().destroy()
    }

    @Test fun testSettingsActivity() {
        val c = Robolectric.buildActivity(SettingsActivity::class.java).create().start().resume()
        c.pause().destroy()
    }

    @Test fun testOfflineActivity() {
        val c = Robolectric.buildActivity(OfflineActivity::class.java).create().start().resume()
        c.pause().destroy()
    }

    @Test fun testLiveActivity() {
        val c = Robolectric.buildActivity(LiveActivity::class.java).create().start().resume()
        c.get().findViewById<android.view.View>(R.id.btn_live_toggle_mode)?.performClick()
        c.pause().destroy()
    }

    @Test fun testPlaylistActivity() {
        val c1 = Robolectric.buildActivity(PlaylistActivity::class.java).create().start().resume()
        c1.pause().destroy()

        val i = Intent().apply {
            putExtra(PlaylistActivity.EXTRA_PLAYLIST_ID, "pl_1")
            putExtra(PlaylistActivity.EXTRA_TITLE, "Test Playlist")
        }
        val c2 = Robolectric.buildActivity(PlaylistActivity::class.java, i).create().start().resume()
        c2.pause().destroy()
    }

    @Test fun testChannelActivity() {
        val i = Intent().apply {
            putExtra(ChannelActivity.EXTRA_CHANNEL_ID, "1")
            putExtra(ChannelActivity.EXTRA_CHANNEL_NAME, "Test Channel")
        }
        val c = Robolectric.buildActivity(ChannelActivity::class.java, i).create().start().resume()
        c.pause().destroy()
    }

    @Test fun testStudioActivity() {
        val c = Robolectric.buildActivity(StudioActivity::class.java).create().start().resume()
        c.get().findViewById<android.view.View>(R.id.btn_studio_toggle)?.performClick()
        c.pause().destroy()
    }

    @Test fun testRemoteActivity() {
        val c = Robolectric.buildActivity(RemoteActivity::class.java).create().start().resume()
        c.pause().destroy()
    }

    @Test fun testTvMainActivityDpad() {
        val c = Robolectric.buildActivity(TvMainActivity::class.java).create().start().resume()
        val act = c.get()
        act.dispatchKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, android.view.KeyEvent.KEYCODE_DPAD_RIGHT))
        act.dispatchKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, android.view.KeyEvent.KEYCODE_DPAD_LEFT))
        act.dispatchKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, android.view.KeyEvent.KEYCODE_DPAD_DOWN))
        act.dispatchKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, android.view.KeyEvent.KEYCODE_DPAD_UP))
        c.pause().destroy()
    }

    @Test fun testTvPlayerActivityDpad() {
        val i = Intent().apply {
            putExtra("video_id", "test123")
            putExtra("start_sec", -2.0)
            putStringArrayListExtra("shorts_ids", arrayListOf("test123", "test456"))
            putExtra("shorts_index", 0)
        }
        val c = Robolectric.buildActivity(TvPlayerActivity::class.java, i).create().start().resume()
        val act = c.get()
        // シークバー操作 -> 決定 -> ドック移動 -> シークバー戻り -> 戻る
        act.dispatchKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, android.view.KeyEvent.KEYCODE_DPAD_RIGHT))
        act.dispatchKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, android.view.KeyEvent.KEYCODE_DPAD_LEFT))
        act.dispatchKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, android.view.KeyEvent.KEYCODE_DPAD_DOWN))
        act.dispatchKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, android.view.KeyEvent.KEYCODE_DPAD_RIGHT))
        act.dispatchKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, android.view.KeyEvent.KEYCODE_DPAD_UP))
        act.dispatchKeyEvent(android.view.KeyEvent(android.view.KeyEvent.ACTION_DOWN, android.view.KeyEvent.KEYCODE_BACK))
        c.pause().destroy()
    }

    @Test fun testSeekSpriteVttParser() {
        val sample = """
            WEBVTT

            00:00:00.000 --> 00:00:05.000
            sprite.jpg#xywh=0,0,160,90

            00:00:05.000 --> 00:00:10.000
            sprite.jpg#xywh=160,0,160,90
        """.trimIndent()
        val cues = SeekSpriteLoader.parseSeekVtt(sample)
        assertEquals(2, cues.size)
        assertEquals(160, cues[1].x)
        assertEquals(90, cues[1].h)
        assertEquals(0, SeekSpriteLoader.findCueIndex(cues, 2.5))
        assertEquals(1, SeekSpriteLoader.findCueIndex(cues, 7.2))
    }

    @Test fun testLocalProgressPersistence() {
        val prefs = AppPrefs(ApplicationProvider.getApplicationContext())
        prefs.saveLocalProgress("vid_abc", 630.0, 1420.0)
        val map = prefs.getLocalProgressMap()
        assertEquals(630.0, map["vid_abc"]?.first ?: 0.0, 0.01)
        assertEquals(1420.0, map["vid_abc"]?.second ?: 0.0, 0.01)
    }

    @Test fun testTvQrBitmapGeneration() {
        val bmp = TvQrHelper.createQrBitmap("https://marumaru.tailbef534.ts.net/video/watch.html?id=abc123&party=wp_test1234", 256)
        org.junit.Assert.assertNotNull(bmp)
        assertEquals(256, bmp!!.width)
        assertEquals(256, bmp.height)
    }

    @Test fun testQrPayloadParser() {
        val wp = QrScannerActivity.parseQrPayload("https://marumaru.tailbef534.ts.net/video/watch.html?id=vid999&party=wp_room123")
        org.junit.Assert.assertTrue(wp is QrActionResult.WatchParty)
        assertEquals("vid999", (wp as QrActionResult.WatchParty).videoId)
        assertEquals("wp_room123", wp.roomId)

        val tv = QrScannerActivity.parseQrPayload("https://marumaru.tailbef534.ts.net/video/tv-activate.html?code=ABCD-EFGH")
        org.junit.Assert.assertTrue(tv is QrActionResult.TvLoginCode)
        assertEquals("ABCD-EFGH", (tv as QrActionResult.TvLoginCode).code)

        val pin = QrScannerActivity.parseQrPayload("488910")
        org.junit.Assert.assertTrue(pin is QrActionResult.TvPin)
        assertEquals("488910", (pin as QrActionResult.TvPin).pin)
    }

    @Test fun testQrScannerActivityLaunch() {
        val c = Robolectric.buildActivity(QrScannerActivity::class.java).create().start().resume()
        c.pause().destroy()
    }

    @Test fun testAuthTokenProtectsAgainstCookieSessionOverwrite() {
        val prefs = AppPrefs(ApplicationProvider.getApplicationContext())
        prefs.authToken = "eyJhbGciOiJIUzI1NiJ9.valid.signature"
        assertEquals("eyJhbGciOiJIUzI1NiJ9.valid.signature", prefs.authToken)
        // Webのダミー値による上書きは拒否されること
        prefs.authToken = "cookie-session"
        assertEquals("eyJhbGciOiJIUzI1NiJ9.valid.signature", prefs.authToken)
        prefs.clearSession()
        assertEquals("", prefs.authToken)
    }

    @Test fun testCustomSubtitleVttParser() {
        val sample = """
            WEBVTT

            00:00:01.200 --> 00:00:04.500
            <i>テスト字幕</i>
            2行目
        """.trimIndent()
        val cues = CustomSubtitleEngine.parseVtt(sample)
        assertEquals(1, cues.size)
        assertEquals("テスト字幕\n2行目", cues[0].text)
    }

    @Test
    @Config(sdk = [34], qualifiers = "sw600dp-w1280dp-h800dp-land")
    fun testTabletLandscapeAllMainActivitiesNoCrash() {
        val mainC = Robolectric.buildActivity(MainActivity::class.java).create().start().resume()
        mainC.get().findViewById<com.google.android.material.navigationrail.NavigationRailView>(R.id.tablet_nav_rail)?.apply {
            selectedItemId = R.id.nav_shorts
            selectedItemId = R.id.nav_offline
            selectedItemId = R.id.nav_library
            selectedItemId = R.id.nav_account
            selectedItemId = R.id.nav_home
        }
        mainC.pause().destroy()

        val watchIntent = Intent().apply {
            putExtra(WatchActivity.EXTRA_VIDEO_ID, "tablet_vid_1")
            putExtra(WatchActivity.EXTRA_TITLE, "Tablet Landscape Test")
        }
        val watchC = Robolectric.buildActivity(WatchActivity::class.java, watchIntent).create().start().resume()
        org.robolectric.shadows.ShadowLooper.idleMainLooper()
        val watchAct = watchC.get()
        // PCブラウザ風2カラムUI: ヘッダーと右サイドバーが表示され、プレイヤーはスクロール領域内へ配置されること
        assertEquals(android.view.View.VISIBLE, watchAct.findViewById<android.view.View>(R.id.watch_tablet_header).visibility)
        assertEquals(android.view.View.VISIBLE, watchAct.findViewById<android.view.View>(R.id.watch_sidebar_col).visibility)
        assertEquals(android.view.View.VISIBLE, watchAct.findViewById<android.view.View>(R.id.btn_tablet_theater).visibility)
        assertEquals(android.view.View.VISIBLE, watchAct.findViewById<android.view.View>(R.id.watch_scroll_player_slot).visibility)
        assertEquals(android.view.View.GONE, watchAct.findViewById<android.view.View>(R.id.watch_sticky_player_slot).visibility)
        // シアターモード切替 -> サイドバー非表示 & 再クリックで2カラム復帰
        watchAct.findViewById<android.view.View>(R.id.btn_tablet_theater).performClick()
        assertEquals(android.view.View.GONE, watchAct.findViewById<android.view.View>(R.id.watch_sidebar_col).visibility)
        watchAct.findViewById<android.view.View>(R.id.btn_tablet_theater).performClick()
        assertEquals(android.view.View.VISIBLE, watchAct.findViewById<android.view.View>(R.id.watch_sidebar_col).visibility)
        // 全画面切替 -> ヘッダー・サイドバー非表示 & プレイヤーは固定スロットへ移動し解除で復帰
        watchAct.findViewById<android.view.View>(R.id.btn_watch_fullscreen).performClick()
        assertEquals(android.view.View.GONE, watchAct.findViewById<android.view.View>(R.id.watch_tablet_header).visibility)
        assertEquals(android.view.View.GONE, watchAct.findViewById<android.view.View>(R.id.watch_sidebar_col).visibility)
        assertEquals(android.view.View.VISIBLE, watchAct.findViewById<android.view.View>(R.id.watch_sticky_player_slot).visibility)
        watchAct.findViewById<android.view.View>(R.id.btn_watch_fullscreen).performClick()
        assertEquals(android.view.View.VISIBLE, watchAct.findViewById<android.view.View>(R.id.watch_tablet_header).visibility)
        assertEquals(android.view.View.VISIBLE, watchAct.findViewById<android.view.View>(R.id.watch_sidebar_col).visibility)
        assertEquals(android.view.View.VISIBLE, watchAct.findViewById<android.view.View>(R.id.watch_scroll_player_slot).visibility)
        watchC.pause().destroy()

        val searchC = Robolectric.buildActivity(SearchActivity::class.java).create().start().resume()
        searchC.pause().destroy()

        val setC = Robolectric.buildActivity(SettingsActivity::class.java).create().start().resume()
        setC.pause().destroy()
    }

    @Test
    @Config(sdk = [34], qualifiers = "sw600dp-w800dp-h1280dp-port")
    fun testTabletPortraitWatchAndDiagPayload() {
        val watchIntent = Intent().apply {
            putExtra(WatchActivity.EXTRA_VIDEO_ID, "tablet_vid_2")
            putExtra(WatchActivity.EXTRA_TITLE, "Tablet Portrait Test")
        }
        val watchC = Robolectric.buildActivity(WatchActivity::class.java, watchIntent).create().start().resume()
        org.robolectric.shadows.ShadowLooper.idleMainLooper()
        watchC.pause().destroy()

        val payload = com.streamcast.app.diag.AppDiagReporter.buildPayload(
            ApplicationProvider.getApplicationContext(),
            "crash",
            "Sample tablet crash trace"
        )
        assertEquals("android-tablet", payload.getString("platform"))
        assertEquals("crash", payload.getString("level"))
    }
}
