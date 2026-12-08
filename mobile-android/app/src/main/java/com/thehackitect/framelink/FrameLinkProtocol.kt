package com.thehackitect.framelink

import java.nio.ByteBuffer
import java.nio.ByteOrder

object FrameLinkProtocol {
    const val UDP_DISCOVERY_PORT = 47890
    const val WS_SERVER_PORT = 47891
    const val DISCOVERY_MAGIC = "FRAMELINK_DISCOVER_V1"

    const val BIN_PHONE_VIDEO: Byte = 0x01
    const val BIN_PHONE_AUDIO: Byte = 0x02
    const val BIN_DESKTOP_PREVIEW: Byte = 0x03
    const val BIN_DESKTOP_AUDIO: Byte = 0x04
    const val BIN_PHONE_SCREEN: Byte = 0x05

    data class BinaryPacket(
        val type: Byte,
        val timestampMs: Long,
        val payload: ByteArray
    )

    fun encodeBinaryPacket(typeByte: Byte, payload: ByteArray, timestampMs: Long = System.currentTimeMillis()): ByteArray {
        val out = ByteArray(5 + payload.size)
        out[0] = typeByte
        val ts = timestampMs.toInt()
        out[1] = ((ts ushr 24) and 0xFF).toByte()
        out[2] = ((ts ushr 16) and 0xFF).toByte()
        out[3] = ((ts ushr 8) and 0xFF).toByte()
        out[4] = (ts and 0xFF).toByte()
        System.arraycopy(payload, 0, out, 5, payload.size)
        return out
    }

    fun decodeBinaryPacket(bytes: ByteArray): BinaryPacket {
        require(bytes.size >= 5) { "Binary packet too short" }
        val type = bytes[0]
        val bb = ByteBuffer.wrap(bytes, 1, 4).order(ByteOrder.BIG_ENDIAN)
        val ts = bb.int.toLong() and 0xFFFFFFFFL
        val payload = bytes.copyOfRange(5, bytes.size)
        return BinaryPacket(type, ts, payload)
    }

    fun clampNormalized(v: Float, min: Float = 0f, max: Float = 1f): Float {
        return v.coerceIn(min, max)
    }
}
