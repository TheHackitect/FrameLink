package com.thehackitect.framelink

import android.Manifest
import android.annotation.SuppressLint
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.ImageFormat
import android.graphics.Matrix
import android.graphics.Rect
import android.graphics.YuvImage
import android.os.Bundle
import android.util.Size
import android.view.MotionEvent
import android.view.View
import android.widget.FrameLayout
import android.widget.SeekBar
import android.widget.Toast
import androidx.activity.result.contract.ActivityResultContracts
import androidx.appcompat.app.AppCompatActivity
import androidx.camera.core.*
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

    private var camNormX = 0.74f
    private var camNormY = 0.66f
    private var camNormW = 0.22f
    private var camNormH = 0.28f
    private var camEnabled = true
    private var logoEnabled = false
    private var titleEnabled = false
    private var recordingStatus = "idle"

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
            stopCameraAndAudio()
            wifiClient.disconnect()
        }

        binding.btnRecord.setOnClickListener { wifiClient.sendCommand("toggle_record") }
        binding.btnPause.setOnClickListener { wifiClient.sendCommand("toggle_pause") }
        binding.btnSnapshot.setOnClickListener { wifiClient.sendCommand("snapshot") }

        binding.btnFlipLens.setOnClickListener {
            useFrontCamera = !useFrontCamera
            torchOn = false
            bindCamera()
            wifiClient.sendTelemetry(if (useFrontCamera) "front" else "back", 0, torchOn)
        }

        binding.btnTorch.setOnClickListener {
            if (!useFrontCamera) {
                torchOn = !torchOn
                boundCamera?.cameraControl?.enableTorch(torchOn)
                wifiClient.sendTelemetry("back", 0, torchOn)
            } else {
                Toast.makeText(this, "Switch to back lens for torch", Toast.LENGTH_SHORT).show()
            }
        }

        binding.btnPhoneMicMute.setOnClickListener {
            audioStreamer.isMuted = !audioStreamer.isMuted
            binding.btnPhoneMicMute.text = if (audioStreamer.isMuted) "Mic: OFF" else "Mic: ON"
        }

        // Interactive Touchpad Drag -> moves Desktop Camera Overlay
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
        permLauncher.launch(arrayOf(Manifest.permission.CAMERA, Manifest.permission.RECORD_AUDIO))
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

            val analysis = ImageAnalysis.Builder()
                .setTargetResolution(Size(640, 480))
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .build()

            analysis.setAnalyzer(camExecutor) { image ->
                val now = System.currentTimeMillis()
                if (wifiClient.isConnected && now - lastFrameSentMs >= 32) {
                    lastFrameSentMs = now
                    val jpeg = yuvToJpeg(image, 72)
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

    private fun yuvToJpeg(image: ImageProxy, quality: Int): ByteArray? {
        return try {
            val yBuffer = image.planes[0].buffer
            val uBuffer = image.planes[1].buffer
            val vBuffer = image.planes[2].buffer
            val ySize = yBuffer.remaining()
            val uSize = uBuffer.remaining()
            val vSize = vBuffer.remaining()
            val nv21 = ByteArray(ySize + uSize + vSize)
            yBuffer.get(nv21, 0, ySize)
            vBuffer.get(nv21, ySize, vSize)
            uBuffer.get(nv21, ySize + vSize, uSize)

            val yuvImage = YuvImage(nv21, ImageFormat.NV21, image.width, image.height, null)
            val out = ByteArrayOutputStream()
            yuvImage.compressToJpeg(Rect(0, 0, image.width, image.height), quality, out)
            val rawJpeg = out.toByteArray()

            val rot = image.imageInfo.rotationDegrees
            if (rot == 0) return rawJpeg
            val bmp = BitmapFactory.decodeByteArray(rawJpeg, 0, rawJpeg.size)
            val matrix = Matrix().apply { postRotate(rot.toFloat()) }
            val rotated = Bitmap.createBitmap(bmp, 0, 0, bmp.width, bmp.height, matrix, true)
            val rotOut = ByteArrayOutputStream()
            rotated.compress(Bitmap.CompressFormat.JPEG, quality, rotOut)
            bmp.recycle()
            rotated.recycle()
            rotOut.toByteArray()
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

    // --- WifiClientManager.Listener ---
    override fun onConnected(hostName: String) {
        binding.tvConnectionStatus.text = "Connected: $hostName"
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
    }

    override fun onDesktopPreview(jpegBytes: ByteArray) {
        val bmp = BitmapFactory.decodeByteArray(jpegBytes, 0, jpegBytes.size) ?: return
        binding.ivDesktopPreview.setImageBitmap(bmp)
    }

    override fun onPhoneCommand(command: String, payload: JSONObject?) {
        when (command) {
            "switch_lens" -> binding.btnFlipLens.performClick()
            "toggle_torch" -> binding.btnTorch.performClick()
        }
    }

    override fun onLatencyMeasured(latencyMs: Long) {
        wifiClient.sendTelemetry(if (useFrontCamera) "front" else "back", latencyMs, torchOn)
    }

    override fun onHostsDiscovered(hosts: List<DiscoveredHost>) {
        binding.discoveredList.removeAllViews()
        if (hosts.isEmpty()) {
            binding.tvNoHosts.visibility = View.VISIBLE
            binding.tvNoHosts.text = "No FrameLink desktop found yet. Ensure same Wi-Fi or scan QR."
            return
        }
        binding.tvNoHosts.visibility = View.GONE
        for (h in hosts) {
            val btn = MaterialButton(this).apply {
                text = "${h.host} (${h.ip}:${h.port})"
                setTextColor(ContextCompat.getColor(context, R.color.cyan))
                setBackgroundColor(0xFF1E293B.toInt())
                setOnClickListener { connectToHost(h.ip, h.port) }
            }
            binding.discoveredList.addView(btn)
        }
    }

    override fun onDestroy() {
        super.onDestroy()
        stopCameraAndAudio()
        wifiClient.disconnect()
        camExecutor.shutdown()
    }
}
