import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { flowDownloadName, watchFlowOriginal, watchMusicOriginal } from '../src/engines/flow-download.mjs'
import { macReceipt, reviewDeadline, trackingLifetime } from '../src/engines/flow-receipt.mjs'
import { createMacFlow } from '../src/engines/flow-mac.mjs'
import { atomicWriteJson } from '../src/lib/fs-store.mjs'

const hash = (s) => createHash('sha256').update(s).digest('hex')
const PROJ_URL = 'https://flow.google.com/project/11111111-2222-3333-4444-555555555555'

test('flowDownloadName matches exact Flow originals including clipped tiles and duplicate suffixes', () => {
  const vidMatch = flowDownloadName('Sunset Drone Shot', 'video')
  assert.equal(vidMatch('Sunset_Drone_Shot_a1b2c3d4.mp4'), true)
  assert.equal(vidMatch('Sunset_Drone_Shot_a1b2c3d4 (2).mp4'), true)
  assert.equal(vidMatch('Sunset_Drone_Shot_a1b2c3d4.png'), false)
  assert.equal(vidMatch('Other_a1b2c3d4.mp4'), false)

  const imgMatch = flowDownloadName('Neon Portrait', 'image')
  assert.equal(imgMatch('Neon_Portrait_deadbeef.png'), true)
  assert.equal(imgMatch('Neon_Portrait_deadbeef.webp'), true)
  assert.equal(imgMatch('Neon_Portrait_deadbeef.jpg'), true)
  assert.equal(imgMatch('Neon_Portrait_deadbeef.mp4'), false)

  // Clipped 32-char tile with literal ellipsis
  const clippedTitle = 'A'.repeat(32) + '…'
  const clipMatch = flowDownloadName(clippedTitle, 'video', true)
  assert.equal(clipMatch(clippedTitle + '_01234567.mp4'), true)
  assert.throws(() => flowDownloadName('../evil', 'video'))
})

test('macReceipt enforces 30-min tracking window and 7-day read-only review window', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-receipt-'))
  try {
    const t0 = 1_700_000_000_000
    const store = macReceipt(dir, atomicWriteJson)
    const job = {
      id: 'mac-11111111-2222-3333-4444-555555555555',
      url: PROJ_URL,
      mode: 'video',
      projectHash: hash(JSON.stringify(['project', 'proj1'])),
      titleHash: hash(JSON.stringify(['title', 'My Flow'])),
      beforeHashes: [hash(JSON.stringify(['video', 'Old Clip']))],
      expires: t0 + trackingLifetime,
      uncertain: false,
      tracking: true,
    }
    store.save(job, t0)

    // Within 30 min: both read() and readForReview() return job
    assert.equal(store.read(t0 + 10 * 60_000)?.id, job.id)
    assert.equal(store.readForReview(t0 + 10 * 60_000)?.id, job.id)

    // After 30 min but within 7 days: read() returns null, readForReview() still returns job!
    const day3 = t0 + 3 * 86400_000
    assert.equal(store.read(day3), null)
    assert.equal(store.readForReview(day3)?.id, job.id)

    // After 7 days: readForReview() expires and cleans up file
    const day8 = reviewDeadline(job) + 1000
    assert.equal(store.readForReview(day8), null)
    assert.equal(fs.existsSync(path.join(dir, 'flow-pending.json')), false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('watchFlowOriginal and watchMusicOriginal match newly created files and verify headers', async () => {
  const dlDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-dl-watch-'))
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-dl-out-'))
  try {
    const mp4Out = path.join(outDir, 'clip.mp4')
    const w = watchFlowOriginal('Ocean Wave', mp4Out, { mode: 'video', directory: dlDir, timeout: 8000 })
    const validMp4 = Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypmp42'), Buffer.alloc(64, 1)])
    setTimeout(() => {
      fs.writeFileSync(path.join(dlDir, 'Ocean_Wave_abcdef12.mp4'), validMp4)
    }, 60)
    await w.result
    assert.deepEqual(fs.readFileSync(mp4Out), validMp4)

    const mp3Out = path.join(outDir, 'song.mp3')
    const wm = watchMusicOriginal('Morning Breeze', mp3Out, { format: 'mp3', directory: dlDir, timeout: 8000 })
    const fakeAudio = Buffer.from('ID3\x03\x00\x00\x00\x00\x00\x00testmp3payload')
    setTimeout(() => {
      fs.writeFileSync(path.join(dlDir, 'Morning Breeze (1).mp3'), fakeAudio)
    }, 60)
    await wm.result
    assert.deepEqual(fs.readFileSync(mp3Out), fakeAudio)
  } finally {
    fs.rmSync(dlDir, { recursive: true, force: true })
    fs.rmSync(outDir, { recursive: true, force: true })
  }
})

test('createMacFlow 7-day read-only review lists only new completed items and collects without resubmitting', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-review-flow-'))
  try {
    const t0 = 1_700_000_000_000
    const receipt = macReceipt(dir, atomicWriteJson)
    const job = {
      id: 'mac-11111111-2222-3333-4444-555555555555',
      url: PROJ_URL,
      mode: 'image',
      projectHash: hash(JSON.stringify(['project', 'proj1'])),
      titleHash: hash(JSON.stringify(['title', 'Studio'])),
      beforeHashes: [hash(JSON.stringify(['image', 'Old Poster']))],
      expires: t0 + trackingLifetime,
      uncertain: false,
    }
    receipt.save(job, t0)

    // Advance clock to Day 2 (past 30-min tracking, inside 7-day review window)
    const nowDay2 = t0 + 2 * 86400_000
    const ops = []
    const flow = createMacFlow({
      now: () => nowDay2,
      receipt,
      run: async (payload) => {
        ops.push(payload.op)
        if (payload.op === 'find') {
          return {
            ref: { pid: 100, window: 'w1', doc: 'd1', url: PROJ_URL, title: 'Studio' },
            items: [
              { title: 'New Hero Art', mode: 'image' },
              { title: 'Old Poster', mode: 'image' },
            ],
            pending: 0,
          }
        }
        if (payload.op === 'download') {
          return { downloaded: true }
        }
        return {}
      },
      watch: async (_title, output) => {
        fs.writeFileSync(output, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]))
        return { result: Promise.resolve(), cancel() {} }
      },
    })

    const status = await flow.request({ action: 'status', projectId: 'proj1' })
    assert.equal(status.connected, false)
    assert.equal(status.recovery.mode, 'image')
    assert.equal(status.canTrack, undefined)

    const rev = await flow.request({ action: 'macReview', linkId: job.id, projectId: 'proj1', mode: 'image' })
    assert.equal(rev.review.items.length, 1)
    assert.equal(rev.review.items[0].title, 'New Hero Art')
    assert.equal(ops.includes('submit'), false, 'review must never resubmit')

    let savedTitle = ''
    const collected = await flow.request(
      {
        action: 'macCollect',
        linkId: job.id,
        projectId: 'proj1',
        mode: 'image',
        taskId: rev.review.taskId,
        mediaTitle: 'New Hero Art',
        mediaIndex: 0,
      },
      {
        save: async (_file, _mode, title) => {
          savedTitle = title
          return { ok: true, title }
        },
      },
    )
    assert.equal(collected.ok, true)
    assert.equal(savedTitle, 'New Hero Art')
    assert.equal(ops.includes('submit'), false)
    assert.equal(receipt.readForReview(nowDay2), null, 'receipt cleared after successful collection')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
