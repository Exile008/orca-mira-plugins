import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { bgmFilters, resolveBgmTiming } from '../src/engines/bgm-timing.mjs'
import { createStudioProjectStore } from '../src/engines/studio-project.mjs'
import {
  buildImageSegmentArgs,
  buildTimelineRenderPlan,
  buildVideoSegmentArgs,
  getFfmpegStatus,
  renderTimelineVideo,
} from '../src/engines/timeline-compositor.mjs'
import { registerWorkerHandlers } from '../src/worker.mjs'

function makeSolidPng(width, height, rgba = [37, 99, 235, 255]) {
  function chunk(type, data) {
    const len = Buffer.alloc(4)
    len.writeUInt32BE(data.length, 0)
    const typeBuf = Buffer.from(type, 'ascii')
    const crc = Buffer.alloc(4)
    crc.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0, 0)
    return Buffer.concat([len, typeBuf, data, crc])
  }
  const ihdr = Buffer.alloc(13)
  ihdr.writeUInt32BE(width, 0)
  ihdr.writeUInt32BE(height, 4)
  ihdr[8] = 8
  ihdr[9] = 6 // RGBA
  const row = Buffer.alloc(1 + width * 4)
  row[0] = 0
  for (let x = 0; x < width; x++) {
    row[1 + x * 4] = rgba[0]
    row[1 + x * 4 + 1] = rgba[1]
    row[1 + x * 4 + 2] = rgba[2]
    row[1 + x * 4 + 3] = rgba[3]
  }
  const raw = Buffer.concat(Array.from({ length: height }, () => row))
  const idat = zlib.deflateSync(raw)
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function makeSilentWav(durationSec = 2, sampleRate = 8000) {
  const numSamples = Math.floor(durationSec * sampleRate)
  const dataSize = numSamples * 2
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0)
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8)
  buf.write('fmt ', 12)
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(1, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * 2, 28)
  buf.writeUInt16LE(2, 32)
  buf.writeUInt16LE(16, 34)
  buf.write('data', 36)
  buf.writeUInt32LE(dataSize, 40)
  return buf
}

function createMockOrca() {
  const storage = new Map()
  const panelHandlers = new Map()
  const events = []
  return {
    storage: {
      async get(k) { return storage.get(k) },
      async set(k, v) { storage.set(k, v) },
    },
    host: { async call() { return {} } },
    commands: { register() {} },
    panels: {
      handle(name, fn) { panelHandlers.set(name, fn) },
      post(name, data) { events.push({ name, data }) },
    },
    log() {},
    _panelHandlers: panelHandlers,
    _events: events,
  }
}

test('studioProjectStore persists multiple projects under projects/<id>/project.json with CRUD', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-studio-proj-'))
  try {
    const store = createStudioProjectStore({ configDir: dir })
    const def = store.getProject()
    assert.equal(def.id, 'default')
    assert.ok(fs.existsSync(path.join(dir, 'projects', 'default', 'project.json')))

    const p2 = store.createProject({ name: '春季短片工程' })
    assert.equal(p2.name, '春季短片工程')
    assert.ok(fs.existsSync(path.join(dir, 'projects', p2.id, 'project.json')))

    const renamed = store.renameProject(p2.id, '春季短片 v2')
    assert.equal(renamed.name, '春季短片 v2')

    const listed = store.listProjects()
    assert.equal(listed.activeProjectId, p2.id)
    assert.equal(listed.projects.length, 2)

    store.selectProject('default')
    assert.equal(store.listProjects().activeProjectId, 'default')

    const delRes = store.deleteProject(p2.id)
    assert.equal(delRes.deleted, p2.id)
    assert.equal(store.listProjects().projects.length, 1)
    assert.throws(() => store.deleteProject('default'), /至少需要保留/)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('resolveBgmTiming and bgmFilters validate offsets, fades, and build exact ffmpeg filter chains', () => {
  assert.throws(() => resolveBgmTiming(null, '', { bgmStartSec: 2 }), /请先挂入配乐/)
  assert.throws(() => resolveBgmTiming(null, '/a.mp3', { bgmStartSec: -1 }), /大于或等于 0/)
  assert.throws(() => resolveBgmTiming(null, '/a.mp3', { bgmStartSec: 12 }, 10), /必须早于音轨结尾/)

  const timing = resolveBgmTiming(null, '/a.mp3', { bgmStartSec: 3.5, bgmFadeSec: 1.5 }, 30)
  assert.deepEqual(timing, { bgmStartSec: 3.5, bgmFadeSec: 1.5 })

  const filter = bgmFilters(0.35, timing, 10)
  assert.match(filter, /atrim=start=3\.500000,asetpts=N\/SR\/TB/)
  assert.match(filter, /volume=0\.350/)
  assert.match(filter, /afade=t=in:st=0:d=1\.500000/)
  assert.match(filter, /afade=t=out:st=8\.500000:d=1\.500000/)
})

test('buildTimelineRenderPlan computes trim durations, crossfade clamping, and ffmpeg args cleanly', () => {
  const plan = buildTimelineRenderPlan(
    {
      resolution: '1080p',
      crossfadeSec: 0.5,
      preserveClipAudio: true,
      bgmPath: '/tmp/bgm.mp3',
      bgmVolume: 0.3,
      bgmStartSec: 1,
      bgmFadeSec: 0.5,
      clips: [
        { id: 'c1', path: '/tmp/a.png', durationSec: 3, motion: 'zoom-in' },
        { id: 'c2', path: '/tmp/b.mp4', trimStart: 1.5, trimEnd: 5.5, volume: 0.8 },
      ],
    },
    { bgmSourceSec: 30 },
  )

  assert.equal(plan.width, 1920)
  assert.equal(plan.height, 1080)
  assert.equal(plan.segments.length, 2)
  assert.equal(plan.segments[0].durationSec, 3)
  assert.equal(plan.segments[1].durationSec, 4)
  assert.equal(plan.crossfadeSec, 0.5)
  assert.equal(plan.estimatedDurationSec, 6.5)
  assert.ok(plan.bgm.filter.includes('atrim=start=1.000000'))

  const imgArgs = buildImageSegmentArgs(plan.segments[0], { width: 1280, height: 720, fps: 30, outPath: '/tmp/s0.mp4', withSilentAudio: true })
  assert.ok(imgArgs.includes('-loop'))
  assert.ok(imgArgs.includes('anullsrc=channel_layout=stereo:sample_rate=48000'))

  const vidArgs = buildVideoSegmentArgs(plan.segments[1], { width: 1280, height: 720, fps: 30, outPath: '/tmp/s1.mp4', hasAudioStream: true, useClipAudio: true })
  assert.ok(vidArgs.includes('-ss'))
  assert.ok(vidArgs.includes('1.500'))
  assert.ok(vidArgs.some((a) => a.includes('volume=0.800')))
})

test('renderTimelineVideo reports friendly install hint when ffmpeg is missing', async () => {
  await assert.rejects(
    () =>
      renderTimelineVideo(
        { clips: [{ path: '/tmp/a.png', durationSec: 2 }] },
        {
          outMp4Path: '/tmp/out.mp4',
          fileExists: () => false,
          env: { PATH: '' },
        },
      ),
    (err) => err?.code === 'FFMPEG_MISSING' && /ffmpeg/i.test(err.message),
  )
})

test('real local ffmpeg renders a lightweight multi-clip + BGM timeline MP4 through worker end-to-end', async (t) => {
  const ff = getFfmpegStatus()
  if (!ff.available) {
    t.skip('ffmpeg not installed on this host')
    return
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-tl-e2e-'))
  const outDir = path.join(dir, 'outputs', 'Default')
  fs.mkdirSync(outDir, { recursive: true })
  const img1 = path.join(outDir, 'shot1.png')
  const img2 = path.join(outDir, 'shot2.png')
  const bgm = path.join(outDir, 'score.wav')
  fs.writeFileSync(img1, makeSolidPng(64, 64, [220, 74, 53, 255]))
  fs.writeFileSync(img2, makeSolidPng(64, 64, [37, 99, 235, 255]))
  fs.writeFileSync(bgm, makeSilentWav(3))

  const orca = createMockOrca()
  const worker = registerWorkerHandlers(orca, {
    configDir: dir,
    outputBaseDir: path.join(dir, 'outputs'),
    enableBridge: false,
    writeMcpPointer: false,
  })
  try {
    const edit = orca._panelHandlers.get('studio.timelineEdit')
    const exp = orca._panelHandlers.get('studio.timelineExport')

    await edit({ action: 'add_clip', path: img1, durationSec: 1, motion: 'none' })
    const p2 = await edit({ action: 'add_clip', path: img2, durationSec: 1, motion: 'none' })
    assert.equal(p2.timeline.clips.length, 2)

    // Reorder clips
    const secondId = p2.timeline.clips[1].id
    const pReordered = await edit({ action: 'reorder_clip', clipId: secondId, toIndex: 0 })
    assert.equal(pReordered.timeline.clips[0].id, secondId)

    await edit({ action: 'set_settings', resolution: '720p', crossfadeSec: 0.2 })
    await edit({ action: 'set_bgm', bgmPath: bgm, bgmVolume: 0.3, bgmStartSec: 0.2, bgmFadeSec: 0.2 })

    const exported = await exp({ resolution: '720p', title: 'smoke_scene' })
    assert.equal(exported.ok, true)
    assert.ok(fs.existsSync(exported.output.path))
    assert.equal(exported.output.kind, 'video')
    assert.ok(exported.output.size > 1024)
    assert.equal(exported.render.hasBgm, true)
    assert.equal(exported.render.clipCount, 2)
    assert.ok(exported.project.exports.length >= 1)
  } finally {
    await worker.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
