package com.streamcast.app.live

import java.io.ByteArrayOutputStream

/**
 * Pure-Kotlin FLV (Flash Video) コンテナマルチプレクサ
 * Android MediaCodec (H.264 + AAC) の出力をリアルタイム FLV タグへパックし、
 * サーバーの WSS (/video/ws/live-ingest?format=flv) -> FFmpeg -> RTMP へゼロコピー送信します。
 */
class FlvMuxer {

    fun buildFlvHeader(hasVideo: Boolean, hasAudio: Boolean): ByteArray {
        var flags = 0
        if (hasVideo) flags = flags or 0x01
        if (hasAudio) flags = flags or 0x04
        return byteArrayOf(
            0x46, 0x4C, 0x56, // "FLV"
            0x01,             // version 1
            flags.toByte(),
            0x00, 0x00, 0x00, 0x09, // data offset = 9
            0x00, 0x00, 0x00, 0x00  // PreviousTagSize0 = 0
        )
    }

    fun buildAvcSequenceHeader(spsRaw: ByteArray, ppsRaw: ByteArray): ByteArray {
        val sps = stripAnnexBStartCode(spsRaw)
        val pps = stripAnnexBStartCode(ppsRaw)
        val profileIdc = if (sps.size > 1) sps[1].toInt() and 0xFF else 0x42
        val profileCompat = if (sps.size > 2) sps[2].toInt() and 0xFF else 0x00
        val levelIdc = if (sps.size > 3) sps[3].toInt() and 0xFF else 0x1F

        val body = ByteArrayOutputStream(24 + sps.size + pps.size)
        // VideoTagHeader: keyframe (1) + AVC (7) = 0x17, AVCPacketType=0 (seq header), CTS=0
        body.write(0x17)
        body.write(0x00)
        body.write(0x00); body.write(0x00); body.write(0x00)
        // AVCDecoderConfigurationRecord
        body.write(0x01)
        body.write(profileIdc)
        body.write(profileCompat)
        body.write(levelIdc)
        body.write(0xFF) // lengthSizeMinusOne = 3 (4-byte NALU lengths)
        body.write(0xE1) // numOfSequenceParameterSets = 1
        body.write((sps.size ushr 8) and 0xFF)
        body.write(sps.size and 0xFF)
        body.write(sps)
        body.write(0x01) // numOfPictureParameterSets = 1
        body.write((pps.size ushr 8) and 0xFF)
        body.write(pps.size and 0xFF)
        body.write(pps)

        return wrapFlvTag(TAG_VIDEO, 0L, body.toByteArray())
    }

    fun buildAvcVideoTag(annexBFrame: ByteArray, timestampMs: Long, isKeyFrame: Boolean): ByteArray? {
        val nalus = splitAnnexBNalus(annexBFrame)
        if (nalus.isEmpty()) return null
        val body = ByteArrayOutputStream(annexBFrame.size + 32)
        val frameType = if (isKeyFrame) 0x17 else 0x27
        body.write(frameType)
        body.write(0x01) // AVCPacketType = 1 (NALU)
        body.write(0x00); body.write(0x00); body.write(0x00) // CTS = 0

        var written = 0
        for (nalu in nalus) {
            if (nalu.isEmpty()) continue
            val nalType = nalu[0].toInt() and 0x1F
            // SPS(7), PPS(8), AUD(9) はシーケンスヘッダで送信済みのためスキップ
            if (nalType == 7 || nalType == 8 || nalType == 9) continue
            val len = nalu.size
            body.write((len ushr 24) and 0xFF)
            body.write((len ushr 16) and 0xFF)
            body.write((len ushr 8) and 0xFF)
            body.write(len and 0xFF)
            body.write(nalu)
            written++
        }
        if (written == 0) return null
        return wrapFlvTag(TAG_VIDEO, timestampMs.coerceAtLeast(0L), body.toByteArray())
    }

    fun buildAacSequenceHeader(audioSpecificConfig: ByteArray): ByteArray {
        val body = ByteArray(2 + audioSpecificConfig.size)
        body[0] = 0xAF.toByte() // AAC(10), 44kHz(3), 16bit(1), Stereo(1)
        body[1] = 0x00          // AACPacketType = 0 (sequence header)
        System.arraycopy(audioSpecificConfig, 0, body, 2, audioSpecificConfig.size)
        return wrapFlvTag(TAG_AUDIO, 0L, body)
    }

    fun buildAacAudioTag(aacData: ByteArray, timestampMs: Long): ByteArray? {
        if (aacData.isEmpty()) return null
        // ADTS ヘッダ (0xFFF) が付いている場合は 7 バイトを除去して raw AAC にする
        val offset = if (aacData.size > 7 && (aacData[0].toInt() and 0xFF) == 0xFF && (aacData[1].toInt() and 0xF0) == 0xF0) 7 else 0
        val payloadLen = aacData.size - offset
        if (payloadLen <= 0) return null
        val body = ByteArray(2 + payloadLen)
        body[0] = 0xAF.toByte()
        body[1] = 0x01 // AACPacketType = 1 (raw)
        System.arraycopy(aacData, offset, body, 2, payloadLen)
        return wrapFlvTag(TAG_AUDIO, timestampMs.coerceAtLeast(0L), body)
    }

    private fun wrapFlvTag(tagType: Int, tsMs: Long, data: ByteArray): ByteArray {
        val dataSize = data.size
        val tagTotal = 11 + dataSize
        val out = ByteArray(tagTotal + 4)
        out[0] = tagType.toByte()
        out[1] = ((dataSize ushr 16) and 0xFF).toByte()
        out[2] = ((dataSize ushr 8) and 0xFF).toByte()
        out[3] = (dataSize and 0xFF).toByte()
        val ts = tsMs.toInt()
        out[4] = ((ts ushr 16) and 0xFF).toByte()
        out[5] = ((ts ushr 8) and 0xFF).toByte()
        out[6] = (ts and 0xFF).toByte()
        out[7] = ((ts ushr 24) and 0xFF).toByte() // TimestampExtended
        out[8] = 0; out[9] = 0; out[10] = 0       // StreamID = 0
        System.arraycopy(data, 0, out, 11, dataSize)
        val p = tagTotal
        out[p] = ((tagTotal ushr 24) and 0xFF).toByte()
        out[p + 1] = ((tagTotal ushr 16) and 0xFF).toByte()
        out[p + 2] = ((tagTotal ushr 8) and 0xFF).toByte()
        out[p + 3] = (tagTotal and 0xFF).toByte()
        return out
    }

    private fun stripAnnexBStartCode(buf: ByteArray): ByteArray {
        if (buf.size >= 4 && buf[0] == 0.toByte() && buf[1] == 0.toByte() && buf[2] == 0.toByte() && buf[3] == 1.toByte()) {
            return buf.copyOfRange(4, buf.size)
        }
        if (buf.size >= 3 && buf[0] == 0.toByte() && buf[1] == 0.toByte() && buf[2] == 1.toByte()) {
            return buf.copyOfRange(3, buf.size)
        }
        return buf
    }

    private fun splitAnnexBNalus(buf: ByteArray): List<ByteArray> {
        val starts = mutableListOf<Int>()
        val scLens = mutableListOf<Int>()
        var i = 0
        while (i + 2 < buf.size) {
            if (buf[i] == 0.toByte() && buf[i + 1] == 0.toByte()) {
                if (i + 3 < buf.size && buf[i + 2] == 0.toByte() && buf[i + 3] == 1.toByte()) {
                    starts.add(i); scLens.add(4); i += 4; continue
                } else if (buf[i + 2] == 1.toByte()) {
                    starts.add(i); scLens.add(3); i += 3; continue
                }
            }
            i++
        }
        if (starts.isEmpty()) return listOf(buf)
        val result = mutableListOf<ByteArray>()
        for (idx in starts.indices) {
            val dataStart = starts[idx] + scLens[idx]
            val dataEnd = if (idx + 1 < starts.size) starts[idx + 1] else buf.size
            if (dataEnd > dataStart) {
                result.add(buf.copyOfRange(dataStart, dataEnd))
            }
        }
        return result
    }

    companion object {
        private const val TAG_AUDIO = 8
        private const val TAG_VIDEO = 9
    }
}
