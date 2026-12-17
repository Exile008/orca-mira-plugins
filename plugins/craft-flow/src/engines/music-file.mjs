// Adapted from ZSeven-W/craft-flow (MIT License, Copyright (c) 2026 Fini Yang)
import { openBrowser } from './system-browser.mjs'

export const MAX_MUSIC_BYTES = 64 * 1024 * 1024
const FLOW_MUSIC_URL = 'https://www.flowmusic.app/'

export async function openFlowMusic(open = (url) => openBrowser(url, { macChrome: true })) {
  try {
    await open(FLOW_MUSIC_URL)
    return { opened: true }
  } catch {
    throw new Error((process.platform === 'darwin' ? '请在常用 Chrome 打开 ' : '请在浏览器打开 ') + FLOW_MUSIC_URL)
  }
}

function wavSeconds(b) {
  if (b.toString('latin1', 0, 4) !== 'RIFF' || b.toString('latin1', 8, 12) !== 'WAVE') return 0
  const end = b.readUInt32LE(4) + 8
  if (end > b.length) return 0
  let rate = 0
  for (let pos = 12; pos + 8 <= end; ) {
    const kind = b.toString('latin1', pos, pos + 4)
    const size = b.readUInt32LE(pos + 4)
    pos += 8
    if (size > end - pos) return 0
    if (kind === 'fmt ' && size >= 16) {
      const format = b.readUInt16LE(pos)
      const channels = b.readUInt16LE(pos + 2)
      const sampleRate = b.readUInt32LE(pos + 4)
      const block = b.readUInt16LE(pos + 12)
      const bits = b.readUInt16LE(pos + 14)
      if (
        ![1, 3, 65534].includes(format) ||
        !channels ||
        channels > 8 ||
        !bits ||
        sampleRate < 8000 ||
        sampleRate > 384000 ||
        block !== channels * Math.ceil(bits / 8)
      ) {
        return 0
      }
      rate = sampleRate * block
    }
    if (kind === 'data' && rate) return size / rate
    pos += size + (size & 1)
  }
  return 0
}

const MPEG1_KBPS = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320]
const MPEG2_KBPS = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]

function mp3Seconds(b) {
  let pos = 0
  let frames = 0
  let seconds = 0
  if (b.toString('latin1', 0, 3) === 'ID3' && b.length >= 10) {
    const size = b.subarray(6, 10)
    if (size.some((v) => v > 127)) return 0
    pos = 10 + size.reduce((n, v) => n * 128 + v, 0)
    if (b[3] === 4 && (b[5] & 16)) pos += 10
  }
  while (pos + 4 <= b.length) {
    if (b[pos] !== 255 || (b[pos + 1] & 0xe6) !== 0xe2) break
    const version = (b[pos + 1] >>> 3) & 3
    const kbps = (version === 3 ? MPEG1_KBPS : MPEG2_KBPS)[b[pos + 2] >>> 4]
    const hz = [44100, 48000, 32000][(b[pos + 2] >>> 2) & 3] / (version === 3 ? 1 : version === 2 ? 2 : 4)
    if (version === 1 || !kbps || !hz) return 0
    const samples = version === 3 ? 1152 : 576
    const frameLength = Math.floor((samples * 125 * kbps) / hz) + ((b[pos + 2] >>> 1) & 1)
    pos += frameLength
    if (pos > b.length) return 0
    seconds += samples / hz
    frames++
  }
  return frames >= 2 ? Math.round(seconds * 1e6) / 1e6 : 0
}

export function inspectMusic(buffer) {
  if (Buffer.isBuffer(buffer) && buffer.length > 0 && buffer.length <= MAX_MUSIC_BYTES) {
    const wav = wavSeconds(buffer)
    if (wav > 0) return { mimeType: 'audio/wav', ext: '.wav', durationSec: wav }
    const mp3 = mp3Seconds(buffer)
    if (mp3 > 0) return { mimeType: 'audio/mpeg', ext: '.mp3', durationSec: mp3 }
  }
  throw new Error('未识别到完整的 MP3 或 WAV 配乐。请检查下载是否完成，文件上限为 64 MiB。')
}
