import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspectFlowPackAudit, listPlazaAndWorkflows } from '../src/engines/plaza.mjs'
import { computePackTreeDigest, recordTrustedScript, runFlowPack } from '../src/engines/workflows.mjs'

const SRC_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'src')

test('Workflow Plaza loads all 12 Creative Modules and all 8 preset Flow Packs with SHA-256 digests', () => {
  const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-plaza-state-'))
  try {
    const catalog = listPlazaAndWorkflows({ srcRoot: SRC_ROOT, stateDir })
    assert.equal(catalog.moduleCount, 12)
    assert.equal(catalog.packCount, 8)

    const ids = new Set(catalog.packs.map((p) => p.id))
    for (const expected of [
      'naked-eye-3d',
      'ecommerce-studio',
      'formfill-title-intro',
      'mini-city-diorama',
      'old-photo-revive',
      'xhs-vertical-cover',
      'sticker-to-reel',
      'x-article-cover',
    ]) {
      assert.ok(ids.has(expected), `missing pack: ${expected}`)
    }

    for (const p of catalog.packs) {
      assert.match(p.packSha256, /^[a-f0-9]{64}$/)
    }

    const naked = catalog.packs.find((p) => p.id === 'naked-eye-3d')
    assert.equal(naked.runtime, 'script')
    assert.equal(naked.hasExternalScript, true)
    assert.equal(naked.requiresAudit, true)
    assert.equal(naked.audited, false)

    const audit = inspectFlowPackAudit('naked-eye-3d', { srcRoot: SRC_ROOT, stateDir })
    const pyFile = audit.files.find((f) => f.relPath === 'run.py')
    assert.ok(pyFile)
    assert.equal(pyFile.isScript, true)
    assert.match(pyFile.content, /def main\(\)/)
  } finally {
    fs.rmSync(stateDir, { recursive: true, force: true })
  }
})

test('SHA-256 audit gate hard-blocks script pack without approvedSha256, detects tampering, and runs only on exact match', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-plaza-tamper-'))
  const fakeSrc = path.join(tmpRoot, 'src')
  const stateDir = path.join(tmpRoot, 'state')
  const outDir = path.join(tmpRoot, 'out')
  fs.mkdirSync(path.join(fakeSrc, 'workflows'), { recursive: true })
  fs.mkdirSync(path.join(fakeSrc, 'plaza'), { recursive: true })
  fs.cpSync(path.join(SRC_ROOT, 'workflows', 'naked-eye-3d'), path.join(fakeSrc, 'workflows', 'naked-eye-3d'), { recursive: true })
  fs.cpSync(path.join(SRC_ROOT, 'plaza', 'registry.json'), path.join(fakeSrc, 'plaza', 'registry.json'))

  try {
    const packDir = path.join(fakeSrc, 'workflows', 'naked-eye-3d')
    const initialDigest = computePackTreeDigest(packDir).digest

    // 1. Missing approvedSha256 -> hard block with full source audit payload
    let execCalled = 0
    const mockExec = async (_bin, args) => {
      execCalled++
      const ctxIdx = args.indexOf('--context')
      const ctx = JSON.parse(fs.readFileSync(args[ctxIdx + 1], 'utf8'))
      const outPng = path.join(ctx.outputDir, 'mock_3d.png')
      fs.writeFileSync(outPng, 'fake-png')
      fs.writeFileSync(
        ctx.resultPath,
        JSON.stringify({ summary: 'mock naked-eye-3d done', outputs: [{ kind: 'image', path: outPng }] }),
      )
      return { stdout: '', stderr: '' }
    }

    await assert.rejects(
      () => runFlowPack({ packId: 'naked-eye-3d', srcRoot: fakeSrc, stateDir, outputDir: outDir, execFileFn: mockExec }),
      (err) => err?.code === 'AUDIT_REQUIRED' && err.packSha256 === initialDigest && err.audit?.files?.some((f) => f.relPath === 'run.py'),
    )
    assert.equal(execCalled, 0)

    // 2. Wrong approvedSha256 -> hard block SHA256_MISMATCH
    await assert.rejects(
      () =>
        runFlowPack({
          packId: 'naked-eye-3d',
          approvedSha256: '0'.repeat(64),
          srcRoot: fakeSrc,
          stateDir,
          outputDir: outDir,
          execFileFn: mockExec,
        }),
      (err) => err?.code === 'SHA256_MISMATCH',
    )
    assert.equal(execCalled, 0)

    // 3. Exact matching approvedSha256 -> runs cleanly and records trust
    const okRes = await runFlowPack({
      packId: 'naked-eye-3d',
      approvedSha256: initialDigest,
      srcRoot: fakeSrc,
      stateDir,
      outputDir: outDir,
      execFileFn: mockExec,
    })
    assert.equal(okRes.ok, true)
    assert.equal(okRes.audited, true)
    assert.equal(execCalled, 1)

    // 4. Tamper with run.py -> detected as tampered and previously approved SHA is rejected!
    fs.appendFileSync(path.join(packDir, 'run.py'), '\n# tampered line\n')
    const afterTamper = listPlazaAndWorkflows({ srcRoot: fakeSrc, stateDir })
    const tamperedPack = afterTamper.packs.find((p) => p.id === 'naked-eye-3d')
    assert.equal(tamperedPack.tampered, true)
    assert.equal(tamperedPack.audited, false)
    assert.notEqual(tamperedPack.packSha256, initialDigest)

    await assert.rejects(
      () =>
        runFlowPack({
          packId: 'naked-eye-3d',
          approvedSha256: initialDigest,
          srcRoot: fakeSrc,
          stateDir,
          outputDir: outDir,
          execFileFn: mockExec,
        }),
      (err) => err?.code === 'SHA256_MISMATCH',
    )
    assert.equal(execCalled, 1)

    // Verify recordTrustedScript updates trust entry cleanly
    recordTrustedScript(stateDir, 'naked-eye-3d', tamperedPack.packSha256)
    const reAudited = listPlazaAndWorkflows({ srcRoot: fakeSrc, stateDir }).packs.find((p) => p.id === 'naked-eye-3d')
    assert.equal(reAudited.tampered, false)
    assert.equal(reAudited.audited, true)
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true })
  }
})

test('declarative Flow Packs compile structured prompts and live SVG drafts cleanly', async () => {
  const xhs = await runFlowPack({
    packId: 'xhs-vertical-cover',
    inputs: { title: '零依赖插件实测', tag: '效率干货', subject: 'Sculpted glass prism' },
    srcRoot: SRC_ROOT,
  })
  assert.equal(xhs.ok, true)
  assert.equal(xhs.runtime, 'declarative')
  assert.match(xhs.compiledPrompt, /零依赖插件实测/)
  assert.ok(xhs.svgDraft)
  assert.ok(xhs.svgDraft.nodes.some((n) => n.text.includes('零依赖插件实测')))

  const intro = await runFlowPack({
    packId: 'formfill-title-intro',
    inputs: { text: 'ORCA', addMusic: true, musicModel: 'lyria-4' },
    srcRoot: SRC_ROOT,
  })
  assert.equal(intro.ok, true)
  assert.match(intro.flowReady.prompt, /ORCA/)
  assert.ok(intro.musicPrompt)
})
