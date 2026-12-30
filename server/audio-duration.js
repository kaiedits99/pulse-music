// Audio duration reader for uploaded tracks. Dependency-free: parses the file
// headers of every format the upload page accepts (WAV, MP3, M4A/MP4, OGG,
// FLAC, AAC) and returns the length in seconds, or null when it cannot be
// determined.
//
// The previous implementation only understood WAV, so every MP3/M4A/OGG/FLAC/
// AAC upload was stored with duration 0 and every player showed 0:00.
import fs from 'fs';

/** Read up to `length` bytes at `offset`, returning a Buffer (short file → short buffer). */
function readAt(filePath, offset, length) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(length);
    const bytes = fs.readSync(fd, buf, 0, length, offset);
    return buf.subarray(0, bytes);
  } finally {
    fs.closeSync(fd);
  }
}

/* ------------------------------------------------------------------ */
/* WAV — data chunk size / (sample rate * channels * bytesPerSample)  */
/* ------------------------------------------------------------------ */
function wavDuration(filePath) {
  try {
    if (!/\.wav$/i.test(filePath)) return null;
    const header = readAt(filePath, 0, 44);
    if (header.length < 44 || header.toString('ascii', 0, 4) !== 'RIFF') return null;
    const sampleRate = header.readUInt32LE(24);
    const channels = header.readUInt16LE(22);
    const bitsPerSample = header.readUInt16LE(34);
    if (!sampleRate || !channels || !bitsPerSample) return null;
    // Scan chunks for the `data` chunk (its size is at offset 4 of the chunk).
    let offset = 12;
    const fileSize = fs.statSync(filePath).size;
    while (offset + 8 <= fileSize) {
      const chunk = readAt(filePath, offset, 8);
      const id = chunk.toString('ascii', 0, 4);
      const size = chunk.readUInt32LE(4);
      if (id === 'data') {
        return Math.round((size / (sampleRate * channels * (bitsPerSample / 8))) * 100) / 100;
      }
      offset += 8 + size + (size % 2); // chunks are word-aligned
    }
    return null;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* MP3 — Xing/Info frame count when present, else average-bitrate      */
/* estimate from frames sampled across the file.                        */
/* ------------------------------------------------------------------ */
const MP3_BITRATES = {
  // [versionKey][layer] → bitrate table in kbit/s, index 0 = free/reserved.
  '1/1': [0, 32, 64, 96, 128, 160, 192, 224, 256, 288, 320, 352, 384, 416, 448],
  '1/2': [0, 32, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 384],
  '1/3': [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320],
  '2/1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  '2/2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  '2/3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  '2.5/1': [0, 32, 48, 56, 64, 80, 96, 112, 128, 144, 160, 176, 192, 224, 256],
  '2.5/2': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
  '2.5/3': [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160],
};
const MP3_SAMPLE_RATES = {
  '1': [44100, 48000, 32000],
  '2': [22050, 24000, 16000],
  '2.5': [11025, 12000, 8000],
};

/** Decode an MPEG audio frame header at `buf[off]`; null when not a valid frame. */
function readMp3Frame(buf, off) {
  if (off + 3 > buf.length) return null;
  if (buf[off] !== 0xff || (buf[off + 1] & 0xe0) !== 0xe0) return null;
  const versionBits = (buf[off + 1] >> 3) & 3; // 3 = MPEG1, 2 = MPEG2, 0 = MPEG2.5, 1 = reserved
  const layerBits = (buf[off + 1] >> 1) & 3; // 3 = Layer I, 2 = II, 1 = III
  if (versionBits === 1) return null;
  const versionKey = versionBits === 3 ? '1' : versionBits === 2 ? '2' : '2.5';
  const layerKey = layerBits === 3 ? '1' : layerBits === 2 ? '2' : '3';
  const bitrateIndex = (buf[off + 2] >> 4) & 0x0f;
  const rateIndex = (buf[off + 2] >> 2) & 3;
  if (!bitrateIndex || bitrateIndex === 15) return null;
  const table = MP3_BITRATES[`${versionKey}/${layerKey}`];
  const bitrate = table ? table[bitrateIndex] : null;
  const sampleRate = MP3_SAMPLE_RATES[versionKey] ? MP3_SAMPLE_RATES[versionKey][rateIndex] : null;
  if (!bitrate || !sampleRate) return null;
  const padding = (buf[off + 2] >> 1) & 1;
  let frameLength;
  if (layerBits === 3) {
    frameLength = Math.floor((12 * bitrate * 1000) / sampleRate) * 4 + padding * 4;
  } else if (versionKey === '1') {
    frameLength = Math.floor((144 * bitrate * 1000) / sampleRate) + padding;
  } else {
    frameLength = Math.floor((72 * bitrate * 1000) / sampleRate) + padding;
  }
  return { versionKey, layerKey, bitrate, sampleRate, frameLength };
}

function mp3Duration(filePath) {
  try {
    if (!/\.mp3$/i.test(filePath)) return null;
    const size = fs.statSync(filePath).size;
    // Skip an ID3v2 tag at the start.
    let start = 0;
    const head = readAt(filePath, 0, 10);
    if (head.length === 10 && head.toString('ascii', 0, 3) === 'ID3') {
      start = 10 + head.readUInt32BE(6);
    }

    // Exact length from a Xing/Info (VBR) header in the first frames.
    for (let probe = 0; probe < 2; probe += 1) {
      const at = start + probe * 4;
      const frame = readMp3Frame(readAt(filePath, at, 4096), 0);
      if (!frame) continue;
      const side = readAt(filePath, at + 4, 12);
      const tag = side.toString('ascii', 0, 4);
      if (tag === 'Xing' || tag === 'Info') {
        const frames = side.length >= 12 ? side.readUInt32BE(4) : 0;
        const perFrame = frame.versionKey === '1' ? 1152 : 576;
        if (frames > 0) return Math.round((frames * perFrame / frame.sampleRate) * 100) / 100;
      }
    }

    // Estimate: average the bitrate of frames sampled across the file, then
    // duration = total bits / average bitrate.
    const samplePoints = [start, start + Math.floor(size / 4), start + Math.floor(size / 2), start + Math.floor(size * 3 / 4), Math.max(start, size - 65536)];
    let bitrateSum = 0;
    let bitrateCount = 0;
    for (const at of samplePoints) {
      if (at >= size) continue;
      const frame = readMp3Frame(readAt(filePath, Math.min(at, Math.max(0, size - 4096)), 4096), 0);
      if (frame) {
        bitrateSum += frame.bitrate;
        bitrateCount += 1;
      }
    }
    if (!bitrateCount) return null;
    const avgBitrate = bitrateSum / bitrateCount; // kbit/s
    return Math.round(((size - start) * 8 / (avgBitrate * 1000)) * 100) / 100;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* MP4 / M4A — the `mvhd` box holds timescale + duration                */
/* ------------------------------------------------------------------ */
function mp4Duration(filePath) {
  try {
    if (!/\.(m4a|mp4|aac)$/i.test(filePath)) return null;
    const size = fs.statSync(filePath).size;
    const head = readAt(filePath, 0, size);
    const idx = head.indexOf('mvhd');
    if (idx < 0) return null;
    const version = head[idx + 4];
    if (version === 1) {
      const timescale = head.readUInt32BE(idx + 24);
      const duration = head.readBigUInt64BE(idx + 28);
      if (!timescale) return null;
      return Math.round((Number(duration) / timescale) * 100) / 100;
    }
    const timescale = head.readUInt32BE(idx + 16);
    const duration = head.readUInt32BE(idx + 20);
    if (!timescale) return null;
    return Math.round((duration / timescale) * 100) / 100;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* OGG — the last page's granule position / stream sample rate          */
/* ------------------------------------------------------------------ */
function oggDuration(filePath) {
  try {
    if (!/\.ogg$/i.test(filePath)) return null;
    const size = fs.statSync(filePath).size;
    const head = readAt(filePath, 0, Math.min(size, 65536));
    // Sample rate from a Vorbis identification header or an OpusHead.
    let sampleRate = null;
    const vorbisIdx = head.indexOf('vorbis');
    if (vorbisIdx >= 0 && head.length >= vorbisIdx + 16) sampleRate = head.readUInt32LE(vorbisIdx + 11);
    if (!sampleRate) {
      const opusIdx = head.indexOf('OpusHead');
      if (opusIdx >= 0 && head.length >= opusIdx + 16) sampleRate = head.readUInt32LE(opusIdx + 13);
    }
    if (!sampleRate) return null;

    // Walk the Ogg pages from the start; the last page's granule position is
    // the total number of samples encoded in the stream.
    const fd = fs.openSync(filePath, 'r');
    let lastGranule = null;
    try {
      let offset = 0;
      while (offset + 27 <= size) {
        const header = Buffer.alloc(27);
        const bytes = fs.readSync(fd, header, 0, 27, offset);
        if (bytes < 27 || header.toString('ascii', 0, 4) !== 'OggS') break;
        lastGranule = header.readBigUInt64BE(6);
        const segmentCount = header[26];
        const segments = Buffer.alloc(segmentCount);
        fs.readSync(fd, segments, 0, segmentCount, offset + 27);
        const pageSize = 27 + segmentCount + segments.reduce((sum, s) => sum + s, 0);
        if (pageSize <= 0) break;
        offset += pageSize;
      }
    } finally {
      fs.closeSync(fd);
    }
    if (lastGranule == null) return null;
    return Math.round((Number(lastGranule) / sampleRate) * 100) / 100;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* FLAC — STREAMINFO carries the total sample count                     */
/* ------------------------------------------------------------------ */
function flacDuration(filePath) {
  try {
    if (!/\.flac$/i.test(filePath)) return null;
    const head = readAt(filePath, 0, 42);
    if (head.length < 42 || head.toString('ascii', 0, 4) !== 'fLaC') return null;
    // First metadata block must be STREAMINFO: 4-byte header (type 0), then 34 bytes.
    if ((head[4] >> 5) !== 0) return null;
    const si = head.subarray(8, 42);
    if (si.length < 18) return null;
    // STREAMINFO layout (18 data bytes): min/max block, min/max frame, then
    // 20-bit sample rate, 3-bit channels-1 + 5-bit bps-1, 36-bit total samples.
    const sampleRate = (si[10] << 12) | (si[11] << 4) | (si[12] >> 4);
    const totalSamples = (BigInt((si[13] >> 4) & 0x0f) << 32n) | (BigInt(si[14]) << 24n) | (BigInt(si[15]) << 16n) | (BigInt(si[16]) << 8n) | BigInt(si[17]);
    if (!sampleRate || totalSamples <= 0n) return null;
    return Math.round((Number(totalSamples) / sampleRate) * 100) / 100;
  } catch {
    return null;
  }
}

/* ------------------------------------------------------------------ */
/* AAC in ADTS — sum the frame lengths, 1024 samples per frame         */
/* ------------------------------------------------------------------ */
const ADTS_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050, 16000, 12000, 11025, 8000, 7350];

function adtsDuration(filePath) {
  try {
    if (!/\.aac$/i.test(filePath)) return null;
    const size = fs.statSync(filePath).size;
    const head = readAt(filePath, 0, Math.min(size, 65536));
    if (head.length < 7 || head[0] !== 0xff || (head[1] & 0xf6) !== 0xf0) return null;
    const rateIndex = (head[2] >> 2) & 0x0f;
    const sampleRate = ADTS_SAMPLE_RATES[rateIndex];
    if (!sampleRate) return null;

    // Walk the frames; each ADTS frame length is encoded in its header.
    let offset = 0;
    let frames = 0;
    while (offset + 7 <= head.length) {
      if (head[offset] !== 0xff || (head[offset + 1] & 0xf6) !== 0xf0) break;
      const frameLength = ((head[offset + 3] & 0x03) << 11) | (head[offset + 4] << 3) | ((head[offset + 5] >> 5) & 0x07);
      if (frameLength < 7 || offset + frameLength > head.length) break;
      offset += frameLength;
      frames += 1;
    }
    if (!frames) return null;
    return Math.round(((frames * 1024) / sampleRate) * 100) / 100;
  } catch {
    return null;
  }
}

/** Total duration in seconds for any supported audio file, or null. */
export function audioDuration(filePath) {
  if (!filePath || typeof filePath !== 'string') return null;
  const ext = filePath.toLowerCase();
  if (ext.endsWith('.wav')) return wavDuration(filePath);
  if (ext.endsWith('.mp3')) return mp3Duration(filePath);
  if (ext.endsWith('.m4a') || ext.endsWith('.mp4')) return mp4Duration(filePath);
  if (ext.endsWith('.ogg')) return oggDuration(filePath);
  if (ext.endsWith('.flac')) return flacDuration(filePath);
  if (ext.endsWith('.aac')) return adtsDuration(filePath);
  return null;
}
