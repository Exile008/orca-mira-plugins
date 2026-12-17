import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { inspectMusic } from '../src/engines/music-file.mjs'
import { createFlowMusic } from '../src/engines/flow-music.mjs'
import { MUSIC_MESSAGES } from '../src/engines/flow-music-mac.mjs'
import { FLOW_ERRORS } from '../src/engines/flow-mac.mjs'

function makeValidWav(durationSec = 1) {
  const sampleRate = 8000
  const channels = 1
  const bits = 16
  const block = channels * (bits / 8)
  const dataSize = sampleRate * block * durationSec
  const buf = Buffer.alloc(44 + dataSize)
  buf.write('RIFF', 0, 'latin1')
  buf.writeUInt32LE(36 + dataSize, 4)
  buf.write('WAVE', 8, 'latin1')
  buf.write('fmt ', 12, 'latin1')
  buf.writeUInt32LE(16, 16)
  buf.writeUInt16LE(1, 20)
  buf.writeUInt16LE(channels, 22)
  buf.writeUInt32LE(sampleRate, 24)
  buf.writeUInt32LE(sampleRate * block, 28)
  buf.writeUInt16LE(block, 32)
  buf.writeUInt16LE(bits, 34)
  buf.write('data', 36, 'latin1')
  buf.writeUInt32LE(dataSize, 40)
  return buf
}

function makeValidMp3(frameCount = 40) {
  // MPEG-1 Layer III, 128 kbps (index 9 -> 0x90), 44100 Hz (index 0 -> 0x00), no padding
  // frameLength = floor(1152 * 125 * 128 / 44100) = 417 bytes
  const frameLen = 417
  const buf = Buffer.alloc(frameLen * frameCount)
  for (let i = 0; i < frameCount; i++) {
    const off = i * frameLen
    buf[off] = 0xff
    buf[off + 1] = 0xfb // MPEG-1 Layer III, no CRC
    buf[off + 2] = 0x90 // 128 kbps, 44.1 kHz
    buf[off + 3] = 0x00
  }
  return buf
}

test('permission prompts target Orca rather than Antigravity', () => {
  assert.match(FLOW_ERRORS.PERMISSION, /Orca/)
  assert.doesNotMatch(FLOW_ERRORS.PERMISSION, /Antigravity/i)
  assert.match(MUSIC_MESSAGES.PERMISSION, /Orca/)
  assert.doesNotMatch(MUSIC_MESSAGES.PERMISSION, /Antigravity/i)
})

test('inspectMusic validates WAV and MP3 audio bytes and rejects bogus files', () => {
  const wav = inspectMusic(makeValidWav(2))
  assert.equal(wav.ext, '.wav')
  assert.equal(wav.mimeType, 'audio/wav')
  assert.equal(wav.durationSec, 2)

  const mp3 = inspectMusic(makeValidMp3(40))
  assert.equal(mp3.ext, '.mp3')
  assert.equal(mp3.mimeType, 'audio/mpeg')
  assert.ok(mp3.durationSec > 1 && mp3.durationSec < 1.2)

  assert.throws(() => inspectMusic(Buffer.from('not audio at all')), /未识别到完整的 MP3 或 WAV/)
})

test('createFlowMusic enforces draft -> explicit confirmSend -> pending lock -> verified MP3 collect', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-music-flow-'))
  const mp3Bytes = makeValidMp3(40) // ~1.045s
  const sessionUrl = 'https://www.flowmusic.app/session/11111111-2222-3333-4444-555555555555'
  const basePage = {
    ref: { pid: 50, window: 'w1', doc: 'd1', url: sessionUrl },
    profile: 'creator_one',
    model: 'Lyria 4',
    credits: 30,
    plan: 'MEMBER',
    grantPending: false,
  }
  let savedTrack = null
  const music = createFlowMusic({
    directory: dir,
    verifyProject: () => {},
    save: async (_proj, info, title) => {
      savedTrack = { title, ext: info.ext, size: info.buffer.length }
      return { saved: true, output: savedTrack }
    },
    mac: async (q, _signal, arm) => {
      if (q.op === 'inspect') return { ...basePage }
      if (q.op === 'locate') return { ref: basePage.ref, profile: basePage.profile }
      if (q.op === 'draft') return { ...basePage, drafted: true }
      if (q.op === 'confirmSend') return { ...basePage, sent: true }
      if (q.op === 'find') {
        return { candidate: { id: '22222222-3333-4444-5555-666666666666', title: 'Warm Guitar', durationSec: 1 } }
      }
      if (q.op === 'download') {
        arm()
        return { downloaded: true }
      }
      throw new Error('unexpected op ' + q.op)
    },
    watch: (_title, output) => {
      fs.writeFileSync(output, mp3Bytes)
      return { result: Promise.resolve(), cancel() {} }
    },
  })

  try {
    const inspected = await music({ action: 'inspect', projectId: 'proj_music' })
    assert.equal(inspected.model, 'Lyria 4')
    assert.ok(inspected.connectionId)

    const drafted = await music({
      action: 'draft',
      projectId: 'proj_music',
      connectionId: inspected.connectionId,
      prompt: 'Warm acoustic guitar 95 BPM',
    })
    assert.ok(drafted.approvalId)

    // Without acceptUnpriced: true -> rejected
    await assert.rejects(
      () =>
        music({
          action: 'confirmSend',
          projectId: 'proj_music',
          approvalId: drafted.approvalId,
          prompt: 'Warm acoustic guitar 95 BPM',
          acceptUnpriced: false,
        }),
      /失效/,
    )

    // Re-draft and confirm properly
    const drafted2 = await music({
      action: 'draft',
      projectId: 'proj_music',
      connectionId: drafted.connectionId,
      prompt: 'Warm acoustic guitar 95 BPM',
    })
    const sent = await music({
      action: 'confirmSend',
      projectId: 'proj_music',
      approvalId: drafted2.approvalId,
      prompt: 'Warm acoustic guitar 95 BPM',
      acceptUnpriced: true,
    })
    assert.equal(sent.pending, true)
    assert.ok(sent.pendingId)

    // Duplicate draft while pending must be blocked
    await assert.rejects(
      () => music({ action: 'draft', projectId: 'proj_music', connectionId: drafted2.connectionId, prompt: 'Another' }),
      /请勿重复发送/,
    )

    // Collect verified MP3
    const collected = await music({ action: 'collect', projectId: 'proj_music', pendingId: sent.pendingId })
    assert.equal(collected.pending, false)
    assert.equal(savedTrack.title, 'Warm Guitar')
    assert.equal(savedTrack.ext, '.mp3')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
