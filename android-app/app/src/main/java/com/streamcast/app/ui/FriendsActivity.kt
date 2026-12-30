package com.streamcast.app.ui

import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.graphics.Color
import android.os.Bundle
import android.view.Gravity
import android.view.View
import android.widget.Button
import android.widget.LinearLayout
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import com.streamcast.app.databinding.ActivityFriendsBinding
import com.streamcast.app.network.PresenceSessionManager
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.network.WatchPartySessionManager
import com.streamcast.app.player.MiniPlayerHolder
import com.streamcast.app.prefs.AppPrefs
import kotlinx.coroutines.launch

class FriendsActivity : AppCompatActivity() {

    private lateinit var binding: ActivityFriendsBinding
    private lateinit var prefs: AppPrefs
    private lateinit var api: StreamCastApi

    private var targetVideoId: String = ""
    private var targetVideoTitle: String = ""
    private var targetRoomId: String = ""
    private var suppressSwitchSave = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = AppPrefs(this)
        api = StreamCastApi(prefs)
        binding = ActivityFriendsBinding.inflate(layoutInflater)
        setContentView(binding.root)
        WindowInsetsHelper.applySystemBarPadding(binding.friendsRoot)

        targetVideoId = intent.getStringExtra(EXTRA_VIDEO_ID) ?: ""
        targetVideoTitle = intent.getStringExtra(EXTRA_VIDEO_TITLE) ?: ""
        targetRoomId = intent.getStringExtra(EXTRA_ROOM_ID) ?: ""

        binding.btnFrBack.setOnClickListener { finish() }
        binding.btnFrRefresh.setOnClickListener { loadAll() }
        binding.btnFrCopyCode.setOnClickListener {
            val code = binding.tvFrMyCode.text.toString().trim()
            if (code.isNotBlank() && code != "---") {
                val cm = getSystemService(Context.CLIPBOARD_SERVICE) as ClipboardManager
                cm.setPrimaryClip(ClipData.newPlainText("StreamCast Friend Code", code))
                Toast.makeText(this, "フレンドコードをコピーしました", Toast.LENGTH_SHORT).show()
            }
        }
        binding.btnFrAddSend.setOnClickListener {
            val q = binding.etFrAdd.text.toString().trim()
            if (q.isBlank()) return@setOnClickListener
            lifecycleScope.launch {
                val (ok, msg) = api.sendFriendRequest(q)
                Toast.makeText(this@FriendsActivity, msg, Toast.LENGTH_LONG).show()
                if (ok) {
                    binding.etFrAdd.setText("")
                    loadAll()
                }
            }
        }

        val saveSwitches = {
            if (!suppressSwitchSave) {
                lifecycleScope.launch {
                    val ok = api.updateFriendSettings(
                        allowWp = binding.swFrAllowWp.isChecked,
                        showOnline = binding.swFrShowOnline.isChecked,
                        allowReq = binding.swFrAllowReq.isChecked
                    )
                    if (ok) Toast.makeText(this@FriendsActivity, "設定を保存しました", Toast.LENGTH_SHORT).show()
                }
            }
        }
        binding.swFrAllowWp.setOnCheckedChangeListener { _, _ -> saveSwitches() }
        binding.swFrShowOnline.setOnCheckedChangeListener { _, _ -> saveSwitches() }
        binding.swFrAllowReq.setOnCheckedChangeListener { _, _ -> saveSwitches() }

        loadAll()
    }

    private fun dp(v: Int): Int = (v * resources.displayMetrics.density).toInt()

    private fun resolveVideoForInvite(): Pair<String, String> {
        if (targetVideoId.isNotBlank()) return targetVideoId to targetVideoTitle.ifBlank { "動画" }
        val wp = WatchPartySessionManager.snapshot()
        if (wp.active && wp.videoId.isNotBlank()) return wp.videoId to wp.videoTitle.ifBlank { "動画" }
        val mini = MiniPlayerHolder.currentState()
        if (mini.active && mini.videoId.isNotBlank() && !mini.isOffline) return mini.videoId to mini.title.ifBlank { "動画" }
        return "" to ""
    }

    private fun sendWpInvite(targetType: String, targetDeviceId: String = "", targetUserId: Int = 0) {
        val (vid, vTitle) = resolveVideoForInvite()
        if (vid.isBlank()) {
            Toast.makeText(this, "先に再生する動画を開いてから実行してください", Toast.LENGTH_LONG).show()
            return
        }
        val rid = targetRoomId.ifBlank { WatchPartySessionManager.roomId }
        val myDevId = PresenceSessionManager.getDeviceId(prefs)
        val myDevName = PresenceSessionManager.getDeviceName(prefs)
        lifecycleScope.launch {
            val (ok, obj, msg) = api.sendWatchPartyInvite(
                roomId = rid,
                videoId = vid,
                videoTitle = vTitle,
                targetType = targetType,
                targetDeviceId = targetDeviceId,
                targetUserId = targetUserId,
                fromDeviceId = myDevId,
                fromDeviceName = myDevName
            )
            Toast.makeText(this@FriendsActivity, msg, Toast.LENGTH_LONG).show()
            if (ok && obj != null) {
                val resRoom = obj.optString("roomId", rid)
                if (resRoom.isNotBlank()) {
                    WatchActivity.openParty(this@FriendsActivity, vid, vTitle, resRoom)
                    finish()
                }
            }
        }
    }

    private fun loadAll() {
        if (prefs.authToken.isBlank()) {
            Toast.makeText(this, "フレンド機能を利用するにはログインしてください", Toast.LENGTH_LONG).show()
            return
        }
        lifecycleScope.launch {
            val myDevId = PresenceSessionManager.getDeviceId(prefs)
            val activeRoom = targetRoomId.ifBlank { WatchPartySessionManager.roomId }
            val fObj = api.getFriends()
            val pObj = api.getPresenceDevices(myDevId, activeRoom)

            val partyFriendStatus = mutableMapOf<Int, Pair<Boolean, Boolean>>() // uid -> (inParty, invitePending)
            for (arrKey in listOf("onlineFriends", "offlineFriends")) {
                val arr = pObj?.optJSONArray(arrKey) ?: continue
                for (i in 0 until arr.length()) {
                    val fo = arr.optJSONObject(i) ?: continue
                    partyFriendStatus[fo.optInt("userId", 0)] = Pair(
                        fo.optBoolean("inParty", false),
                        fo.optBoolean("invitePending", false)
                    )
                }
            }

            // 1. 自分のオンライン端末
            binding.llFrOwnDevices.removeAllViews()
            val ownArr = pObj?.optJSONArray("ownDevices")
            if (ownArr == null || ownArr.length() == 0) {
                binding.llFrOwnDevices.addView(emptyText("オンラインの端末はありません"))
            } else {
                for (i in 0 until ownArr.length()) {
                    val d = ownArr.optJSONObject(i) ?: continue
                    val devId = d.optString("deviceId", "")
                    val devName = d.optString("deviceName", "端末")
                    val inParty = d.optBoolean("inParty", false)
                    val isHost = d.optBoolean("isPartyHost", false)
                    binding.llFrOwnDevices.addView(makeRow(
                        title = devName,
                        titleColor = if (inParty) Color.parseColor("#7DD3FC") else Color.WHITE,
                        sub = if (inParty) (if (isHost) "参加中 · ホスト" else "参加中") else "オンライン",
                        subColor = if (inParty) Color.parseColor("#38BDF8") else Color.parseColor("#6EE7B7"),
                        rowBgColor = if (inParty) Color.parseColor("#260EA5E9") else Color.parseColor("#1810B981"),
                        actionText = if (inParty) "参加中" else "招待する",
                        actionBgColor = if (inParty) Color.parseColor("#0EA5E9") else Color.parseColor("#10B981"),
                        actionTextColor = if (inParty) Color.WHITE else Color.parseColor("#050A14"),
                        actionEnabled = !inParty,
                        onAction = { sendWpInvite("own_device", targetDeviceId = devId) }
                    ))
                }
            }

            if (fObj == null) return@launch
            binding.tvFrMyCode.text = fObj.optString("myFriendCode", "---")
            val sets = fObj.optJSONObject("settings")
            suppressSwitchSave = true
            binding.swFrAllowWp.isChecked = sets?.optBoolean("allow_friend_watch_party", true) ?: true
            binding.swFrShowOnline.isChecked = sets?.optBoolean("show_online_status", true) ?: true
            binding.swFrAllowReq.isChecked = sets?.optBoolean("allow_friend_requests", true) ?: true
            suppressSwitchSave = false

            // 2. 届いている申請
            binding.llFrIncomingList.removeAllViews()
            val incArr = fObj.optJSONArray("incoming")
            if (incArr != null && incArr.length() > 0) {
                binding.llFrIncomingCard.visibility = View.VISIBLE
                for (i in 0 until incArr.length()) {
                    val r = incArr.optJSONObject(i) ?: continue
                    val fid = r.optInt("friendshipId", 0)
                    val name = r.optString("displayName", r.optString("username", ""))
                    binding.llFrIncomingList.addView(makeIncomingRow(fid, name, r.optString("username", "")))
                }
            } else {
                binding.llFrIncomingCard.visibility = View.GONE
            }

            // 3. フレンド一覧
            binding.llFrFriendsList.removeAllViews()
            val frArr = fObj.optJSONArray("friends")
            val myAllowWp = sets?.optBoolean("allow_friend_watch_party", true) ?: true
            if (frArr == null || frArr.length() == 0) {
                binding.llFrFriendsList.addView(emptyText("フレンドはいません"))
            } else {
                for (i in 0 until frArr.length()) {
                    val f = frArr.optJSONObject(i) ?: continue
                    val uid = f.optInt("userId", 0)
                    val name = f.optString("displayName", f.optString("username", ""))
                    val online = f.optBoolean("online", false)
                    val allowWp = f.optBoolean("allowFriendWatchParty", true)
                    val (inParty, invitePending) = partyFriendStatus[uid] ?: Pair(false, false)
                    val canInvite = !inParty && !invitePending && myAllowWp && allowWp
                    val actObj = f.optJSONObject("activity")
                    val watching = actObj?.optString("videoTitle", "").orEmpty()
                    val sub = when {
                        inParty -> "参加中"
                        invitePending -> "招待送信済み"
                        else -> buildString {
                            append(if (online) (if (watching.isNotBlank()) "視聴中: $watching" else "オンライン") else "オフライン")
                            if (!allowWp) append(" · 同時視聴オフ")
                        }
                    }
                    val rowBg = when {
                        inParty -> Color.parseColor("#260EA5E9")
                        invitePending -> Color.parseColor("#22F59E0B")
                        canInvite -> Color.parseColor("#1810B981")
                        else -> Color.TRANSPARENT
                    }
                    val actionLabel = when {
                        inParty -> "参加中"
                        invitePending -> "招待済み"
                        canInvite -> "招待する"
                        else -> if (!allowWp) "オフ" else "不可"
                    }
                    val btnBg = when {
                        inParty -> Color.parseColor("#0EA5E9")
                        invitePending -> Color.parseColor("#F59E0B")
                        canInvite -> Color.parseColor("#10B981")
                        else -> Color.parseColor("#334155")
                    }
                    val btnTxtCol = when {
                        inParty -> Color.WHITE
                        invitePending || canInvite -> Color.parseColor("#050A14")
                        else -> Color.parseColor("#94A3B8")
                    }
                    binding.llFrFriendsList.addView(makeRow(
                        title = name,
                        titleColor = if (inParty) Color.parseColor("#7DD3FC") else (if (online) Color.WHITE else Color.parseColor("#94A3B8")),
                        sub = sub,
                        subColor = if (inParty) Color.parseColor("#38BDF8") else (if (invitePending) Color.parseColor("#FCD34D") else Color.parseColor("#94A3B8")),
                        rowBgColor = rowBg,
                        actionText = actionLabel,
                        actionBgColor = btnBg,
                        actionTextColor = btnTxtCol,
                        actionEnabled = canInvite,
                        onAction = { sendWpInvite("friend", targetUserId = uid) },
                        onLongClick = {
                            AlertDialog.Builder(this@FriendsActivity)
                                .setTitle("フレンド解除")
                                .setMessage("${name} さんを解除しますか？")
                                .setPositiveButton("解除") { _, _ ->
                                    lifecycleScope.launch { api.removeFriend(uid); loadAll() }
                                }
                                .setNegativeButton("キャンセル", null)
                                .show()
                        }
                    ))
                }
            }
        }
    }

    private fun emptyText(msg: String): TextView = TextView(this).apply {
        text = msg
        setTextColor(Color.parseColor("#64748B"))
        textSize = 12f
        setPadding(0, dp(4), 0, dp(4))
    }

    private fun makeRow(
        title: String,
        titleColor: Int,
        sub: String,
        subColor: Int = Color.parseColor("#94A3B8"),
        rowBgColor: Int = Color.TRANSPARENT,
        actionText: String,
        actionBgColor: Int = Color.parseColor("#10B981"),
        actionTextColor: Int = Color.parseColor("#050A14"),
        actionEnabled: Boolean,
        onAction: () -> Unit,
        onLongClick: (() -> Unit)? = null
    ): LinearLayout {
        return LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(10), dp(8), dp(10), dp(8))
            if (rowBgColor != Color.TRANSPARENT) {
                background = android.graphics.drawable.GradientDrawable().apply {
                    setColor(rowBgColor)
                    cornerRadius = dp(10).toFloat()
                }
            }
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply { bottomMargin = dp(6) }
            val col = LinearLayout(this@FriendsActivity).apply {
                orientation = LinearLayout.VERTICAL
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            }
            col.addView(TextView(this@FriendsActivity).apply {
                text = title
                setTextColor(titleColor)
                textSize = 13.5f
            })
            col.addView(TextView(this@FriendsActivity).apply {
                text = sub
                setTextColor(subColor)
                textSize = 11.5f
            })
            addView(col)
            addView(Button(this@FriendsActivity).apply {
                text = actionText
                isEnabled = actionEnabled
                textSize = 11.5f
                setTextColor(actionTextColor)
                backgroundTintList = android.content.res.ColorStateList.valueOf(actionBgColor)
                setOnClickListener { onAction() }
            })
            if (onLongClick != null) {
                setOnLongClickListener { onLongClick(); true }
            }
        }
    }

    private fun makeIncomingRow(fid: Int, name: String, username: String): LinearLayout {
        return LinearLayout(this).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(4), dp(6), dp(4), dp(6))
            addView(TextView(this@FriendsActivity).apply {
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
                text = "$name (@$username)"
                setTextColor(Color.WHITE)
                textSize = 13f
            })
            addView(Button(this@FriendsActivity).apply {
                text = "承認"
                textSize = 11.5f
                setOnClickListener { lifecycleScope.launch { api.acceptFriend(fid); loadAll() } }
            })
            addView(Button(this@FriendsActivity).apply {
                text = "辞退"
                textSize = 11.5f
                setOnClickListener { lifecycleScope.launch { api.declineFriend(fid); loadAll() } }
            })
        }
    }

    companion object {
        private const val EXTRA_VIDEO_ID = "video_id"
        private const val EXTRA_VIDEO_TITLE = "video_title"
        private const val EXTRA_ROOM_ID = "room_id"

        fun open(context: Context, videoId: String = "", videoTitle: String = "", roomId: String = "") {
            context.startActivity(Intent(context, FriendsActivity::class.java).apply {
                putExtra(EXTRA_VIDEO_ID, videoId)
                putExtra(EXTRA_VIDEO_TITLE, videoTitle)
                putExtra(EXTRA_ROOM_ID, roomId)
            })
        }
    }
}
