package com.thehackitect.framelink

import android.os.Build
import android.os.Handler
import android.os.Looper
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.launch
import okhttp3.*
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONObject
import java.net.DatagramPacket
import java.net.DatagramSocket
import java.net.InetAddress
import java.net.NetworkInterface
import java.util.concurrent.TimeUnit

data class DiscoveredHost(
    val host: String,
    val ip: String,
    val port: Int
)

class WifiClientManager(
    private val listener: Listener
) {
    interface Listener {
        fun onConnected(hostName: String)
        fun onDisconnected(reason: String)
        fun onStateSync(stateJson: JSONObject)
        fun onDesktopPreview(jpegBytes: ByteArray)
        fun onPhoneCommand(command: String, payload: JSONObject?)
        fun onLatencyMeasured(latencyMs: Long)
        fun onHostsDiscovered(hosts: List<DiscoveredHost>)
    }

    private val client = OkHttpClient.Builder()
        .readTimeout(0, TimeUnit.MILLISECONDS)
        .connectTimeout(5, TimeUnit.SECONDS)
        .build()

    private val mainHandler = Handler(Looper.getMainLooper())
    private var webSocket: WebSocket? = null
    private var pingRunnable: Runnable? = null

    @Volatile
    var isConnected = false
        private set

    fun discoverLanHosts() {
        CoroutineScope(Dispatchers.IO).launch {
            val found = linkedMapOf<String, DiscoveredHost>()
            var socket: DatagramSocket? = null
            try {
                socket = DatagramSocket()
                socket.broadcast = true
                socket.soTimeout = 1200
                val payload = FrameLinkProtocol.DISCOVERY_MAGIC.toByteArray(Charsets.UTF_8)

                // Send to global broadcast AND all active interface subnet broadcasts (crucial for phone hotspot)
                val targets = linkedSetOf(InetAddress.getByName("255.255.255.255"))
                try {
                    val ifaces = NetworkInterface.getNetworkInterfaces()
                    while (ifaces.hasMoreElements()) {
                        val iface = ifaces.nextElement()
                        if (!iface.isUp || iface.isLoopback) continue
                        for (addr in iface.interfaceAddresses) {
                            addr.broadcast?.let { targets.add(it) }
                        }
                    }
                } catch (_: Exception) {}

                for (target in targets) {
                    try {
                        socket.send(
                            DatagramPacket(payload, payload.size, target, FrameLinkProtocol.UDP_DISCOVERY_PORT)
                        )
                    } catch (_: Exception) {}
                }

                val buf = ByteArray(2048)
                val endAt = System.currentTimeMillis() + 1400
                while (System.currentTimeMillis() < endAt) {
                    val resp = DatagramPacket(buf, buf.size)
                    try {
                        socket.receive(resp)
                        val text = String(resp.data, 0, resp.length, Charsets.UTF_8)
                        val json = JSONObject(text)
                        if (json.optString("app") == "FrameLink") {
                            val ip = json.optString("ip", resp.address.hostAddress ?: "")
                            val port = json.optInt("port", FrameLinkProtocol.WS_SERVER_PORT)
                            val host = json.optString("host", ip)
                            found["$ip:$port"] = DiscoveredHost(host, ip, port)
                        }
                    } catch (_: Exception) {
                        break
                    }
                }
            } catch (_: Exception) {
            } finally {
                socket?.close()
            }
            mainHandler.post { listener.onHostsDiscovered(found.values.toList()) }
        }
    }

    fun connectBestReachable(ips: List<String>, port: Int, onChosen: (String) -> Unit = {}) {
        val uniqueIps = ips.filter { it.isNotBlank() }.distinct()
        if (uniqueIps.isEmpty()) return
        if (uniqueIps.size == 1) {
            onChosen(uniqueIps.first())
            connect(uniqueIps.first(), port)
            return
        }
        CoroutineScope(Dispatchers.IO).launch {
            val probeClient = OkHttpClient.Builder()
                .connectTimeout(1500, TimeUnit.MILLISECONDS)
                .readTimeout(1500, TimeUnit.MILLISECONDS)
                .build()
            var winner: String? = null
            for (candidate in uniqueIps) {
                try {
                    val req = Request.Builder().url("http://$candidate:$port/health").build()
                    probeClient.newCall(req).execute().use { resp ->
                        if (resp.isSuccessful) {
                            winner = candidate
                        }
                    }
                    if (winner != null) break
                } catch (_: Exception) {
                }
            }
            val chosen = winner ?: uniqueIps.first()
            mainHandler.post {
                onChosen(chosen)
                connect(chosen, port)
            }
        }
    }

    fun connect(ip: String, port: Int) {
        disconnect()
        val url = "ws://$ip:$port"
        val req = Request.Builder().url(url).build()
        webSocket = client.newWebSocket(req, object : WebSocketListener() {
            override fun onOpen(ws: WebSocket, response: Response) {
                isConnected = true
                val reg = JSONObject()
                    .put("type", "register_phone")
                    .put("deviceName", "${Build.MANUFACTURER} ${Build.MODEL}".trim())
                    .put("lens", "front")
                    .put("resolution", "720p")
                    .put("targetFps", 30)
                ws.send(reg.toString())
                startPingLoop(ws)
            }

            override fun onMessage(ws: WebSocket, text: String) {
                try {
                    val msg = JSONObject(text)
                    when (msg.optString("type")) {
                        "welcome" -> {
                            val hostName = msg.optString("hostName", ip)
                            mainHandler.post { listener.onConnected(hostName) }
                            msg.optJSONObject("state")?.let { st ->
                                mainHandler.post { listener.onStateSync(st) }
                            }
                        }
                        "state_sync" -> {
                            msg.optJSONObject("state")?.let { st ->
                                mainHandler.post { listener.onStateSync(st) }
                            }
                        }
                        "phone_command" -> {
                            val cmd = msg.optString("command")
                            val payload = msg.optJSONObject("payload")
                            mainHandler.post { listener.onPhoneCommand(cmd, payload) }
                        }
                        "pong" -> {
                            val sent = msg.optLong("ts", 0L)
                            if (sent > 0) {
                                val rtt = (System.currentTimeMillis() - sent).coerceAtLeast(1L)
                                mainHandler.post { listener.onLatencyMeasured(rtt) }
                            }
                        }
                    }
                } catch (_: Exception) {
                }
            }

            override fun onMessage(ws: WebSocket, bytes: ByteString) {
                try {
                    val pkt = FrameLinkProtocol.decodeBinaryPacket(bytes.toByteArray())
                    if (pkt.type == FrameLinkProtocol.BIN_DESKTOP_PREVIEW) {
                        mainHandler.post { listener.onDesktopPreview(pkt.payload) }
                    }
                } catch (_: Exception) {
                }
            }

            override fun onClosed(ws: WebSocket, code: Int, reason: String) {
                handleDisconnect(reason.ifEmpty { "Closed" })
            }

            override fun onFailure(ws: WebSocket, t: Throwable, response: Response?) {
                handleDisconnect(t.message ?: "Connection failed")
            }
        })
    }

    private fun startPingLoop(ws: WebSocket) {
        stopPingLoop()
        val r = object : Runnable {
            override fun run() {
                if (!isConnected) return
                ws.send(JSONObject().put("type", "ping").put("ts", System.currentTimeMillis()).toString())
                mainHandler.postDelayed(this, 2000)
            }
        }
        pingRunnable = r
        mainHandler.postDelayed(r, 1500)
    }

    private fun stopPingLoop() {
        pingRunnable?.let { mainHandler.removeCallbacks(it) }
        pingRunnable = null
    }

    private fun handleDisconnect(reason: String) {
        isConnected = false
        stopPingLoop()
        mainHandler.post { listener.onDisconnected(reason) }
    }

    fun sendVideoFrame(jpegBytes: ByteArray) {
        val ws = webSocket ?: return
        if (!isConnected || ws.queueSize() > 512 * 1024) return
        val packet = FrameLinkProtocol.encodeBinaryPacket(FrameLinkProtocol.BIN_PHONE_VIDEO, jpegBytes)
        ws.send(packet.toByteString())
    }

    fun sendAudioChunk(pcmBytes: ByteArray) {
        val ws = webSocket ?: return
        if (!isConnected || ws.queueSize() > 256 * 1024) return
        val packet = FrameLinkProtocol.encodeBinaryPacket(FrameLinkProtocol.BIN_PHONE_AUDIO, pcmBytes)
        ws.send(packet.toByteString())
    }

    fun sendStatePatch(patch: JSONObject) {
        val ws = webSocket ?: return
        if (!isConnected) return
        ws.send(JSONObject().put("type", "state_patch").put("patch", patch).toString())
    }

    fun sendOverlayMove(target: String, x: Float, y: Float) {
        val ws = webSocket ?: return
        if (!isConnected) return
        ws.send(
            JSONObject()
                .put("type", "overlay_move")
                .put("target", target)
                .put("x", x.toDouble())
                .put("y", y.toDouble())
                .toString()
        )
    }

    fun sendCommand(command: String) {
        val ws = webSocket ?: return
        if (!isConnected) return
        ws.send(JSONObject().put("type", "command").put("command", command).toString())
    }

    fun sendTelemetry(lens: String, latencyMs: Long, torch: Boolean) {
        val ws = webSocket ?: return
        if (!isConnected) return
        ws.send(
            JSONObject()
                .put("type", "phone_telemetry")
                .put("lens", lens)
                .put("latencyMs", latencyMs)
                .put("torch", torch)
                .toString()
        )
    }

    fun disconnect() {
        isConnected = false
        stopPingLoop()
        webSocket?.close(1000, "User disconnected")
        webSocket = null
    }
}
