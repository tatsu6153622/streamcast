package com.streamcast.app.network

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import com.streamcast.app.prefs.AppPrefs
import org.json.JSONObject

data class NetworkPolicyState(
    val networkType: String, // "wifi" | "cellular" | "offline"
    val maxQualityHeight: Int, // 0 = unlimited
    val isMetered: Boolean
) {
    fun toJson(): String = JSONObject().apply {
        put("networkType", networkType)
        put("maxQualityHeight", maxQualityHeight)
        put("isMetered", isMetered)
    }.toString()

    fun displayBadge(): String = when (networkType) {
        "offline" -> "オフライン"
        "cellular" -> if (maxQualityHeight > 0) "モバイル通信 · 最大 ${maxQualityHeight}p" else "モバイル通信 · 高画質"
        else -> if (maxQualityHeight > 0) "Wi-Fi · 最大 ${maxQualityHeight}p" else "Wi-Fi · 自動高画質"
    }
}

class NetworkPolicyMonitor(
    context: Context,
    private val prefs: AppPrefs,
    private val onPolicyChanged: (NetworkPolicyState) -> Unit
) {
    private val cm = context.getSystemService(Context.CONNECTIVITY_SERVICE) as ConnectivityManager
    private var registered = false

    private val callback = object : ConnectivityManager.NetworkCallback() {
        override fun onAvailable(network: Network) = emitCurrent()
        override fun onLost(network: Network) = emitCurrent()
        override fun onCapabilitiesChanged(network: Network, caps: NetworkCapabilities) = emitCurrent()
    }

    fun start() {
        if (registered) return
        registered = true
        try {
            val req = NetworkRequest.Builder()
                .addCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)
                .build()
            cm.registerNetworkCallback(req, callback)
        } catch (_: Exception) {}
        emitCurrent()
    }

    fun stop() {
        if (!registered) return
        registered = false
        try { cm.unregisterNetworkCallback(callback) } catch (_: Exception) {}
    }

    fun currentState(): NetworkPolicyState {
        val active = cm.activeNetwork
        val caps = if (active != null) cm.getNetworkCapabilities(active) else null
        if (caps == null || !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_INTERNET)) {
            return NetworkPolicyState("offline", 0, true)
        }
        val isWifi = caps.hasTransport(NetworkCapabilities.TRANSPORT_WIFI) ||
            caps.hasTransport(NetworkCapabilities.TRANSPORT_ETHERNET)
        val isCellular = caps.hasTransport(NetworkCapabilities.TRANSPORT_CELLULAR) && !isWifi
        val isMetered = !caps.hasCapability(NetworkCapabilities.NET_CAPABILITY_NOT_METERED)
        return if (isCellular || (!isWifi && isMetered)) {
            NetworkPolicyState("cellular", prefs.cellularMaxQualityHeight, true)
        } else {
            NetworkPolicyState("wifi", prefs.wifiMaxQualityHeight, false)
        }
    }

    fun emitCurrent() {
        onPolicyChanged(currentState())
    }
}
