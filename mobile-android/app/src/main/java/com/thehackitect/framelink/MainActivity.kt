package com.thehackitect.framelink

import android.Manifest
import android.annotation.SuppressLint
import android.app.DownloadManager
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Matrix
import android.media.projection.MediaProjectionManager
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.util.Size
import android.view.MotionEvent
import android.view.View
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.SeekBar
import android.widget.TextView
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.camera.core.Camera
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.ImageProxy
import androidx.camera.core.Preview
import androidx.camera.core.resolutionselector.AspectRatioStrategy
import androidx.camera.core.resolutionselector.ResolutionSelector
import androidx.camera.core.resolutionselector.ResolutionStrategy
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.core.content.ContextCompat
import com.google.android.material.button.MaterialButton
import com.thehackitect.framelink.databinding.ActivityMainBinding
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity(), WifiClientManager.Listener {

    private lateinit var binding: ActivityMainBinding
    private lateinit var wifiClient: WifiClientManager
    private lateinit var audioStreamer: AudioStreamer

    private val camExecutor = Executors.newSingleThreadExecutor()
    private var cameraProvider: ProcessCameraProvider? = null
    private var boundCamera: Camera? = null
    private var useFrontCamera = true
    private var torchOn = false
    private var lastFrameSentMs = 0L

    private var camNormX = 0.72f
    private var camNormY = 0.62f
    private var camNormW = 0.24f
    private var camNormH = 0.30f
    private var camEnabled = true
    private var logoEnabled = false
    private var titleEnabled = false
    private var recordingStatus = "idle"
    private var currentRoomId = "tsl-studio"

    private val permLauncher = registerForActivityResult(
        ActivityResultContracts.RequestMultiplePermissions()
    ) { grants ->
        if (grants[Manifest.permission.CAMERA] == true) {
            if (wifiClient.isConnected) startCameraAndAudio()
        } else {
            Toast.makeText(this, "Camera permission required", Toast.LENGTH_SHORT).show()
        }
    }

    private val qrLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { res ->
        if (res.resultCode == RESULT_OK) {
            val payload = res.data?.getStringExtra("qr_payload") ?: return@registerForActivityResult
            try {
                val json = JSONObject(payload)
                val primaryIp = json.optString("ip")
                val port = json.optInt("port", FrameLinkProtocol.WS_SERVER_PORT)
                val candidateIps = mutableListOf<String>()
                json.optJSONArray("ips")?.let { arr ->
                    for (i in 0 until arr.length()) {
                        val item = arr.optString(i)
                        if (item.isNotBlank()) candidateIps.add(item)
                    }
                }
                if (primaryIp.isNotBlank() && !candidateIps.contains(primaryIp)) {
                    candidateIps.add(0, primaryIp)
                }
                if (candidateIps.isNotEmpty()) {
                    binding.tvConnectionStatus.text = "Probing Wi-Fi host..."
                    wifiClient.connectBestReachable(candidateIps, port) { chosen ->
                        binding.etManualIp.setText(chosen)
                        binding.etManualPort.setText(port.toString())
                        binding.tvConnectionStatus.text = "Connecting to $chosen:$port..."
                    }
                }
            } catch (_: Exception) {
                Toast.makeText(this, "Invalid FrameLink QR code", Toast.LENGTH_SHORT).show()
            }
        }
    }

    private val screenCastLauncher = registerForActivityResult(
        ActivityResultContracts.StartActivityForResult()
    ) { res ->
        if (res.resultCode == RESULT_OK && res.data != null) {
            ScreenCastService.onFrameCallback = { jpeg ->
                wifiClient.sendScreenFrame(jpeg)
            }
            val svc = Intent(this, ScreenCastService::class.java)
                .putExtra(ScreenCastService.EXTRA_RESULT_CODE, res.resultCode)
                .putExtra(ScreenCastService.EXTRA_DATA, res.data)
            ContextCompat.startForegroundService(this, svc)
            binding.btnCastScreen.text = "Stop Cast"
            wifiClient.sendStatePatch(
                JSONObject().put("recording", JSONObject().put("captureMode", "phone_screen"))
            )
            wifiClient.sendTelemetry(if (useFrontCamera) "front" else "back", 0, torchOn, true)
        }
    }

    @SuppressLint("ClickableViewAccessibility")
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        binding = ActivityMainBinding.inflate(layoutInflater)
        setContentView(binding.root)

        wifiClient = WifiClientManager(this)
        audioStreamer = AudioStreamer { pcm -> wifiClient.sendAudioChunk(pcm) }

        binding.btnScanQr.setOnClickListener {
            if (hasPermissions()) {
                qrLauncher.launch(Intent(this, QrScannerActivity::class.java))
            } else {
                requestPermissions()
            }
        }

        binding.btnDiscover.setOnClickListener {
            binding.tvNoHosts.text = "Scanning Wi-Fi LAN..."
            wifiClient.discoverLanHosts()
        }

        binding.btnManualConnect.setOnClickListener {
            val ip = binding.etManualIp.text.toString().trim()
            val port = binding.etManualPort.text.toString().toIntOrNull() ?: FrameLinkProtocol.WS_SERVER_PORT
            if (ip.isNotEmpty()) connectToHost(ip, port)
        }

        binding.btnDisconnect.setOnClickListener {
            stopScreenCast()
            stopCameraAndAudio()
            wifiClient.disconnect()
        }

        binding.btnRecord.setOnClickListener { wifiClient.sendCommand("toggle_record") }
        binding.btnPause.setOnClickListener { wifiClient.sendCommand("toggle_pause") }
        binding.btnSnapshot.setOnClickListener { wifiClient.sendCommand("snapshot") }
        binding.btnProjector.setOnClickListener { wifiClient.sendCommand("toggle_projector") }

        binding.btnCastScreen.setOnClickListener {
            if (ScreenCastService.isCasting) {
                stopScreenCast()
            } else {
                val mgr = getSystemService(MEDIA_PROJECTION_SERVICE) as MediaProjectionManager
                screenCastLauncher.launch(mgr.createScreenCaptureIntent())
            }
        }

        binding.btnConference.setOnClickListener {
            if (wifiClient.connectedIp.isNotBlank()) {
                val url = "http://${wifiClient.connectedIp}:${wifiClient.connectedPort}/room?id=${Uri.encode(currentRoomId)}"
                startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url)))
            }
        }

        binding.btnRefreshMedia.setOnClickListener {
            wifiClient.fetchMediaList()
        }

        binding.btnFlipLens.setOnClickListener {
            useFrontCamera = !useFrontCamera
            torchOn = false
            bindCamera()
            wifiClient.sendTelemetry(if (useFrontCamera) "front" else "back", 0, torchOn, ScreenCastService.isCasting)
        }

        binding.btnTorch.setOnClickListener {
            if (!useFrontCamera) {
                torchOn = !torchOn
                boundCamera?.cameraControl?.enableTorch(torchOn)
                wifiClient.sendTelemetry("back", 0, torchOn, ScreenCastService.isCasting)
            } else {
                Toast.makeText(this, "Switch to back lens for torch", Toast.LENGTH_SHORT).show()
            }
        }

        binding.btnPhoneMicMute.setOnClickListener {
            audioStreamer.isMuted = !audioStreamer.isMuted
            binding.btnPhoneMicMute.text = if (audioStreamer.isMuted) "Mic: OFF" else "Mic: ON"
        }

        binding.stageTouchpad.setOnTouchListener { v, ev ->
            if (ev.action == MotionEvent.ACTION_DOWN || ev.action == MotionEvent.ACTION_MOVE) {
                val nx = FrameLinkProtocol.clampNormalized(ev.x / v.width - camNormW / 2f, 0f, 1f - camNormW)
                val ny = FrameLinkProtocol.clampNormalized(ev.y / v.height - camNormH / 2f, 0f, 1f - camNormH)
                camNormX = nx
                camNormY = ny
                updateTouchpadIndicator()
                wifiClient.sendOverlayMove("camera", nx, ny)
            }
            true
        }

        binding.seekCamSize.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(sb: SeekBar?, progress: Int, fromUser: Boolean) {
                if (!fromUser) return
                val w = 0.10f + progress / 100f
                camNormW = w
                camNormH = (w * 1.25f).coerceAtMost(0.9f)
                updateTouchpadIndicator()
                wifiClient.sendStatePatch(
                    JSONObject().put("camera", JSONObject().put("w", w.toDouble()).put("h", camNormH.toDouble()))
                )
            }
            override fun onStartTrackingTouch(sb: SeekBar?) {}
            override fun onStopTrackingTouch(sb: SeekBar?) {}
        })

        binding.btnShapeCircle.setOnClickListener { sendShape("circle") }
        binding.btnShapeRounded.setOnClickListener { sendShape("rounded") }
        binding.btnShapeRect.setOnClickListener { sendShape("rect") }
        binding.btnShapePortrait.setOnClickListener { sendShape("portrait") }

        binding.btnToggleCam.setOnClickListener {
            wifiClient.sendStatePatch(JSONObject().put("camera", JSONObject().put("enabled", !camEnabled)))
        }
        binding.btnToggleLogo.setOnClickListener {
            wifiClient.sendStatePatch(JSONObject().put("logo", JSONObject().put("enabled", !logoEnabled)))
        }
        binding.btnToggleTitle.setOnClickListener {
            wifiClient.sendStatePatch(JSONObject().put("title", JSONObject().put("enabled", !titleEnabled)))
        }
        binding.btnApplyTitle.setOnClickListener {
            val txt = binding.etRemoteTitle.text.toString()
            wifiClient.sendStatePatch(
                JSONObject().put("title", JSONObject().put("enabled", true).put("text", txt))
            )
        }

        binding.seekDesktopMic.setOnSeekBarChangeListener(object : SeekBar.OnSeekBarChangeListener {
            override fun onProgressChanged(sb: SeekBar?, progress: Int, fromUser: Boolean) {
                if (!fromUser) return
                wifiClient.sendStatePatch(
                    JSONObject().put("audio", JSONObject().put("micVolume", progress / 100.0))
                )
            }
            override fun onStartTrackingTouch(sb: SeekBar?) {}
            override fun onStopTrackingTouch(sb: SeekBar?) {}
        })

        wifiClient.discoverLanHosts()
    }

    private fun stopScreenCast() {
        if (ScreenCastService.isCasting) {
            stopService(Intent(this, ScreenCastService::class.java))
            ScreenCastService.onFrameCallback = null
            binding.btnCastScreen.text = "Cast Screen"
            wifiClient.sendTelemetry(if (useFrontCamera) "front" else "back", 0, torchOn, false)
        }
    }

    private fun sendShape(shape: String) {
        wifiClient.sendStatePatch(JSONObject().put("camera", JSONObject().put("shape", shape)))
    }

    private fun connectToHost(ip: String, port: Int) {
        binding.tvConnectionStatus.text = "Connecting to $ip:$port..."
        wifiClient.connect(ip, port)
    }

    private fun hasPermissions(): Boolean {
        val cam = ContextCompat.checkSelfPermission(this, Manifest.permission.CAMERA) == PackageManager.PERMISSION_GRANTED
        val mic = ContextCompat.checkSelfPermission(this, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED
        return cam && mic
    }

    private fun requestPermissions() {
        val perms = mutableListOf(Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            perms.add(Manifest.permission.POST_NOTIFICATIONS)
        }
        permLauncher.launch(perms.toTypedArray())
    }

    private fun startCameraAndAudio() {
        if (!hasPermissions()) {
            requestPermissions()
            return
        }
        bindCamera()
        audioStreamer.start()
    }

    private fun bindCamera() {
        val future = ProcessCameraProvider.getInstance(this)
        future.addListener({
            cameraProvider = future.get()
            val selector = if (useFrontCamera) CameraSelector.DEFAULT_FRONT_CAMERA else CameraSelector.DEFAULT_BACK_CAMERA
            val preview = Preview.Builder().build().also {
                it.surfaceProvider = binding.cameraPreview.surfaceProvider
            }

            // Use HD 1280x720 ResolutionSelector + CameraX stride-safe toBitmap() to avoid pixelation/zoom artifacts
            val resSelector = ResolutionSelector.Builder()
                .setAspectRatioStrategy(AspectRatioStrategy.RATIO_16_9_FALLBACK_AUTO_STRATEGY)
                .setResolutionStrategy(
                    ResolutionStrategy(Size(1280, 720), ResolutionStrategy.FALLBACK_RULE_CLOSEST_HIGHER_THEN_LOWER)
                )
                .build()

            val analysis = ImageAnalysis.Builder()
                .setResolutionSelector(resSelector)
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .build()

            analysis.setAnalyzer(camExecutor) { image ->
                val now = System.currentTimeMillis()
                if (wifiClient.isConnected && now - lastFrameSentMs >= 33) {
                    lastFrameSentMs = now
                    val jpeg = imageProxyToCrispJpeg(image, 84)
                    if (jpeg != null) {
                        wifiClient.sendVideoFrame(jpeg)
                    }
                }
                image.close()
            }

            try {
                cameraProvider?.unbindAll()
                boundCamera = cameraProvider?.bindToLifecycle(this, selector, preview, analysis)
            } catch (_: Exception) {
            }
        }, ContextCompat.getMainExecutor(this))
    }

    private fun stopCameraAndAudio() {
        cameraProvider?.unbindAll()
        audioStreamer.stop()
    }

    private fun imageProxyToCrispJpeg(image: ImageProxy, quality: Int): ByteArray? {
        return try {
            val rawBmp = image.toBitmap()
            val rot = image.imageInfo.rotationDegrees
            val oriented = if (rot != 0) {
                val m = Matrix().apply { postRotate(rot.toFloat()) }
                val r = Bitmap.createBitmap(rawBmp, 0, 0, rawBmp.width, rawBmp.height, m, true)
                rawBmp.recycle()
                r
            } else {
                rawBmp
            }

            val maxDim = 960
            val finalBmp = if (oriented.width > maxDim || oriented.height > maxDim) {
                val scale = maxDim.toFloat() / maxOf(oriented.width, oriented.height)
                val sw = (oriented.width * scale).toInt().coerceAtLeast(16)
                val sh = (oriented.height * scale).toInt().coerceAtLeast(16)
                val scaled = Bitmap.createScaledBitmap(oriented, sw, sh, true)
                oriented.recycle()
                scaled
            } else {
                oriented
            }

            val out = ByteArrayOutputStream()
            finalBmp.compress(Bitmap.CompressFormat.JPEG, quality, out)
            finalBmp.recycle()
            out.toByteArray()
        } catch (_: Exception) {
            null
        }
    }

    private fun updateTouchpadIndicator() {
        val padW = binding.stageTouchpad.width
        val padH = binding.stageTouchpad.height
        if (padW <= 0 || padH <= 0) return
        val lp = binding.camOverlayIndicator.layoutParams as FrameLayout.LayoutParams
        lp.width = (camNormW * padW).toInt().coerceAtLeast(24)
        lp.height = (camNormH * padH).toInt().coerceAtLeast(24)
        lp.leftMargin = (camNormX * padW).toInt()
        lp.topMargin = (camNormY * padH).toInt()
        binding.camOverlayIndicator.layoutParams = lp
    }

    private fun downloadMediaToPhone(item: RemoteMediaItem) {
        if (wifiClient.connectedIp.isBlank()) return
        val url = "http://${wifiClient.connectedIp}:${wifiClient.connectedPort}${item.downloadPath}"
        val req = DownloadManager.Request(Uri.parse(url))
            .setTitle(item.name)
            .setDescription("Downloading from FrameLink Desktop")
            .setNotificationVisibility(DownloadManager.Request.VISIBILITY_VISIBLE_NOTIFY_COMPLETED)
            .setDestinationInExternalPublicDir(Environment.DIRECTORY_DOWNLOADS, "FrameLink/${item.name}")
        val dm = getSystemService(DOWNLOAD_SERVICE) as DownloadManager
        dm.enqueue(req)
        Toast.makeText(this, "Downloading ${item.name} to Downloads/FrameLink", Toast.LENGTH_SHORT).show()
    }

    // --- WifiClientManager.Listener ---
    override fun onConnected(hostName: String, ip: String, port: Int) {
        binding.tvConnectionStatus.text = "Connected: $hostName ($ip)"
        binding.connectContainer.visibility = View.GONE
        binding.studioContainer.visibility = View.VISIBLE
        binding.btnDisconnect.visibility = View.VISIBLE
        startCameraAndAudio()
    }

    override fun onDisconnected(reason: String) {
        binding.tvConnectionStatus.text = "Disconnected: $reason"
        binding.connectContainer.visibility = View.VISIBLE
        binding.studioContainer.visibility = View.GONE
        binding.btnDisconnect.visibility = View.GONE
        stopScreenCast()
        stopCameraAndAudio()
    }

    override fun onStateSync(stateJson: JSONObject) {
        stateJson.optJSONObject("camera")?.let { cam ->
            camEnabled = cam.optBoolean("enabled", true)
            camNormX = cam.optDouble("x", camNormX.toDouble()).toFloat()
            camNormY = cam.optDouble("y", camNormY.toDouble()).toFloat()
            camNormW = cam.optDouble("w", camNormW.toDouble()).toFloat()
            camNormH = cam.optDouble("h", camNormH.toDouble()).toFloat()
            binding.btnToggleCam.text = if (camEnabled) "Cam: ON" else "Cam: OFF"
            binding.seekCamSize.progress = ((camNormW - 0.10f) * 100f).toInt().coerceIn(0, 55)
            updateTouchpadIndicator()
        }
        stateJson.optJSONObject("logo")?.let { logo ->
            logoEnabled = logo.optBoolean("enabled", false)
            binding.btnToggleLogo.text = if (logoEnabled) "Logo: ON" else "Logo: OFF"
        }
        stateJson.optJSONObject("title")?.let { title ->
            titleEnabled = title.optBoolean("enabled", false)
            binding.btnToggleTitle.text = if (titleEnabled) "Title: ON" else "Title: OFF"
        }
        stateJson.optJSONObject("recording")?.let { rec ->
            recordingStatus = rec.optString("status", "idle")
            binding.btnRecord.text = if (recordingStatus == "idle") "RECORD" else "STOP"
            binding.btnPause.text = if (recordingStatus == "paused") "Resume" else "Pause"
        }
        stateJson.optJSONObject("conference")?.let { conf ->
            currentRoomId = conf.optString("roomId", "tsl-studio")
        }
    }

    override fun onDesktopPreview(jpegBytes: ByteArray) {
        val bmp = BitmapFactory.decodeByteArray(jpegBytes, 0, jpegBytes.size) ?: return
        binding.ivDesktopPreview.setImageBitmap(bmp)
    }

    override fun onDesktopAudio(pcm16Bytes: ByteArray) {
        audioStreamer.playDesktopAudio(pcm16Bytes)
    }

    override fun onMediaUpdated(items: List<RemoteMediaItem>) {
        binding.mediaListContainer.removeAllViews()
        if (items.isEmpty()) {
            val empty = TextView(this).apply {
                text = "No recordings on PC yet. Start recording above!"
                setTextColor(ContextCompat.getColor(context, R.color.text_muted))
                textSize = 12f
            }
            binding.mediaListContainer.addView(empty)
            return
        }
        for (item in items.take(15)) {
            val row = LinearLayout(this).apply {
                orientation = LinearLayout.HORIZONTAL
                setPadding(0, 8, 0, 8)
                gravity = android.view.Gravity.CENTER_VERTICAL
            }
            val mb = String.format("%.1f MB", item.sizeBytes / (1024.0 * 1024.0))
            val label = TextView(this).apply {
                text = "${item.name} ($mb)"
                setTextColor(ContextCompat.getColor(context, R.color.text_primary))
                textSize = 12f
                layoutParams = LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1f)
            }
            val dlBtn = MaterialButton(this).apply {
                text = "Download"
                textSize = 11f
                setTextColor(0xFF071018.toInt())
                setBackgroundColor(ContextCompat.getColor(context, R.color.cyan))
                setOnClickListener { downloadMediaToPhone(item) }
            }
            row.addView(label)
            row.addView(dlBtn)
            binding.mediaListContainer.addView(row)
        }
    }

    override fun onPhoneCommand(command: String, payload: JSONObject?) {
        when (command) {
            "switch_lens" -> binding.btnFlipLens.performClick()
            "toggle_torch" -> binding.btnTorch.performClick()
        }
    }

    override fun onLatencyMeasured(latencyMs: Long) {
        wifiClient.sendTelemetry(
            if (useFrontCamera) "front" else "back",
            latencyMs,
            torchOn,
            ScreenCastService.isCasting
        )
    }

    override fun onHostsDiscovered(hosts: List<DiscoveredHost>) {
        binding.discoveredList.removeAllViews()
        if (hosts.isEmpty()) {
            binding.tvNoHosts.visibility = View.VISIBLE
            binding.tvNoHosts.text = "No FrameLink desktop found yet. Ensure same Wi-Fi/hotspot or scan QR."
            return
        }
        binding.tvNoHosts.visibility = View.GONE
        for (h in hosts) {
            val btn = MaterialButton(this).apply {
                text = "${h.host} (${h.ip}:${h.port})"
                setTextColor(ContextCompat.getColor(context, R.color.cyan))
                setBackgroundColor(ContextCompat.getColor(context, R.color.btn_surface))
                setOnClickListener { connectToHost(h.ip, h.port) }
            }
            binding.discoveredList.addView(btn)
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        stopScreenCast()
        stopCameraAndAudio()
        wifiClient.disconnect()
        camExecutor.shutdown()
    }
}
