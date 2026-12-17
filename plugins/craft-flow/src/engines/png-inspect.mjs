// Pure-Node PNG alpha & tight content bounding-box inspector (zero external deps).
// Ported from ZSeven-W/craft-flow (MIT License).
import fs from 'node:fs'
import path from 'node:path'
import zlib from 'node:zlib'

export const IMAGE_MIME_BY_EXT = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.svg': 'image/svg+xml',
  '.avif': 'image/avif',
}

export function isSupportedImage(filePath) {
  return Object.prototype.hasOwnProperty.call(
    IMAGE_MIME_BY_EXT,
    path.extname(String(filePath || '')).toLowerCase(),
  )
}

export function getMimeByPath(filePath) {
  return IMAGE_MIME_BY_EXT[path.extname(String(filePath || '')).toLowerCase()] || 'application/octet-stream'
}

function paethPredictor(a, b, c) {
  const p = a + b - c
  const pa = Math.abs(p - a)
  const pb = Math.abs(p - b)
  const pc = Math.abs(p - c)
  if (pa <= pb && pa <= pc) return a
  if (pb <= pc) return b
  return c
}

export function inspectPngBuffer(buf, alphaThreshold = 14) {
  if (!Buffer.isBuffer(buf) || buf.length < 33) {
    return null
  }
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a
  ) {
    return null
  }

  let width = 0
  let height = 0
  let bitDepth = 8
  let colorType = 6
  let interlace = 0
  const idatChunks = []

  let offset = 8
  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset)
    const type = buf.toString('ascii', offset + 4, offset + 8)
    const dataStart = offset + 8
    const dataEnd = dataStart + length
    if (dataEnd > buf.length) break

    if (type === 'IHDR' && length >= 13) {
      width = buf.readUInt32BE(dataStart)
      height = buf.readUInt32BE(dataStart + 4)
      bitDepth = buf[dataStart + 8]
      colorType = buf[dataStart + 9]
      interlace = buf[dataStart + 12]
    } else if (type === 'IDAT') {
      idatChunks.push(buf.subarray(dataStart, dataEnd))
    } else if (type === 'IEND') {
      break
    }
    offset = dataEnd + 4
  }

  if (!width || !height) return null

  const hasAlphaChannel = colorType === 6 || colorType === 4
  const fallbackBox = { x: 0, y: 0, w: width, h: height }

  if (!hasAlphaChannel || bitDepth !== 8 || interlace !== 0 || idatChunks.length === 0) {
    return {
      width,
      height,
      colorType,
      bitDepth,
      hasAlpha: hasAlphaChannel,
      transparentRatio: 0,
      contentBox: fallbackBox,
      isMostlyOpaque: true,
    }
  }

  if (width * height > 24_000_000) {
    return {
      width,
      height,
      colorType,
      bitDepth,
      hasAlpha: true,
      transparentRatio: 0,
      contentBox: fallbackBox,
      isMostlyOpaque: false,
    }
  }

  try {
    const inflated = zlib.inflateSync(Buffer.concat(idatChunks))
    const bpp = colorType === 6 ? 4 : 2
    const stride = width * bpp
    const expectedLen = height * (stride + 1)
    if (inflated.length < expectedLen) {
      return {
        width,
        height,
        colorType,
        bitDepth,
        hasAlpha: true,
        transparentRatio: 0,
        contentBox: fallbackBox,
        isMostlyOpaque: false,
      }
    }

    let prev = new Uint8Array(stride)
    let cur = new Uint8Array(stride)

    let minX = width
    let minY = height
    let maxX = -1
    let maxY = -1
    let transparentCount = 0

    let pos = 0
    for (let y = 0; y < height; y++) {
      const filter = inflated[pos++]
      for (let i = 0; i < stride; i++) {
        const raw = inflated[pos++]
        const left = i >= bpp ? cur[i - bpp] : 0
        const up = prev[i]
        const upLeft = i >= bpp ? prev[i - bpp] : 0
        let val = raw
        if (filter === 1) {
          val = (raw + left) & 0xff
        } else if (filter === 2) {
          val = (raw + up) & 0xff
        } else if (filter === 3) {
          val = (raw + ((left + up) >> 1)) & 0xff
        } else if (filter === 4) {
          val = (raw + paethPredictor(left, up, upLeft)) & 0xff
        }
        cur[i] = val
      }

      for (let x = 0; x < width; x++) {
        const alpha = cur[x * bpp + (bpp - 1)]
        if (alpha > alphaThreshold) {
          if (x < minX) minX = x
          if (x > maxX) maxX = x
          if (y < minY) minY = y
          if (y > maxY) maxY = y
        } else {
          transparentCount++
        }
      }

      const tmp = prev
      prev = cur
      cur = tmp
    }

    const total = width * height
    const transparentRatio = total > 0 ? Number((transparentCount / total).toFixed(4)) : 0
    const contentBox =
      maxX >= minX && maxY >= minY
        ? { x: minX, y: minY, w: maxX - minX + 1, h: maxY - minY + 1 }
        : fallbackBox

    return {
      width,
      height,
      colorType,
      bitDepth,
      hasAlpha: true,
      transparentRatio,
      contentBox,
      isMostlyOpaque: transparentRatio < 0.04,
    }
  } catch {
    return {
      width,
      height,
      colorType,
      bitDepth,
      hasAlpha: true,
      transparentRatio: 0,
      contentBox: fallbackBox,
      isMostlyOpaque: false,
    }
  }
}

export function inspectImageFile(filePath) {
  const ext = path.extname(String(filePath || '')).toLowerCase()
  const dims = readImageDimensions(filePath)
  if (ext === '.png') {
    try {
      const buf = fs.readFileSync(filePath)
      const info = inspectPngBuffer(buf)
      if (info) return { format: 'png', ...info }
    } catch {}
  }
  return {
    format: ext.replace(/^\./, '') || 'unknown',
    width: dims.width,
    height: dims.height,
    hasAlpha: ext === '.webp' || ext === '.gif',
    transparentRatio: 0,
    contentBox: dims.width && dims.height ? { x: 0, y: 0, w: dims.width, h: dims.height } : null,
    isMostlyOpaque: true,
  }
}

export function hasValidPngChunks(buf, strict = false) {
  if (!Buffer.isBuffer(buf) || buf.length < 33) return false
  if (
    buf[0] !== 0x89 ||
    buf[1] !== 0x50 ||
    buf[2] !== 0x4e ||
    buf[3] !== 0x47 ||
    buf[4] !== 0x0d ||
    buf[5] !== 0x0a ||
    buf[6] !== 0x1a ||
    buf[7] !== 0x0a
  ) {
    return false
  }
  let pos = 8
  let seenIhdr = false
  let seenIdat = false
  let seenIend = false
  while (pos + 12 <= buf.length) {
    const chunkLen = buf.readUInt32BE(pos)
    const chunkType = buf.toString('ascii', pos + 4, pos + 8)
    const chunkEnd = pos + 12 + chunkLen
    if (chunkEnd > buf.length) return false
    if (strict) {
      if (pos === 8 && chunkType !== 'IHDR') return false
      if (zlib.crc32 && zlib.crc32(buf.subarray(pos + 4, chunkEnd - 4)) !== buf.readUInt32BE(chunkEnd - 4)) {
        return false
      }
    }
    if (chunkType === 'IHDR') {
      if (seenIhdr || chunkLen !== 13) return false
      seenIhdr = true
    } else if (chunkType === 'IDAT') {
      if (!strict || chunkLen > 0) seenIdat = true
    } else if (chunkType === 'IEND') {
      if (chunkLen !== 0 || (strict && chunkEnd !== buf.length)) return false
      seenIend = true
      break
    }
    pos = chunkEnd
  }
  return seenIhdr && seenIdat && seenIend
}

export function readImageDimensions(filePath) {
  try {
    const ext = path.extname(String(filePath || '')).toLowerCase()
    const buf = fs.readFileSync(filePath)
    if (ext === '.png') {
      if (!hasValidPngChunks(buf)) return { width: null, height: null }
      const w = buf.readUInt32BE(16)
      const h = buf.readUInt32BE(20)
      return w > 0 && h > 0 ? { width: w, height: h } : { width: null, height: null }
    }
    if (ext === '.gif' && buf.length >= 10) {
      const hdr6 = buf.toString('ascii', 0, 6)
      if (hdr6 === 'GIF87a' || hdr6 === 'GIF89a') {
        const w = buf.readUInt16LE(6)
        const h = buf.readUInt16LE(8)
        return w > 0 && h > 0 ? { width: w, height: h } : { width: null, height: null }
      }
    }
    if (ext === '.svg') {
      const txt = buf.toString('utf8', 0, Math.min(buf.length, 4096))
      const vb = txt.match(/viewBox=["'][\d.\-]+\s+[\d.\-]+\s+([\d.]+)\s+([\d.]+)["']/i)
      if (vb) return { width: Math.round(Number(vb[1])), height: Math.round(Number(vb[2])) }
      const w = txt.match(/\bwidth=["']([\d.]+)/i)
      const h = txt.match(/\bheight=["']([\d.]+)/i)
      if (w && h) return { width: Math.round(Number(w[1])), height: Math.round(Number(h[1])) }
    }
    if (ext === '.jpg' || ext === '.jpeg') {
      let i = 2
      while (i + 9 < buf.length) {
        if (buf[i] !== 0xff) break
        const marker = buf[i + 1]
        const size = buf.readUInt16BE(i + 2)
        if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3) {
          return { width: buf.readUInt16BE(i + 7), height: buf.readUInt16BE(i + 5) }
        }
        if (size < 2) break
        i += 2 + size
      }
    }
    if (ext === '.webp' && buf.length >= 30 && buf.toString('ascii', 0, 4) === 'RIFF') {
      const chunk = buf.toString('ascii', 12, 16)
      if (chunk === 'VP8X') {
        return { width: 1 + buf.readUIntLE(24, 3), height: 1 + buf.readUIntLE(27, 3) }
      }
      if (chunk === 'VP8 ') {
        return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff }
      }
      if (chunk === 'VP8L' && buf.length >= 25) {
        const b = buf.readUInt32LE(21)
        return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 }
      }
    }
  } catch {}
  return { width: null, height: null }
}
