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

data class RemoteMediaItem(
    val name: String,
    val ext: String,
    val kind: String,
    val sizeBytes: Long,
    val downloadPath: String
)

class WifiClientManager(
    private val listener: Listener
) {
    interface Listener {
        fun onConnected(hostName: String, ip: String, port: Int)
        fun onDisconnected(reason: String)
        fun onStateSync(stateJson: JSONObject)
        fun onDesktopPreview(jpegBytes: ByteArray)
        fun onDesktopAudio(pcm16Bytes: ByteArray)
        fun onMediaUpdated(items: List<RemoteMediaItem>)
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

    var connectedIp: String = ""
        private set
    var connectedPort: Int = FrameLinkProtocol.WS_SERVER_PORT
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
                        if (resp.isSuccessful) winner = candidate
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
        connectedIp = ip
        connectedPort = port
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
                fetchMediaList()
            }

            override fun onMessage(ws: WebSocket, text: String) {
                try {
                    val msg = JSONObject(text)
                    when (msg.optString("type")) {
                        "welcome" -> {
                            val hostName = msg.optString("hostName", ip)
                            mainHandler.post { listener.onConnected(hostName, ip, port) }
                            msg.optJSONObject("state")?.let { st ->
                                mainHandler.post { listener.onStateSync(st) }
                            }
                        }
                        "state_sync" -> {
                            msg.optJSONObject("state")?.let { st ->
                                mainHandler.post { listener.onStateSync(st) }
                            }
                        }
                        "media_updated" -> {
                            val arr = msg.optJSONArray("items")
                            val list = parseMediaArray(arr)
                            mainHandler.post { listener.onMediaUpdated(list) }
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
                    } else if (pkt.type == FrameLinkProtocol.BIN_DESKTOP_AUDIO) {
                        listener.onDesktopAudio(pkt.payload)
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

    fun fetchMediaList() {
        if (connectedIp.isBlank()) return
        CoroutineScope(Dispatchers.IO).launch {
            try {
                val req = Request.Builder().url("http://$connectedIp:$connectedPort/api/media").build()
                client.newCall(req).execute().use { resp ->
                    val body = resp.body?.string() ?: return@use
                    val arr = JSONObject(body).optJSONArray("items")
                    val list = parseMediaArray(arr)
                    mainHandler.post { listener.onMediaUpdated(list) }
                }
            } catch (_: Exception) {
            }
        }
    }

    private fun parseMediaArray(arr: org.json.JSONArray?): List<RemoteMediaItem> {
        val list = mutableListOf<RemoteMediaItem>()
        if (arr == null) return list
        for (i in 0 until arr.length()) {
            val o = arr.optJSONObject(i) ?: continue
            list.add(
                RemoteMediaItem(
                    name = o.optString("name"),
                    ext = o.optString("ext"),
                    kind = o.optString("kind"),
                    sizeBytes = o.optLong("sizeBytes"),
                    downloadPath = o.optString("downloadPath")
                )
            )
        }
        return list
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

    fun sendScreenFrame(jpegBytes: ByteArray) {
        val ws = webSocket ?: return
        if (!isConnected || ws.queueSize() > 512 * 1024) return
        val packet = FrameLinkProtocol.encodeBinaryPacket(FrameLinkProtocol.BIN_PHONE_SCREEN, jpegBytes)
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

    fun sendTelemetry(lens: String, latencyMs: Long, torch: Boolean, screenCasting: Boolean) {
        val ws = webSocket ?: return
        if (!isConnected) return
        ws.send(
            JSONObject()
                .put("type", "phone_telemetry")
                .put("lens", lens)
                .put("latencyMs", latencyMs)
                .put("torch", torch)
                .put("screenCasting", screenCasting)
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
