package com.thehackitect.framelink

import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Test

class FrameLinkProtocolTest {
    @Test
    fun binaryPacketRoundTripPreservesTypeTimestampAndPayload() {
        val payload = byteArrayOf(0x11, 0x22, 0x33, 0x44, 0x55)
        val ts = 123456789L
        val encoded = FrameLinkProtocol.encodeBinaryPacket(FrameLinkProtocol.BIN_PHONE_VIDEO, payload, ts)
        val decoded = FrameLinkProtocol.decodeBinaryPacket(encoded)

        assertEquals(FrameLinkProtocol.BIN_PHONE_VIDEO, decoded.type)
        assertEquals(ts, decoded.timestampMs)
        assertArrayEquals(payload, decoded.payload)
    }

    @Test
    fun clampNormalizedRestrictsOutOfBoundsCoordinates() {
        assertEquals(0f, FrameLinkProtocol.clampNormalized(-0.4f), 0.0001f)
        assertEquals(1f, FrameLinkProtocol.clampNormalized(1.5f), 0.0001f)
        assertEquals(0.42f, FrameLinkProtocol.clampNormalized(0.42f), 0.0001f)
    }
}
