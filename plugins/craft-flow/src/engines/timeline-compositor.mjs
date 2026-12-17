// Pure Node 22 + local FFmpeg Scene Builder timeline compositor.
// Adapted from ZSeven-W/craft-flow (MIT License) with zero external npm or Pillow dependencies.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { bgmFilters, resolveBgmTiming } from './bgm-timing.mjs'

const execFileAsync = promisify(execFile)

const IMAGE_EXTS = new Set(['.png', '.jpg', '.jpeg', '.webp'])
const AUDIO_EXTS = new Set(['.mp3', '.wav', '.m4a', '.aac', '.flac'])
const VIDEO_EXTS = new Set(['.mp4', '.mov', '.webm', '.mkv'])

export const RESOLUTION_PRESETS = Object.freeze({
  '720p': { width: 1280, height: 720 },
  '1080p': { width: 1920, height: 1080 },
})

export function findFfmpegBin({ fileExists = fs.existsSync, env = process.env } = {}) {
  const candidates = [
    env.CRAFT_FLOW_FFMPEG,
    '/opt/homebrew/bin/ffmpeg',
    '/usr/local/bin/ffmpeg',
    '/usr/bin/ffmpeg',
    ...String(env.PATH || '')
      .split(path.delimiter)
      .filter(Boolean)
      .map((d) => path.join(d, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg')),
  ].filter(Boolean)

  for (const c of candidates) {
    try {
      if (fileExists(c)) return c
    } catch {}
  }
  return null
}

export function findFfprobeBin({ fileExists = fs.existsSync, env = process.env } = {}) {
  const candidates = [
    env.CRAFT_FLOW_FFPROBE,
    '/opt/homebrew/bin/ffprobe',
    '/usr/local/bin/ffprobe',
    '/usr/bin/ffprobe',
    ...String(env.PATH || '')
      .split(path.delimiter)
      .filter(Boolean)
      .map((d) => path.join(d, process.platform === 'win32' ? 'ffprobe.exe' : 'ffprobe')),
  ].filter(Boolean)

  for (const c of candidates) {
    try {
      if (fileExists(c)) return c
    } catch {}
  }
  return null
}

export function getFfmpegStatus(opts = {}) {
  const ffmpeg = findFfmpegBin(opts)
  const ffprobe = findFfprobeBin(opts)
  return {
    available: Boolean(ffmpeg),
    ffmpegPath: ffmpeg || '',
    ffprobePath: ffprobe || '',
    installHint:
      process.platform === 'darwin'
        ? '未检测到本机 ffmpeg。请在终端执行：brew install ffmpeg，安装后无需重启插件即可直接导出 MP4。'
        : '未检测到本机 ffmpeg，请先安装 ffmpeg 并加入 PATH 后再导出 MP4。',
  }
}

export async function probeMediaInfo(filePath, { execFileFn = execFileAsync, fileExists = fs.existsSync, env = process.env } = {}) {
  const ffprobe = findFfprobeBin({ fileExists, env })
  if (!ffprobe || !filePath || !fileExists(filePath)) {
    return { durationSec: null, hasAudio: false, width: null, height: null }
  }
  try {
    const { stdout } = await execFileFn(
      ffprobe,
      ['-v', 'error', '-show_entries', 'format=duration:stream=codec_type,width,height', '-of', 'json', filePath],
      { timeout: 15_000 },
    )
    const parsed = JSON.parse(String(stdout || '{}'))
    const rawDur = Number(parsed?.format?.duration)
    const durationSec = Number.isFinite(rawDur) && rawDur > 0 ? rawDur : null
    const streams = Array.isArray(parsed?.streams) ? parsed.streams : []
    const hasAudio = streams.some((s) => s?.codec_type === 'audio')
    const vStream = streams.find((s) => s?.codec_type === 'video')
    return {
      durationSec,
      hasAudio,
      width: Number.isFinite(Number(vStream?.width)) ? Number(vStream.width) : null,
      height: Number.isFinite(Number(vStream?.height)) ? Number(vStream.height) : null,
    }
  } catch {
    return { durationSec: null, hasAudio: false, width: null, height: null }
  }
}

export function resolveDimensions({ resolution = '720p', width, height } = {}) {
  if (Number.isFinite(Number(width)) && Number.isFinite(Number(height)) && Number(width) >= 320 && Number(height) >= 240) {
    const w = Math.floor(Number(width))
    const h = Math.floor(Number(height))
    return { width: w - (w % 2), height: h - (h % 2) }
  }
  const preset = RESOLUTION_PRESETS[resolution] || RESOLUTION_PRESETS['720p']
  return { width: preset.width, height: preset.height }
}

/**
 * Pure planner that builds normalized segment specs, effective durations, crossfade timing,
 * and exact ffmpeg filter arguments — easy to unit-test without invoking ffmpeg.
 */
export function buildTimelineRenderPlan(timeline = {}, opts = {}) {
  const clips = Array.isArray(timeline.clips) ? timeline.clips : []
  if (clips.length === 0) {
    throw new Error('时间轴至少需要 1 个图片或视频片段。')
  }
  const { width, height } = resolveDimensions({
    resolution: opts.resolution || timeline.resolution || '720p',
    width: opts.width,
    height: opts.height,
  })
  const fps = Math.max(15, Math.min(60, Math.round(Number(opts.fps || timeline.fps || 30))))
  const preserveClipAudio = (opts.preserveClipAudio ?? timeline.preserveClipAudio) !== false
  const rawCrossfade = Number(opts.crossfadeSec ?? timeline.crossfadeSec ?? 0.4)
  const requestedCrossfade = Number.isFinite(rawCrossfade) ? Math.max(0, Math.min(2, rawCrossfade)) : 0.4

  const segments = clips.map((clip, idx) => {
    const clipPath = String(clip?.path || '')
    const ext = path.extname(clipPath).toLowerCase()
    const isImage = clip?.kind === 'image' || IMAGE_EXTS.has(ext)
    const isVideo = !isImage && (clip?.kind === 'video' || VIDEO_EXTS.has(ext))
    if (!clipPath || (!isImage && !isVideo)) {
      throw new Error(`第 ${idx + 1} 个片段格式不支持（仅支持 PNG/JPG/WebP/MP4/MOV/WebM）：${clipPath || '空路径'}`)
    }
    const trimStart = isImage ? 0 : Math.max(0, Number(clip.trimStart) || 0)
    const rawTrimEnd = clip.trimEnd === null || clip.trimEnd === undefined || clip.trimEnd === '' ? null : Number(clip.trimEnd)
    const hasTrimEnd = !isImage && Number.isFinite(rawTrimEnd) && rawTrimEnd > trimStart
    const durationSec = hasTrimEnd
      ? Math.max(0.5, rawTrimEnd - trimStart)
      : Math.max(0.5, Number(clip.durationSec) || (isImage ? 3.5 : 5))
    const volume = Math.max(0, Math.min(2, Number.isFinite(Number(clip.volume)) ? Number(clip.volume) : 1))
    const muteAudio = clip.muteAudio === true || volume === 0 || !preserveClipAudio || isImage
    return {
      index: idx,
      id: clip.id || `clip_${idx}`,
      label: clip.label || path.basename(clipPath),
      path: clipPath,
      kind: isImage ? 'image' : 'video',
      trimStart,
      trimEnd: hasTrimEnd ? rawTrimEnd : null,
      durationSec: Number(durationSec.toFixed(3)),
      volume,
      muteAudio,
      motion: ['none', 'zoom-in', 'zoom-out', 'pan-horizontal'].includes(clip.motion) ? clip.motion : 'zoom-in',
    }
  })

  const minClipDur = Math.min(...segments.map((s) => s.durationSec))
  const effectiveCrossfade =
    segments.length > 1
      ? Number(Math.min(requestedCrossfade, 0.8, Math.max(0, minClipDur - 0.3)).toFixed(3))
      : 0

  const totalRawDur = segments.reduce((sum, s) => sum + s.durationSec, 0)
  const estimatedDurationSec = Number(
    Math.max(0.5, totalRawDur - Math.max(0, segments.length - 1) * effectiveCrossfade).toFixed(2),
  )

  const bgmPath = String(opts.bgmPath ?? timeline.bgmPath ?? '').trim()
  if (bgmPath && !AUDIO_EXTS.has(path.extname(bgmPath).toLowerCase())) {
    throw new Error(`不支持的 BGM 音频格式：${path.basename(bgmPath)}`)
  }
  const bgmVolume = Math.max(0, Math.min(2, Number(opts.bgmVolume ?? timeline.bgmVolume ?? 0.28)))
  const bgmTiming = bgmPath
    ? resolveBgmTiming(
        timeline,
        bgmPath,
        {
          bgmStartSec: opts.bgmStartSec ?? timeline.bgmStartSec ?? 0,
          bgmFadeSec: opts.bgmFadeSec ?? timeline.bgmFadeSec ?? 0,
        },
        opts.bgmSourceSec ?? null,
      )
    : { bgmStartSec: 0, bgmFadeSec: 0 }

  const bgmFilterStr = bgmPath ? bgmFilters(bgmVolume, bgmTiming, estimatedDurationSec) : ''

  return {
    width,
    height,
    fps,
    preserveClipAudio,
    crossfadeSec: effectiveCrossfade,
    estimatedDurationSec,
    segments,
    bgm: bgmPath
      ? {
          path: bgmPath,
          volume: bgmVolume,
          ...bgmTiming,
          filter: bgmFilterStr,
        }
      : null,
  }
}

export function buildImageSegmentArgs(seg, { width, height, fps, outPath, withSilentAudio = false }) {
  const frames = Math.max(15, Math.round(seg.durationSec * fps))
  let vf = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=#0b0c10,setsar=1,fps=${fps},format=yuv420p`
  if (seg.motion === 'zoom-in') {
    vf = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=#0b0c10,scale=${width * 2}:${height * 2},zoompan=z='min(zoom+0.0008,1.12)':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${width}x${height}:fps=${fps},setsar=1,format=yuv420p`
  } else if (seg.motion === 'zoom-out') {
    vf = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=#0b0c10,scale=${width * 2}:${height * 2},zoompan=z='if(eq(on,1),1.12,max(1.0,zoom-0.0008))':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=${frames}:s=${width}x${height}:fps=${fps},setsar=1,format=yuv420p`
  } else if (seg.motion === 'pan-horizontal') {
    vf = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=#0b0c10,scale=${Math.round(width * 1.15)}:${Math.round(height * 1.15)},zoompan=z='1.0':x='(iw-ow)*on/${Math.max(1, frames)}':y='(ih-oh)/2':d=${frames}:s=${width}x${height}:fps=${fps},setsar=1,format=yuv420p`
  }

  const args = ['-hide_banner', '-loglevel', 'error', '-y', '-loop', '1', '-t', seg.durationSec.toFixed(3), '-i', seg.path]
  if (withSilentAudio) {
    args.push(
      '-f', 'lavfi', '-t', seg.durationSec.toFixed(3), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
      '-map', '0:v:0', '-map', '1:a:0',
      '-vf', vf,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '192k',
      '-shortest', outPath,
    )
  } else {
    args.push(
      '-vf', vf,
      '-an',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
      outPath,
    )
  }
  return args
}

export function buildVideoSegmentArgs(seg, { width, height, fps, outPath, hasAudioStream, useClipAudio }) {
  const args = ['-hide_banner', '-loglevel', 'error', '-y']
  if (seg.trimStart > 0.001) args.push('-ss', seg.trimStart.toFixed(3))
  args.push('-i', seg.path)
  const vf = `scale=${width}:${height}:force_original_aspect_ratio=decrease,pad=${width}:${height}:(ow-iw)/2:(oh-ih)/2:color=#0b0c10,setsar=1,fps=${fps},format=yuv420p`

  if (useClipAudio && hasAudioStream && !seg.muteAudio) {
    args.push(
      '-t', seg.durationSec.toFixed(3),
      '-vf', vf,
      '-af', `volume=${seg.volume.toFixed(3)},aresample=48000,aformat=channel_layouts=stereo`,
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '192k',
      outPath,
    )
  } else if (useClipAudio) {
    args.push(
      '-f', 'lavfi', '-t', seg.durationSec.toFixed(3), '-i', 'anullsrc=channel_layout=stereo:sample_rate=48000',
      '-t', seg.durationSec.toFixed(3),
      '-map', '0:v:0', '-map', '1:a:0',
      '-vf', vf,
      '-shortest',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
      '-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '192k',
      outPath,
    )
  } else {
    args.push(
      '-t', seg.durationSec.toFixed(3),
      '-vf', vf,
      '-an',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p',
      outPath,
    )
  }
  return args
}

/**
 * Renders the Scene Builder timeline into a local H.264 MP4 file using local `ffmpeg`.
 */
export async function renderTimelineVideo(
  timeline,
  {
    outMp4Path,
    resolution,
    fps,
    execFileFn = execFileAsync,
    fileExists = fs.existsSync,
    env = process.env,
    signal = null,
    onProgress = () => {},
  } = {},
) {
  if (!outMp4Path) throw new Error('缺少输出 MP4 路径。')
  const ffStatus = getFfmpegStatus({ fileExists, env })
  if (!ffStatus.available) {
    throw Object.assign(new Error(ffStatus.installHint), { code: 'FFMPEG_MISSING' })
  }
  const ffmpegBin = ffStatus.ffmpegPath

  // Validate clip files exist
  const rawClips = Array.isArray(timeline?.clips) ? timeline.clips : []
  if (!rawClips.length) throw new Error('时间轴中至少需要 1 个图片或视频片段。')
  const missing = rawClips
    .map((c, idx) => (!c?.path || !fileExists(c.path) ? `#${idx + 1} (${c?.label || c?.path || '空路径'})` : null))
    .filter(Boolean)
  if (missing.length) {
    throw new Error(`时间轴包含缺失的素材文件：${missing.join('、')}`)
  }

  const bgmPath = String(timeline?.bgmPath || '').trim()
  if (bgmPath && !fileExists(bgmPath)) {
    throw new Error(`找不到 BGM 配乐文件：${bgmPath}`)
  }
  let bgmSourceSec = null
  if (bgmPath && Number(timeline?.bgmStartSec) > 0) {
    const info = await probeMediaInfo(bgmPath, { execFileFn, fileExists, env })
    bgmSourceSec = info.durationSec
  }

  const plan = buildTimelineRenderPlan(timeline, { resolution, fps, bgmSourceSec })
  fs.mkdirSync(path.dirname(outMp4Path), { recursive: true })
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-timeline-'))

  try {
    // Check audio presence on non-muted video clips
    const clipHasAudio = []
    for (const seg of plan.segments) {
      if (seg.kind === 'video' && !seg.muteAudio) {
        const info = await probeMediaInfo(seg.path, { execFileFn, fileExists, env })
        clipHasAudio.push(info.hasAudio)
      } else {
        clipHasAudio.push(false)
      }
    }
    const useClipAudio = clipHasAudio.some(Boolean)

    // Normalize every clip segment
    const normalized = []
    for (let i = 0; i < plan.segments.length; i++) {
      if (signal?.aborted) throw new Error('合片导出已取消。')
      const seg = plan.segments[i]
      onProgress(i + 1, plan.segments.length + 2, `正在转码第 ${i + 1}/${plan.segments.length} 个片段：${seg.label}`)
      const segPath = path.join(tmpDir, `seg_${String(i).padStart(2, '0')}.mp4`)
      const args =
        seg.kind === 'image'
          ? buildImageSegmentArgs(seg, {
              width: plan.width,
              height: plan.height,
              fps: plan.fps,
              outPath: segPath,
              withSilentAudio: useClipAudio,
            })
          : buildVideoSegmentArgs(seg, {
              width: plan.width,
              height: plan.height,
              fps: plan.fps,
              outPath: segPath,
              hasAudioStream: clipHasAudio[i],
              useClipAudio,
            })
      await execFileFn(ffmpegBin, args, { timeout: 180_000, signal: signal || undefined })
      const probed = await probeMediaInfo(segPath, { execFileFn, fileExists, env })
      normalized.push({ path: segPath, durationSec: probed.durationSec || seg.durationSec })
    }

    // Stitch segments with crossfade or concat
    onProgress(plan.segments.length + 1, plan.segments.length + 2, '正在拼接片段与转场...')
    const stitchedPath = path.join(tmpDir, 'stitched.mp4')
    if (normalized.length === 1) {
      fs.copyFileSync(normalized[0].path, stitchedPath)
    } else {
      const minDur = Math.min(...normalized.map((s) => s.durationSec))
      const td = Math.min(plan.crossfadeSec, 0.8, Math.max(0, minDur - 0.3))
      const stitchArgs = ['-hide_banner', '-loglevel', 'error', '-y']
      if (td > 0.05) {
        for (const s of normalized) stitchArgs.push('-i', s.path)
        const filters = []
        let accDur = normalized[0].durationSec
        let prevV = '0:v'
        let prevA = '0:a'
        for (let i = 1; i < normalized.length; i++) {
          const offset = Math.max(0.1, accDur - td)
          const outV = i === normalized.length - 1 ? 'vout' : `v${i}`
          filters.push(`[${prevV}][${i}:v]xfade=transition=fade:duration=${td.toFixed(3)}:offset=${offset.toFixed(3)}[${outV}]`)
          if (useClipAudio) {
            const outA = i === normalized.length - 1 ? 'aout' : `a${i}`
            filters.push(`[${prevA}][${i}:a]acrossfade=d=${td.toFixed(3)}:c1=tri:c2=tri[${outA}]`)
            prevA = outA
          }
          accDur = offset + normalized[i].durationSec
          prevV = outV
        }
        stitchArgs.push('-filter_complex', filters.join(';'), '-map', '[vout]')
        if (useClipAudio) stitchArgs.push('-map', '[aout]')
        stitchArgs.push('-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-preset', 'veryfast', '-crf', '20')
        if (useClipAudio) stitchArgs.push('-c:a', 'aac', '-ar', '48000', '-ac', '2', '-b:a', '192k')
        stitchArgs.push('-movflags', '+faststart', stitchedPath)
      } else {
        const listFile = path.join(tmpDir, 'concat.txt')
        fs.writeFileSync(
          listFile,
          normalized.map((s) => `file '${s.path.replace(/'/g, "'\\''")}'`).join('\n') + '\n',
          'utf8',
        )
        stitchArgs.push('-f', 'concat', '-safe', '0', '-i', listFile, '-c', 'copy', '-movflags', '+faststart', stitchedPath)
      }
      await execFileFn(ffmpegBin, stitchArgs, { timeout: 180_000, signal: signal || undefined })
    }

    // Mix BGM if provided
    onProgress(plan.segments.length + 2, plan.segments.length + 2, plan.bgm ? '正在混音 BGM 并封包 MP4...' : '正在封包 MP4...')
    if (!plan.bgm) {
      fs.copyFileSync(stitchedPath, outMp4Path)
    } else {
      const stitchedInfo = await probeMediaInfo(stitchedPath, { execFileFn, fileExists, env })
      const sceneSec = stitchedInfo.durationSec || plan.estimatedDurationSec
      const bgmFilter = bgmFilters(plan.bgm.volume, { bgmStartSec: plan.bgm.bgmStartSec, bgmFadeSec: plan.bgm.bgmFadeSec }, sceneSec)
      const mixArgs = ['-hide_banner', '-loglevel', 'error', '-y', '-i', stitchedPath, '-stream_loop', '-1', '-i', plan.bgm.path]
      if (useClipAudio) {
        mixArgs.push(
          '-filter_complex',
          `[0:a]volume=1.0[clipa];[1:a]${bgmFilter}[bgm];[clipa][bgm]amix=inputs=2:duration=first:dropout_transition=2:normalize=0[aout]`,
          '-map', '0:v:0', '-map', '[aout]',
        )
      } else {
        mixArgs.push('-filter_complex', `[1:a]${bgmFilter}[bgm]`, '-map', '0:v:0', '-map', '[bgm]')
      }
      mixArgs.push('-shortest', '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', outMp4Path)
      await execFileFn(ffmpegBin, mixArgs, { timeout: 180_000, signal: signal || undefined })
    }

    const finalInfo = await probeMediaInfo(outMp4Path, { execFileFn, fileExists, env })
    return {
      ok: true,
      outPath: outMp4Path,
      width: plan.width,
      height: plan.height,
      fps: plan.fps,
      clipCount: normalized.length,
      crossfadeSec: plan.crossfadeSec,
      hasBgm: Boolean(plan.bgm),
      preservedClipAudio: useClipAudio,
      durationSec: Number((finalInfo.durationSec || plan.estimatedDurationSec).toFixed(2)),
    }
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  }
}
