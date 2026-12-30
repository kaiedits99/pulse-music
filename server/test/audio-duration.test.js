// Duration reader: every format the upload page accepts must report its real
// length. The old WAV-only reader left MP3/M4A/OGG/FLAC/AAC uploads at 0,
// which made every player show 0:00.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { audioDuration } from '../audio-duration.js';
import { startServer, call } from './helpers.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-audio-dur-'));
after(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

function write(name, buf) {
  const p = path.join(tmp, name);
  fs.writeFileSync(p, buf);
  return p;
}

test('WAV duration comes from the data chunk', () => {
  const buf = Buffer.alloc(44 + 8000 * 2 * 5);
  buf.write('RIFF', 0); buf.write('WAVE', 8);
  buf.write('fmt ', 12); buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20); // PCM
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(8000, 24);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36); buf.writeUInt32LE(8000 * 2 * 5, 40);
  assert.equal(audioDuration(write('a.wav', buf)), 5);
});

test('MP3 duration is estimated from the frame bitrate', () => {
  // MPEG1 Layer III, 128 kbit/s, 44100 Hz. Frame = floor(144*128000/44100) = 417 bytes.
  const frameLen = Math.floor((144 * 128000) / 44100);
  const frames = Math.round((44100 * 10) / 1152);
  const buf = Buffer.alloc(frameLen * frames);
  for (let i = 0; i < frames; i += 1) {
    const off = i * frameLen;
    buf[off] = 0xff; buf[off + 1] = 0xfb; // sync + MPEG1 Layer III
    buf[off + 2] = (9 << 4); // bitrate idx 9 → 128 kbit/s, rate idx 0 → 44100
    buf[off + 3] = 0;
  }
  const d = audioDuration(write('a.mp3', buf));
  assert.ok(d > 9 && d < 11, `expected ~10s, got ${d}`);
});

test('MP3 duration uses a Xing frame count when present', () => {
  const frameLen = Math.floor((144 * 128000) / 44100);
  // Xing counts frames; ~7 s at 44100 Hz = 268 frames of 1152 samples.
  const frames = Math.round((44100 * 7) / 1152);
  const buf = Buffer.alloc(frameLen * frames);
  for (let i = 0; i < frames; i += 1) {
    const off = i * frameLen;
    buf[off] = 0xff; buf[off + 1] = 0xfb; buf[off + 2] = (9 << 4); buf[off + 3] = 0;
  }
  // Xing header in the first frame's side info: 'Xing' + frame count.
  buf.write('Xing', 4);
  buf.writeUInt32BE(frames, 8);
  const expected = Math.round((frames * 1152 / 44100) * 100) / 100;
  assert.equal(audioDuration(write('b.mp3', buf)), expected);
});

test('M4A duration comes from the mvhd box', () => {
  // ftyp box + mvhd box (version 0): after the 4-byte type, version/flags
  // (4), creation (4), modification (4), timescale (4), duration (4).
  const mvhd = Buffer.alloc(28);
  mvhd.writeUInt32BE(28, 0);
  mvhd.write('mvhd', 4);
  mvhd.writeUInt32BE(1000, 20); // timescale
  mvhd.writeUInt32BE(4250, 24); // duration → 4.25 s
  const ftyp = Buffer.alloc(16);
  ftyp.writeUInt32BE(16, 0); ftyp.write('ftyp', 4); ftyp.write('M4A ', 8); ftyp.write('M4A ', 12);
  assert.equal(audioDuration(write('a.m4a', Buffer.concat([ftyp, mvhd]))), 4.25);
});

test('OGG duration is the last page granule / sample rate', () => {
  // An Ogg page = 27-byte header + segment-length table + packet data.
  const page = (granule, packets) => {
    const header = Buffer.alloc(27);
    header.write('OggS', 0);
    header.writeBigUInt64BE(BigInt(granule), 6);
    header[26] = packets.length;
    return Buffer.concat([header, Buffer.from(packets.map((p) => p.length)), Buffer.concat(packets)]);
  };
  // Page 1: a Vorbis identification header (sample rate 48000 at packet offset 12).
  const vorbis = Buffer.alloc(16);
  vorbis[0] = 0x01; vorbis.write('vorbis', 1);
  vorbis.writeUInt32LE(0, 7); // version
  vorbis[11] = 2; // channels
  vorbis.writeUInt32LE(48000, 12);
  const p1 = page(0, [vorbis]);
  // Page 2: last page, granule = 48000 * 5.
  const p2 = page(48000 * 5, [Buffer.alloc(255, 0)]);
  assert.equal(audioDuration(write('a.ogg', Buffer.concat([p1, p2]))), 5);
});

test('FLAC duration comes from STREAMINFO total samples', () => {
  const si = Buffer.alloc(34);
  si.writeUInt16BE(4096, 0); // min block
  si.writeUInt16BE(4096, 2); // max block
  // sample rate 44100 (20 bits, big-endian at SI[10..12])
  const rate = 44100; // 0xAC44
  si[10] = (rate >> 12) & 0xff;
  si[11] = (rate >> 4) & 0xff;
  si[12] = (rate & 0x0f) << 4 | (15 & 1); // sample rate nibble + bps-1 bit 0
  // channels-1 = 0, bps-1 = 15 → SI[13] low nibble = (15 >> 1) & 0xf = 7;
  // total samples 36 bits start at SI[13] high nibble.
  const total = 44100 * 3; // 132300 = 0x204CC
  si[13] = ((Math.floor(total / 2 ** 32) & 0x0f) << 4) | ((15 >> 1) & 0x0f);
  si[14] = (total >> 24) & 0xff;
  si[15] = (total >> 16) & 0xff;
  si[16] = (total >> 8) & 0xff;
  si[17] = total & 0xff;
  const header = Buffer.alloc(4);
  header[0] = 0x01; // metadata block: type 0 (STREAMINFO), last-block flag
  header.writeUIntBE(34, 1, 3); // block length
  const flac = Buffer.concat([Buffer.from('fLaC'), header, si]);
  assert.equal(audioDuration(write('a.flac', flac)), 3);
});

test('ADTS AAC duration is frame count * 1024 / sample rate', () => {
  const rate = 48000; // sample-rate index 3
  const frameLen = 100; // 7-byte header + 93-byte payload
  const frames = 10;
  const buf = Buffer.alloc(frameLen * frames);
  for (let i = 0; i < frames; i += 1) {
    const off = i * frameLen;
    buf[off] = 0xff; buf[off + 1] = 0xf9; // ADTS sync, MPEG-4 AAC
    buf[off + 2] = 3 << 2; // sample rate index 3 → 48000
    buf[off + 3] = (frameLen >> 11) & 0x03;
    buf[off + 4] = (frameLen >> 3) & 0xff;
    buf[off + 5] = (frameLen & 0x07) << 5;
  }
  const expected = Math.round((frames * 1024 / rate) * 100) / 100;
  assert.equal(audioDuration(write('a.aac', buf)), expected);
});

test('unknown formats return null without crashing', () => {
  assert.equal(audioDuration(write('a.txt', Buffer.from('not audio'))), null);
  assert.equal(audioDuration(''), null);
  assert.equal(audioDuration(null), null);
});

test('uploads store the real duration for non-WAV files', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pulse-audio-api-'));
  const server = await startServer(dir);
  const api = call(server);
  try {
    const reg = await api('POST', '/api/auth/register', {
      json: { name: 'Dur Artist', username: 'dur_artist', email: 'dur_artist@example.test', password: 'secret123', artistName: 'Dur Artist', favoriteGenres: ['Pop'] }
    });
    assert.equal(reg.status, 201, JSON.stringify(reg.body));

    // A synthetic MP3 (~10 s) uploaded through the real route.
    const frameLen = Math.floor((144 * 128000) / 44100);
    const frames = Math.round((44100 * 10) / 1152);
    const mp3 = Buffer.alloc(frameLen * frames);
    for (let i = 0; i < frames; i += 1) {
      const off = i * frameLen;
      mp3[off] = 0xff; mp3[off + 1] = 0xfb; mp3[off + 2] = (9 << 4); mp3[off + 3] = 0;
    }
    const form = new FormData();
    form.append('title', 'Ten Seconds');
    form.append('artist_name', 'Dur Artist');
    form.append('audio', new Blob([mp3], { type: 'audio/mpeg' }), 'track.mp3');
    const res = await api('POST', '/api/songs', { token: reg.body.token, form });
    assert.equal(res.status, 201, JSON.stringify(res.body));
    assert.ok(res.body.duration_seconds > 9 && res.body.duration_seconds < 11,
      `expected a real duration, got ${res.body.duration_seconds}`);
  } finally {
    server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
