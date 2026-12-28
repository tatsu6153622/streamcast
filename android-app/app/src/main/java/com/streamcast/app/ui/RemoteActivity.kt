package com.streamcast.app.ui

import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.view.LayoutInflater
import android.view.ViewGroup
import android.widget.Toast
import androidx.appcompat.app.AlertDialog
import androidx.appcompat.app.AppCompatActivity
import androidx.lifecycle.lifecycleScope
import androidx.recyclerview.widget.LinearLayoutManager
import androidx.recyclerview.widget.RecyclerView
import coil.load
import com.streamcast.app.databinding.ActivityRemoteBinding
import com.streamcast.app.databinding.ItemRelatedVideoBinding
import com.streamcast.app.model.FormatUtils
import com.streamcast.app.network.StreamCastApi
import com.streamcast.app.prefs.AppPrefs
import kotlinx.coroutines.launch
import org.json.JSONObject

class RemoteActivity : AppCompatActivity() {

    private lateinit var binding: ActivityRemoteBinding
    private lateinit var prefs: AppPrefs
    private lateinit var api: StreamCastApi

    private var targetDeviceId: String = ""
    private var targetDeviceName: String = ""
    private var remoteToken: String = ""
    private val castAdapter = CastVideoAdapter()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        prefs = AppPrefs(this)
        api = StreamCastApi(prefs)
        binding = ActivityRemoteBinding.inflate(layoutInflater)
        setContentView(binding.root)
        WindowInsetsHelper.applySystemBarPadding(binding.remoteRoot)

        targetDeviceId = prefs.remoteTargetDeviceId
        remoteToken = prefs.remoteGrantToken
        updateConnectionLabel()

        binding.btnRemoteBack.setOnClickListener { finish() }
        binding.btnRemoteRefresh.setOnClickListener { pickOnlineTvDevice() }

        binding.btnRemotePair.setOnClickListener {
            val pin = binding.etRemotePin.text.toString().trim()
            if (pin.length < 4) {
                Toast.makeText(this, "TV画面の6桁PINを入力してください", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            lifecycleScope.launch {
                val (res, err) = api.pairTvByPin(pin)
                if (res != null) {
                    val dev = res.optJSONObject("device")
                    targetDeviceId = StreamCastApi.safeStr(dev, "deviceId", StreamCastApi.safeStr(res, "deviceId"))
                    targetDeviceName = StreamCastApi.safeStr(dev, "name", "StreamCast TV")
                    remoteToken = StreamCastApi.safeStr(res, "remoteToken")
                    prefs.remoteTargetDeviceId = targetDeviceId
                    prefs.remoteGrantToken = remoteToken
                    updateConnectionLabel()
                    Toast.makeText(this@RemoteActivity, "${targetDeviceName}に接続しました", Toast.LENGTH_SHORT).show()
                } else {
                    Toast.makeText(this@RemoteActivity, err.ifBlank { "接続に失敗しました" }, Toast.LENGTH_SHORT).show()
                }
            }
        }

        // 十字キー・決定・再生制御
        binding.btnDpadUp.setOnClickListener { sendCmd("dpad", "up") }
        binding.btnDpadDown.setOnClickListener { sendCmd("dpad", "down") }
        binding.btnDpadLeft.setOnClickListener { sendCmd("dpad", "left") }
        binding.btnDpadRight.setOnClickListener { sendCmd("dpad", "right") }
        binding.btnDpadOk.setOnClickListener { sendCmd("dpad", "select") }
        binding.btnRcBack.setOnClickListener { sendCmd("dpad", "back") }
        binding.btnRcHome.setOnClickListener { sendCmd("dpad", "home") }
        binding.btnRcPlay.setOnClickListener { sendCmd("toggle_play") }
        binding.btnRcMute.setOnClickListener { sendCmd("toggle_mute") }
        binding.btnRcSeekBack.setOnClickListener { sendCmd("seek_delta", -10) }
        binding.btnRcSeekFwd.setOnClickListener { sendCmd("seek_delta", 10) }

        binding.rvRemoteCast.layoutManager = LinearLayoutManager(this)
        binding.rvRemoteCast.adapter = castAdapter

        loadCastVideos()
        autoSelectDeviceIfEmpty()
    }

    private fun updateConnectionLabel() {
        binding.tvRemoteConnected.text = if (targetDeviceId.isNotBlank()) {
            "接続中: ${targetDeviceName.ifBlank { targetDeviceId }}"
        } else {
            "未接続 (TVの6桁PINを入力するか端末更新をタップ)"
        }
    }

    private fun autoSelectDeviceIfEmpty() {
        if (targetDeviceId.isNotBlank()) return
        lifecycleScope.launch {
            val devs = api.getTvDevices()
            if (devs.length() > 0) {
                val d = devs.optJSONObject(0) ?: return@launch
                targetDeviceId = StreamCastApi.safeStr(d, "deviceId", StreamCastApi.safeStr(d, "id"))
                targetDeviceName = StreamCastApi.safeStr(d, "name", "StreamCast TV")
                prefs.remoteTargetDeviceId = targetDeviceId
                updateConnectionLabel()
            }
        }
    }

    private fun pickOnlineTvDevice() {
        lifecycleScope.launch {
            val devs = api.getTvDevices()
            if (devs.length() == 0) {
                Toast.makeText(this@RemoteActivity, "オンラインのTV端末が見つかりません (PINで接続してください)", Toast.LENGTH_SHORT).show()
                return@launch
            }
            val names = Array(devs.length()) { i ->
                val d = devs.optJSONObject(i)
                StreamCastApi.safeStr(d, "name", StreamCastApi.safeStr(d, "deviceId", "TV #${i + 1}"))
            }
            AlertDialog.Builder(this@RemoteActivity)
                .setTitle("操作するTVを選択")
                .setItems(names) { _, which ->
                    val d = devs.optJSONObject(which) ?: return@setItems
                    targetDeviceId = StreamCastApi.safeStr(d, "deviceId", StreamCastApi.safeStr(d, "id"))
                    targetDeviceName = names[which]
                    prefs.remoteTargetDeviceId = targetDeviceId
                    updateConnectionLabel()
                }
                .show()
        }
    }

    private fun sendCmd(action: String, value: Any? = null) {
        if (targetDeviceId.isBlank()) {
            Toast.makeText(this, "先にTVと接続してください", Toast.LENGTH_SHORT).show()
            return
        }
        lifecycleScope.launch {
            val ok = api.sendTvCommand(targetDeviceId, remoteToken, action, value)
            if (!ok) {
                Toast.makeText(this@RemoteActivity, "送信失敗: PINで再接続してください", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private fun loadCastVideos() {
        lifecycleScope.launch {
            val home = api.getTvHome() ?: return@launch
            val arr = home.optJSONArray("recent") ?: home.optJSONArray("featured") ?: return@launch
            val list = mutableListOf<JSONObject>()
            for (i in 0 until arr.length().coerceAtMost(15)) arr.optJSONObject(i)?.let { list.add(it) }
            castAdapter.submit(list)
        }
    }

    inner class CastVideoAdapter : RecyclerView.Adapter<CastVideoAdapter.VH>() {
        private var items: List<JSONObject> = emptyList()
        fun submit(newItems: List<JSONObject>) { items = newItems; notifyDataSetChanged() }
        override fun onCreateViewHolder(parent: ViewGroup, viewType: Int) =
            VH(ItemRelatedVideoBinding.inflate(LayoutInflater.from(parent.context), parent, false))
        override fun getItemCount() = items.size
        override fun onBindViewHolder(holder: VH, position: Int) {
            val o = items[position]
            val id = StreamCastApi.safeStr(o, "id")
            val title = StreamCastApi.safeStr(o, "title", "無題")
            val dur = o.optDouble("duration", 0.0)
            val thumb = StreamCastApi.safeStr(o, "thumbnailUrl", StreamCastApi.safeStr(o, "thumbnail"))
            val b = holder.binding
            b.ivRelThumb.load(api.resolveImageUrl(id, thumb))
            b.tvRelDur.text = FormatUtils.duration(dur)
            b.tvRelTitle.text = title
            b.tvRelMeta.text = "タップでTVにキャスト"
            b.root.setOnClickListener {
                if (targetDeviceId.isBlank()) {
                    Toast.makeText(this@RemoteActivity, "先にTVと接続してください", Toast.LENGTH_SHORT).show()
                    return@setOnClickListener
                }
                lifecycleScope.launch {
                    val ok = api.castVideoToTv(targetDeviceId, remoteToken, id)
                    Toast.makeText(
                        this@RemoteActivity,
                        if (ok) "「$title」をTVへキャストしました" else "キャストに失敗しました",
                        Toast.LENGTH_SHORT
                    ).show()
                }
            }
        }
        inner class VH(val binding: ItemRelatedVideoBinding) : RecyclerView.ViewHolder(binding.root)
    }

    companion object {
        fun open(context: Context) {
            context.startActivity(Intent(context, RemoteActivity::class.java))
        }
    }
}
