package com.thehackitect.framelink

import android.content.Intent
import android.os.Bundle
import android.widget.Button
import androidx.appcompat.app.AppCompatActivity
import androidx.camera.core.CameraSelector
import androidx.camera.core.ImageAnalysis
import androidx.camera.core.Preview
import androidx.camera.lifecycle.ProcessCameraProvider
import androidx.camera.view.PreviewView
import androidx.core.content.ContextCompat
import com.google.zxing.BinaryBitmap
import com.google.zxing.MultiFormatReader
import com.google.zxing.PlanarYUVLuminanceSource
import com.google.zxing.common.HybridBinarizer
import java.util.concurrent.Executors

class QrScannerActivity : AppCompatActivity() {

    private val executor = Executors.newSingleThreadExecutor()
    private val reader = MultiFormatReader()
    private var finished = false

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_qr_scanner)

        findViewById<Button>(R.id.btnCancelQr).setOnClickListener {
            setResult(RESULT_CANCELED)
            finish()
        }

        val previewView = findViewById<PreviewView>(R.id.qrPreviewView)
        val future = ProcessCameraProvider.getInstance(this)
        future.addListener({
            val provider = future.get()
            val preview = Preview.Builder().build().also {
                it.surfaceProvider = previewView.surfaceProvider
            }

            val analysis = ImageAnalysis.Builder()
                .setBackpressureStrategy(ImageAnalysis.STRATEGY_KEEP_ONLY_LATEST)
                .build()

            analysis.setAnalyzer(executor) { image ->
                if (finished) {
                    image.close()
                    return@setAnalyzer
                }
                try {
                    val plane = image.planes[0]
                    val buffer = plane.buffer
                    val data = ByteArray(buffer.remaining())
                    buffer.get(data)

                    val source = PlanarYUVLuminanceSource(
                        data,
                        plane.rowStride,
                        image.height,
                        0,
                        0,
                        image.width,
                        image.height,
                        false
                    )
                    val bitmap = BinaryBitmap(HybridBinarizer(source))
                    val result = reader.decode(bitmap)
                    finished = true
                    runOnUiThread {
                        val out = Intent().putExtra("qr_payload", result.text)
                        setResult(RESULT_OK, out)
                        finish()
                    }
                } catch (_: Exception) {
                } finally {
                    reader.reset()
                    image.close()
                }
            }

            provider.unbindAll()
            provider.bindToLifecycle(this, CameraSelector.DEFAULT_BACK_CAMERA, preview, analysis)
        }, ContextCompat.getMainExecutor(this))
    }

    override fun onDestroy() {
        super.onDestroy()
        executor.shutdown()
    }
}
