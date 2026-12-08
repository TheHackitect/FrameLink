package com.thehackitect.framelink

import android.annotation.SuppressLint
import android.media.AudioFormat
import android.media.AudioRecord
import android.media.MediaRecorder
import kotlinx.coroutines.*

class AudioStreamer(
    private val onPcmChunk: (ByteArray) -> Unit
) {
    private val sampleRate = 16000
    private var audioRecord: AudioRecord? = null
    private var job: Job? = null

    @Volatile
    var isMuted: Boolean = false

    @SuppressLint("MissingPermission")
    fun start() {
        if (job?.isActive == true) return
        val minBuf = AudioRecord.getMinBufferSize(
            sampleRate,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT
        ).coerceAtLeast(3200)

        val rec = AudioRecord(
            MediaRecorder.AudioSource.MIC,
            sampleRate,
            AudioFormat.CHANNEL_IN_MONO,
            AudioFormat.ENCODING_PCM_16BIT,
            minBuf * 2
        )
        if (rec.state != AudioRecord.STATE_INITIALIZED) {
            rec.release()
            return
        }
        audioRecord = rec
        rec.startRecording()

        job = CoroutineScope(Dispatchers.IO).launch {
            val chunk = ByteArray(1600) // ~50ms @ 16kHz 16-bit mono
            while (isActive) {
                val read = rec.read(chunk, 0, chunk.size)
                if (read > 0 && !isMuted) {
                    onPcmChunk(if (read == chunk.size) chunk.copyOf() else chunk.copyOf(read))
                }
            }
        }
    }

    fun stop() {
        job?.cancel()
        job = null
        try {
            audioRecord?.stop()
        } catch (_: Exception) {
        }
        audioRecord?.release()
        audioRecord = null
    }
}
