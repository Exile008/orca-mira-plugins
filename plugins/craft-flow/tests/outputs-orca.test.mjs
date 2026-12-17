import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  assertAllowedMediaPath,
  DEFAULT_CHUNK_BYTES,
  defaultProjectOutputDir,
  listOutputFiles,
  normalizeProjectTitle,
  prepareMediaPreview,
  pruneEmptyDriftedDirs,
  prunePreviewCache,
  readMediaChunk,
  saveMediaBuffer,
} from '../src/lib/outputs.mjs'
import { deliverToOrcaBot, resolveOrcaBin } from '../src/lib/orca-cli.mjs'
import { registerWorkerHandlers } from '../src/worker.mjs'

test('outputs library saves verified media, lists sorted items, reads exact chunks, and blocks traversal', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-outputs-'))
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-outside-'))
  try {
    const projDir = defaultProjectOutputDir('My / Flow: Project', root)
    assert.equal(path.dirname(projDir), root)

    const pngBuf = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(100_000, 0x42)])
    const mp4Buf = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(20_000, 0x7a)])
    const savedPng = await saveMediaBuffer(pngBuf, { outputDir: projDir, fileNameHint: 'hero_cover.png', now: 1_700_000_001_000 })
    const savedMp4 = await saveMediaBuffer(mp4Buf, { outputDir: projDir, fileNameHint: 'clip_01.mp4', now: 1_700_000_002_000 })

    // Reject disguised shell script
    await assert.rejects(
      () => saveMediaBuffer(Buffer.from('#!/bin/sh\necho hi\n'), { outputDir: projDir, fileNameHint: 'evil.sh' }),
      /仅支持/,
    )

    const listed = await listOutputFiles(root, { includeSubdirs: true })
    assert.equal(listed.length, 2)
    assert.equal(listed.some((x) => x.path === savedPng.path && x.kind === 'image'), true)
    assert.equal(listed.some((x) => x.path === savedMp4.path && x.kind === 'video'), true)

    // Chunked reading uses 40 KiB default and reconstructs exact binary bytes
    assert.equal(DEFAULT_CHUNK_BYTES, 40 * 1024)
    const parts = []
    let totalChunks = 1
    for (let i = 0; i < totalChunks; i++) {
      const ch = await readMediaChunk(savedPng.path, { chunkIndex: i, allowedRoots: [root] })
      totalChunks = ch.totalChunks
      assert.equal(ch.mimeType, 'image/png')
      assert.equal(ch.isProxy, false)
      parts.push(Buffer.from(ch.base64, 'base64'))
    }
    assert.equal(totalChunks, 3)
    assert.deepEqual(Buffer.concat(parts), pngBuf)

    // Path outside allowed roots is rejected
    const outsidePng = path.join(outside, 'secret.png')
    fs.writeFileSync(outsidePng, pngBuf)
    await assert.rejects(() => assertAllowedMediaPath(outsidePng, [root]), /拒绝访问/)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(outside, { recursive: true, force: true })
  }
})

test('resolveOrcaBin handles macOS, Windows resources/bin/orca.exe, and ORCA_CLI_COMMAND', () => {
  const existing = new Set([
    '/custom/orca-cli',
    '/Applications/Orca.app/Contents/Resources/bin/orca',
    path.join('C:\\Users\\demo\\AppData\\Local', 'Programs', 'orca', 'resources', 'bin', 'orca.exe'),
  ])
  const exists = (p) => existing.has(p)

  assert.equal(resolveOrcaBin('darwin', { ORCA_CLI_COMMAND: '/custom/orca-cli' }, '/tmp', '/node', exists), '/custom/orca-cli')
  assert.equal(resolveOrcaBin('darwin', {}, '/tmp', '/node', exists), '/Applications/Orca.app/Contents/Resources/bin/orca')
  assert.equal(
    resolveOrcaBin('win32', { LOCALAPPDATA: 'C:\\Users\\demo\\AppData\\Local' }, 'C:\\work', 'C:\\Program Files\\Node\\node.exe', exists),
    path.join('C:\\Users\\demo\\AppData\\Local', 'Programs', 'orca', 'resources', 'bin', 'orca.exe'),
  )
})

test('deliverToOrcaBot and worker outputs.dispatch send via bot chats + agent send (local and remote server)', async () => {
  const calls = []
  const fakeCli = async (args) => {
    calls.push(args)
    if (args[0] === 'bot' && args[1] === 'list') {
      return {
        ok: true,
        data: {
          result: {
            bots: [
              { name: '导演', purpose: '视频导演' },
              { name: '云端助手', purpose: '远程服务', server: { on: 'prod-box' } },
            ],
          },
        },
      }
    }
    if (args[0] === 'bot' && args[1] === 'chats') {
      return { ok: true, data: { result: { chats: [{ id: 'chat-home-1', home: true, closed: false }] } } }
    }
    if (args[0] === 'agent' && args[1] === 'send') {
      return { ok: true, data: { result: { receipt: { requestId: 'req-99' } } } }
    }
    return { ok: false, code: 'UNKNOWN' }
  }

  const directRes = await deliverToOrcaBot(fakeCli, { targetBot: '云端助手', text: '测试派发', server: 'prod-box' })
  assert.equal(directRes.ok, true)
  assert.equal(directRes.chatId, 'chat-home-1')
  assert.equal(directRes.requestId, 'req-99')
  assert.ok(calls[0].includes('--environment') && calls[0].includes('prod-box'))
  assert.ok(calls[1].includes('orca_session_id:chat-home-1') && calls[1].includes('--environment'))

  // Also test worker outputs.importManualChunk + outputs.targets + outputs.dispatch
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-dispatch-'))
  const panelHandlers = new Map()
  const storage = new Map()
  const orca = {
    storage: { async get(k) { return storage.get(k) }, async set(k, v) { storage.set(k, v) } },
    host: { async call() { return {} } },
    commands: { register() {} },
    panels: { handle(n, fn) { panelHandlers.set(n, fn) }, post() {} },
    log() {},
  }
  const worker = registerWorkerHandlers(orca, {
    configDir: dir,
    outputBaseDir: path.join(dir, 'outputs'),
    orcaCli: fakeCli,
    enableBridge: false,
    writeMcpPointer: false,
  })
  try {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(40, 5)])
    const imp = await panelHandlers.get('outputs.importManualChunk')({
      offset: 0,
      total: png.length,
      chunk: png.toString('base64'),
      name: 'poster.png',
    })
    assert.equal(imp.done, true)
    assert.equal(imp.output.kind, 'image')

    const targets = await panelHandlers.get('outputs.targets')({})
    assert.equal(targets.bots.length, 2)

    const dispatched = await panelHandlers.get('outputs.dispatch')({
      filePath: imp.output.path,
      targetBot: '云端助手',
      note: '请帮我加标题',
    })
    assert.equal(dispatched.ok, true)
    const lastSend = calls.at(-1)
    assert.equal(lastSend[0], 'agent')
    assert.equal(lastSend[1], 'send')
    assert.ok(lastSend.includes('--environment'))
    assert.ok(lastSend.some((a) => a.includes(imp.output.path)))
  } finally {
    await worker.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('prepareMediaPreview caches lightweight proxies for large video/image, falls back when ffmpeg missing, and prunes oldest cache entries', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-preview-src-'))
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-preview-cache-'))
  try {
    // 1. Large MP4 (> 1.2 MiB) -> mock ffmpeg produces compact 120 KiB proxy (3 chunks @ 40 KiB)
    const bigMp4Path = path.join(root, 'big_clip.mp4')
    const bigMp4Buf = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypisom'), Buffer.alloc(1_500_000, 0x11)])
    fs.writeFileSync(bigMp4Path, bigMp4Buf)
    const proxyMp4Bytes = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(120 * 1024 - 12, 0x22)])

    let ffmpegCalls = 0
    const mockExecFfmpeg = async (bin, args) => {
      ffmpegCalls++
      assert.match(bin, /ffmpeg/)
      const outPath = args[args.length - 1]
      fs.writeFileSync(outPath, proxyMp4Bytes)
      return { stdout: '', stderr: '' }
    }

    const prep1 = await prepareMediaPreview(bigMp4Path, {
      allowedRoots: [root],
      cacheDir,
      execFileFn: mockExecFfmpeg,
    })
    assert.equal(ffmpegCalls, 1)
    assert.equal(prep1.isProxy, true)
    assert.equal(prep1.cacheHit, false)
    assert.equal(prep1.size, proxyMp4Bytes.length)
    assert.equal(prep1.originalSize, bigMp4Buf.length)
    assert.equal(prep1.chunkBytes, 40 * 1024)
    assert.equal(prep1.totalChunks, 3)
    assert.equal(prep1.mimeType, 'video/mp4')
    assert.ok(prep1.previewPath.startsWith(cacheDir))

    // Original file stays completely untouched
    assert.equal(fs.statSync(bigMp4Path).size, bigMp4Buf.length)

    // Second prepare hits cache with 0 ffmpeg invocations
    const prep2 = await prepareMediaPreview(bigMp4Path, {
      allowedRoots: [root],
      cacheDir,
      execFileFn: mockExecFfmpeg,
    })
    assert.equal(ffmpegCalls, 1)
    assert.equal(prep2.isProxy, true)
    assert.equal(prep2.cacheHit, true)
    assert.equal(prep2.previewPath, prep1.previewPath)

    // readMediaChunk automatically serves the cached proxy
    const gotParts = []
    for (let i = 0; i < prep2.totalChunks; i++) {
      const ch = await readMediaChunk(bigMp4Path, {
        chunkIndex: i,
        allowedRoots: [root],
        cacheDir,
      })
      assert.equal(ch.isProxy, true)
      assert.equal(ch.totalChunks, 3)
      assert.equal(ch.previewPath, prep1.previewPath)
      gotParts.push(Buffer.from(ch.base64, 'base64'))
    }
    assert.deepEqual(Buffer.concat(gotParts), proxyMp4Bytes)

    // 2. Large PNG (> 1.2 MiB) on darwin -> mock sips produces compact JPEG proxy
    const bigPngPath = path.join(root, 'big_poster.png')
    const bigPngBuf = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(1_500_000, 0x33)])
    fs.writeFileSync(bigPngPath, bigPngBuf)
    const proxyJpgBytes = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(60 * 1024, 0x44)])

    let sipsCalls = 0
    const mockExecSips = async (bin, args) => {
      sipsCalls++
      assert.match(bin, /sips/)
      const outIdx = args.indexOf('--out')
      assert.ok(outIdx > 0)
      fs.writeFileSync(args[outIdx + 1], proxyJpgBytes)
      return { stdout: '', stderr: '' }
    }

    const imgPrep = await prepareMediaPreview(bigPngPath, {
      allowedRoots: [root],
      cacheDir,
      platform: 'darwin',
      execFileFn: mockExecSips,
    })
    assert.equal(sipsCalls, 1)
    assert.equal(imgPrep.isProxy, true)
    assert.equal(imgPrep.mimeType, 'image/jpeg')
    assert.equal(imgPrep.totalChunks, 2)

    // 3. Smooth fallback to original when ffmpeg is missing / fails
    const otherMp4Path = path.join(root, 'fallback_clip.mp4')
    fs.writeFileSync(otherMp4Path, bigMp4Buf)
    const fbPrep = await prepareMediaPreview(otherMp4Path, {
      allowedRoots: [root],
      cacheDir,
      execFileFn: async () => {
        const err = new Error('spawn ffmpeg ENOENT')
        err.code = 'ENOENT'
        throw err
      },
    })
    assert.equal(fbPrep.isProxy, false)
    assert.equal(fbPrep.previewPath, fs.realpathSync(otherMp4Path))
    assert.equal(fbPrep.size, bigMp4Buf.length)

    // 4. Cache pruning keeps newest N files and evicts oldest
    const pruneDir = path.join(cacheDir, 'prune-test')
    fs.mkdirSync(pruneDir, { recursive: true })
    const nowSec = Math.floor(Date.now() / 1000)
    for (let i = 0; i < 34; i++) {
      const f = path.join(pruneDir, `v_${String(i).padStart(24, '0')}.mp4`)
      fs.writeFileSync(f, Buffer.from('x'))
      const t = nowSec - (40 - i) * 10
      fs.utimesSync(f, t, t)
    }
    const removed = await prunePreviewCache(pruneDir, 30)
    assert.equal(removed, 4)
    const remaining = fs.readdirSync(pruneDir).sort()
    assert.equal(remaining.length, 30)
    assert.equal(remaining[0], `v_${String(4).padStart(24, '0')}.mp4`)
    assert.equal(remaining[29], `v_${String(33).padStart(24, '0')}.mp4`)
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
    fs.rmSync(cacheDir, { recursive: true, force: true })
  }
})

test('worker outputs.preparePreview and outputs.readChunk work end-to-end', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-worker-preview-'))
  const panelHandlers = new Map()
  const storage = new Map()
  const orca = {
    storage: { async get(k) { return storage.get(k) }, async set(k, v) { storage.set(k, v) } },
    host: { async call() { return {} } },
    commands: { register() {} },
    panels: { handle(n, fn) { panelHandlers.set(n, fn) }, post() {} },
    log() {},
  }
  const outBase = path.join(dir, 'outputs')
  const worker = registerWorkerHandlers(orca, {
    configDir: dir,
    outputBaseDir: outBase,
    enableBridge: false,
    writeMcpPointer: false,
  })
  try {
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(90_000, 7)])
    const saved = await saveMediaBuffer(png, { outputDir: path.join(outBase, 'Default'), fileNameHint: 'card.png' })
    const prep = await panelHandlers.get('outputs.preparePreview')({ filePath: saved.path })
    assert.equal(prep.isProxy, false)
    assert.equal(prep.chunkBytes, 40 * 1024)
    assert.equal(prep.totalChunks, 3)

    const ch0 = await panelHandlers.get('outputs.readChunk')({ filePath: saved.path, chunkIndex: 0 })
    assert.equal(ch0.totalChunks, 3)
    assert.equal(ch0.mimeType, 'image/png')
    assert.ok(ch0.base64.length > 0)
  } finally {
    await worker.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.3.6 normalizeProjectTitle strips Google Flow prefix and pruneEmptyDriftedDirs only removes empty drifted folders', async () => {
  assert.equal(normalizeProjectTitle('Google Flow - 12月 16 - 00:14'), '12月 16 - 00:14')
  assert.equal(normalizeProjectTitle('Google Flow – 12月 16 - 00:14'), '12月 16 - 00:14')
  assert.equal(normalizeProjectTitle('Google Flow · My Scene - Google Chrome'), 'My Scene')
  assert.equal(normalizeProjectTitle('Google Flow', 'Default'), 'Default')
  assert.equal(normalizeProjectTitle('12月 16 - 00:14'), '12月 16 - 00:14')

  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-norm-dir-'))
  try {
    assert.equal(
      defaultProjectOutputDir('Google Flow - 12月 16 - 00:14', base),
      defaultProjectOutputDir('12月 16 - 00:14', base),
    )

    const emptyDrifted = path.join(base, 'Google Flow - 12月 16 - 00_14')
    const nonEmptyDrifted = path.join(base, 'Google Flow - KeepMe')
    const normalDir = path.join(base, '12月 16 - 00_14')
    fs.mkdirSync(emptyDrifted, { recursive: true })
    fs.mkdirSync(nonEmptyDrifted, { recursive: true })
    fs.mkdirSync(normalDir, { recursive: true })
    fs.writeFileSync(path.join(nonEmptyDrifted, 'keep.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]))

    const removed = await pruneEmptyDriftedDirs(base)
    assert.equal(removed, 1)
    assert.equal(fs.existsSync(emptyDrifted), false, 'empty drifted dir must be pruned')
    assert.equal(fs.existsSync(nonEmptyDrifted), true, 'non-empty drifted dir must NEVER be deleted')
    assert.equal(fs.existsSync(normalDir), true)
  } finally {
    fs.rmSync(base, { recursive: true, force: true })
  }
})
