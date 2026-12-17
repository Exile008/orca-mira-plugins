import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { inspectImageFile, inspectPngBuffer } from '../src/engines/png-inspect.mjs'
import { extractLayersLocal, getLocalLayerExtractStatus } from '../src/engines/layer-extract.mjs'
import { createGeminiApiService } from '../src/engines/gemini-api.mjs'
import { createMcpHandler } from '../src/mcp-server.mjs'
import {
  getSvgTemplate,
  inspectSvgTextNodes,
  rasterizeSvgToPng,
  sanitizeSvgXml,
  SVG_TEMPLATES,
  updateSvgTextNode,
} from '../src/engines/svg-live.mjs'
import { registerWorkerHandlers } from '../src/worker.mjs'

function makeRgbaPngWithTransparentBorder(width = 20, height = 20, pad = 4) {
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
  ihdr[9] = 6
  const rows = []
  for (let y = 0; y < height; y++) {
    const row = Buffer.alloc(1 + width * 4)
    row[0] = 0
    for (let x = 0; x < width; x++) {
      const inside = x >= pad && x < width - pad && y >= pad && y < height - pad
      row[1 + x * 4] = inside ? 220 : 0
      row[1 + x * 4 + 1] = inside ? 70 : 0
      row[1 + x * 4 + 2] = inside ? 52 : 0
      row[1 + x * 4 + 3] = inside ? 255 : 0
    }
    rows.push(row)
  }
  const idat = zlib.deflateSync(Buffer.concat(rows))
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', idat),
    chunk('IEND', Buffer.alloc(0)),
  ])
}

function createMockOrca() {
  const storage = new Map()
  const panelHandlers = new Map()
  return {
    storage: {
      async get(k) { return storage.get(k) },
      async set(k, v) { storage.set(k, v) },
    },
    host: { async call() { return {} } },
    commands: { register() {} },
    panels: {
      handle(name, fn) { panelHandlers.set(name, fn) },
      post() {},
    },
    log() {},
    _panelHandlers: panelHandlers,
  }
}

test('inspectPngBuffer accurately detects alpha channel, transparentRatio, and tight contentBox', () => {
  const png = makeRgbaPngWithTransparentBorder(20, 20, 4)
  const info = inspectPngBuffer(png)
  assert.ok(info)
  assert.equal(info.width, 20)
  assert.equal(info.height, 20)
  assert.equal(info.hasAlpha, true)
  assert.deepEqual(info.contentBox, { x: 4, y: 4, w: 12, h: 12 })
  assert.ok(info.transparentRatio > 0.6)
  assert.equal(info.isMostlyOpaque, false)
})

test('sanitizeSvgXml strips <script>, <foreignObject>, on* events, javascript: URIs, and DOCTYPE/ENTITY', () => {
  const hostile = `<?xml version="1.0"?>
  <!DOCTYPE svg [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>
  <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 600 300" onload="alert(1)">
    <script>alert('xss')</script>
    <foreignObject><div onclick="evil()">hi</div></foreignObject>
    <a xlink:href="javascript:alert(2)"><text id="t1" x="20" y="60" onclick="steal()" onmouseover=hack()>Safe Title</text></a>
    <image href="https://evil.example/track.png" />
  </svg>`
  const clean = sanitizeSvgXml(hostile)
  assert.equal(/<script/i.test(clean), false)
  assert.equal(/<foreignObject/i.test(clean), false)
  assert.equal(/<!DOCTYPE|<!ENTITY/i.test(clean), false)
  assert.equal(/\son(load|click|mouseover)\s*=/i.test(clean), false)
  assert.equal(/javascript:/i.test(clean), false)
  assert.equal(/https:\/\/evil\.example/i.test(clean), false)
  assert.match(clean, /Safe Title/)
})

test('inspectSvgTextNodes and updateSvgTextNode parse/edit <text> & <tspan> nodes safely without xmldom', () => {
  assert.equal(SVG_TEMPLATES.length, 3)
  const tpl = getSvgTemplate('x-cover-5x2')
  const inspected = inspectSvgTextNodes(tpl.xml)
  assert.equal(inspected.width, 1200)
  assert.equal(inspected.height, 480)
  assert.ok(inspected.nodes.length >= 4)

  const headline = inspected.nodes.find((n) => n.id === 'headline')
  assert.ok(headline)

  const patched = updateSvgTextNode(inspected.xml, {
    nodeId: headline.nodeId,
    text: '新版 <安全> 标题 & 副标',
    fontSize: 88,
    fill: '#ef4444',
  })
  assert.equal(patched.updatedNode.text, '新版 <安全> 标题 & 副标')
  assert.equal(patched.updatedNode.fontSize, 88)
  assert.equal(patched.updatedNode.fill, '#ef4444')
  assert.match(patched.xml, /新版 &lt;安全&gt; 标题 &amp; 副标/)

  // Reject unsafe color injection
  assert.throws(
    () => updateSvgTextNode(patched.xml, { nodeId: headline.nodeId, fill: '" onclick="alert(1)' }),
    /无效的颜色值/,
  )

  // Support <tspan> editing
  const tspanSvg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 400 200"><text x="20" y="60" font-size="30" fill="#111"><tspan id="s1">Hello</tspan><tspan id="s2">World</tspan></text></svg>`
  const tInsp = inspectSvgTextNodes(tspanSvg)
  assert.equal(tInsp.nodes.length, 2)
  assert.equal(tInsp.nodes[1].tag, 'tspan')
  const tPatched = updateSvgTextNode(tInsp.xml, { id: 's2', text: 'Orca', fill: '#2563eb' })
  assert.equal(tPatched.updatedNode.text, 'Orca')
  assert.equal(tPatched.updatedNode.fill, '#2563eb')
})

test('worker manages 4-layer RGBA stack (max 4), 3D view3d params, and live SVG edit/save', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-layers-e2e-'))
  const outDir = path.join(dir, 'outputs', 'Default')
  fs.mkdirSync(outDir, { recursive: true })
  const files = [0, 1, 2, 3, 4].map((i) => {
    const fp = path.join(outDir, `layer_${i}.png`)
    fs.writeFileSync(fp, makeRgbaPngWithTransparentBorder(16, 16, 3))
    return fp
  })

  const orca = createMockOrca()
  const worker = registerWorkerHandlers(orca, {
    configDir: dir,
    outputBaseDir: path.join(dir, 'outputs'),
    enableBridge: false,
    writeMcpPointer: false,
  })
  try {
    const manage = orca._panelHandlers.get('studio.manageLayers')
    const svgEdit = orca._panelHandlers.get('studio.editSvgText')

    await manage({ action: 'add', path: files[0], slot: 'background' })
    await manage({ action: 'add', path: files[1], slot: 'midground' })
    await manage({ action: 'add', path: files[2], slot: 'subject' })
    const p4 = await manage({ action: 'add', path: files[3], slot: 'foreground', opacity: 0.85, scale: 1.2, x: 12, y: -8 })
    assert.equal(p4.layers.length, 4)
    assert.equal(p4.layers[3].pngInfo.hasAlpha, true)
    assert.equal(p4.layers[3].opacity, 0.85)
    assert.equal(p4.layers[3].scale, 1.2)

    // 5th layer blocked
    await assert.rejects(() => manage({ action: 'add', path: files[4] }), /最多支持 4 层/)

    // Toggle 3D exploded view
    const p3d = await manage({ action: 'view3d', view3d: { enabled: true, rotateX: 25, rotateY: -35, layerSpacing: 64 } })
    assert.equal(p3d.view3d.enabled, true)
    assert.equal(p3d.view3d.rotateX, 25)
    assert.equal(p3d.view3d.layerSpacing, 64)

    // Live SVG load, edit & save
    const loaded = await svgEdit({ action: 'load_template', templateId: 'xhs-poster-3x4' })
    assert.ok(loaded.svg.nodes.length >= 4)
    const edited = await svgEdit({ action: 'edit_node', id: 'title1', text: '零依赖活字海报', fontSize: 78, fill: '#2563eb' })
    assert.equal(edited.updatedNode.text, '零依赖活字海报')
    const saved = await svgEdit({ action: 'save_svg' })
    assert.equal(saved.ok, true)
    assert.ok(fs.existsSync(saved.svgPath))
    const diskXml = fs.readFileSync(saved.svgPath, 'utf8')
    assert.equal(/data-cf-node=/.test(diskXml), false)
    assert.match(diskXml, /零依赖活字海报/)

    // Inspect PNG helper on file
    const fileInfo = inspectImageFile(files[0])
    assert.equal(fileInfo.hasAlpha, true)
  } finally {
    await worker.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('rasterizeSvgToPng exports a valid PNG using local Chrome or qlmanage', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-svg-png-test-'))
  try {
    const outPng = path.join(dir, 'poster.png')
    const tpl = getSvgTemplate('x-cover-5x2')
    try {
      const res = await rasterizeSvgToPng(tpl.xml, outPng, { width: 600, height: 240 })
      assert.equal(res.ok, true)
      assert.ok(fs.existsSync(outPng))
      const buf = fs.readFileSync(outPng)
      assert.equal(buf[0], 0x89)
      assert.equal(buf[1], 0x50)
    } catch (err) {
      if (/缺少 SVG 转 PNG 渲染器/.test(String(err?.message))) {
        t.skip('No Chrome or qlmanage available')
        return
      }
      throw err
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.3.8 local Apple Vision 4-layer RGBA extractor separates real PNG into 4 pixel-aligned layers with alpha > 5% and populates 3D exploded studio', async (t) => {
  const status = getLocalLayerExtractStatus()
  if (!status.available) {
    t.skip('macOS Swift / Apple Vision not available')
    return
  }

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-vision-extract-'))
  const outDir = path.join(dir, 'outputs', 'Default')
  fs.mkdirSync(outDir, { recursive: true })
  try {
    // Build a real 160x120 opaque PNG with a distinct bright vermilion subject centered on a clean dark backdrop
    const w = 160
    const h = 120
    function chunk(type, data) {
      const len = Buffer.alloc(4)
      len.writeUInt32BE(data.length, 0)
      const typeBuf = Buffer.from(type, 'ascii')
      const crc = Buffer.alloc(4)
      crc.writeUInt32BE(zlib.crc32(Buffer.concat([typeBuf, data])) >>> 0, 0)
      return Buffer.concat([len, typeBuf, data, crc])
    }
    const ihdr = Buffer.alloc(13)
    ihdr.writeUInt32BE(w, 0)
    ihdr.writeUInt32BE(h, 4)
    ihdr[8] = 8
    ihdr[9] = 6
    const rows = []
    for (let y = 0; y < h; y++) {
      const row = Buffer.alloc(1 + w * 4)
      row[0] = 0
      for (let x = 0; x < w; x++) {
        const dx = (x - w / 2) / 30
        const dy = (y - h / 2) / 30
        const inSubject = dx * dx + dy * dy <= 1
        row[1 + x * 4] = inSubject ? 235 : 22
        row[1 + x * 4 + 1] = inSubject ? 78 : 30
        row[1 + x * 4 + 2] = inSubject ? 52 : 44
        row[1 + x * 4 + 3] = 255
      }
      rows.push(row)
    }
    const pngBuf = Buffer.concat([
      Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
      chunk('IHDR', ihdr),
      chunk('IDAT', zlib.deflateSync(Buffer.concat(rows))),
      chunk('IEND', Buffer.alloc(0)),
    ])
    const srcImg = path.join(outDir, 'sample_subject.png')
    fs.writeFileSync(srcImg, pngBuf)

    // 1. Direct local Apple Vision extraction
    const direct = await extractLayersLocal({ filePath: srcImg, outputDir: outDir })
    assert.equal(direct.ok, true)
    assert.equal(direct.engine, 'local')
    assert.equal(direct.credits, 0)
    assert.equal(direct.width, w)
    assert.equal(direct.height, h)
    assert.equal(direct.layers.length, 4)
    assert.deepEqual(
      direct.layers.map((l) => l.fileName),
      [
        'layer_01_background.png',
        'layer_02_midground_atmosphere.png',
        'layer_03_subject_rgba.png',
        'layer_04_foreground_rim.png',
      ],
    )
    for (const l of direct.layers) {
      assert.ok(fs.existsSync(l.path))
      assert.equal(l.width, w)
      assert.equal(l.height, h)
    }
    const subjLayer = direct.layers.find((l) => l.slot === 'subject')
    assert.equal(subjLayer.hasAlpha, true)
    assert.ok(subjLayer.transparentRatio > 0.05, `expected subject transparentRatio > 0.05, got ${subjLayer.transparentRatio}`)

    // 2. Through worker RPC & MCP studio_extract_layers -> auto-populates 4 layers + enables 3D explode + broadcasts stateSync
    const events = []
    const orca = createMockOrca()
    orca.panels.post = (name, data) => events.push({ name, data })
    const worker = registerWorkerHandlers(orca, {
      configDir: dir,
      outputBaseDir: path.join(dir, 'outputs'),
      enableBridge: false,
      writeMcpPointer: false,
    })
    try {
      const mcp = createMcpHandler({
        bridgeLoader: async () => ({
          async call(method, args) {
            return await worker.dispatchBridgeMethod(method, args)
          },
        }),
      })
      const mcpRes = await mcp({
        jsonrpc: '2.0',
        id: 88,
        method: 'tools/call',
        params: { name: 'studio_extract_layers', arguments: { filePath: srcImg, engine: 'local', layerCount: 4 } },
      })
      assert.equal(mcpRes.result.isError, undefined)
      const parsed = JSON.parse(mcpRes.result.content[0].text)
      assert.equal(parsed.ok, true)
      assert.equal(parsed.appliedToStudio, true)
      assert.equal(parsed.project.layers.length, 4)
      assert.equal(parsed.project.view3d.enabled, true)
      assert.equal(parsed.project.layers[2].slot, 'subject')
      assert.equal(parsed.project.layers[2].pngInfo.hasAlpha, true)
      assert.ok(parsed.project.layers[2].pngInfo.transparentRatio > 0.05)
      assert.equal(worker.getSharedUiState().stageMode, '3d')
      assert.equal(worker.getSharedUiState().stage3d.exploded, true)
      assert.ok(events.some((e) => e.name === 'studio.projectChanged'))
    } finally {
      await worker.stop()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.3.8 Gemini API Track B runImageExtract and runSvgLayering produce aligned RGBA layers and sanitized layered SVG', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-api-extract-'))
  try {
    const samplePng = makeRgbaPngWithTransparentBorder(24, 24, 5)
    const inputPath = path.join(dir, 'input.png')
    fs.writeFileSync(inputPath, samplePng)
    const b64Png = samplePng.toString('base64')

    const secrets = new Map([
      ['craftFlowApiCredentials', JSON.stringify({ geminiApiKey: 'AIzaSyFakeTestKey1234567890' })],
    ])
    const fakeOrca = {
      host: {
        async call(method, args) {
          if (method === 'secrets.get') return { value: secrets.get(args.key) }
          return {}
        },
      },
    }

    let lastUrl = ''
    const svc = createGeminiApiService({
      orca: fakeOrca,
      fetchFn: async (url) => {
        lastUrl = String(url)
        if (lastUrl.includes('gemini-nano-banana-3')) {
          return {
            ok: true,
            status: 200,
            async text() {
              return JSON.stringify({
                candidates: [
                  {
                    content: {
                      parts: [
                        { text: '["洁净背景","氛围中景","核心主体","前景高光"]' },
                        { inlineData: { mimeType: 'image/png', data: b64Png } },
                        { inlineData: { mimeType: 'image/png', data: b64Png } },
                        { inlineData: { mimeType: 'image/png', data: b64Png } },
                        { inlineData: { mimeType: 'image/png', data: b64Png } },
                      ],
                    },
                  },
                ],
              })
            },
          }
        }
        return {
          ok: true,
          status: 200,
          async text() {
            return JSON.stringify({
              candidates: [
                {
                  content: {
                    parts: [
                      {
                        text: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 450"><script>evil()</script><g id="layer-background"><rect width="800" height="450" fill="#111"/></g><g id="layer-foreground"><text id="title" x="40" y="90" font-size="48" fill="#fff">分层海报</text></g></svg>',
                      },
                    ],
                  },
                },
              ],
            })
          },
        }
      },
    })

    const stat = await svc.getStatus()
    assert.equal(stat.capabilities.aiLayerExtract, true)
    assert.equal(stat.capabilities.aiSvgLayering, true)

    const ext = await svc.runImageExtract({ imagePath: inputPath, layerCount: 4, outputDir: dir })
    assert.equal(ext.ok, true)
    assert.equal(ext.engine, 'api')
    assert.equal(ext.model, 'gemini-nano-banana-3')
    assert.equal(ext.layers.length, 4)
    assert.equal(ext.layers[0].name, '洁净背景')
    assert.equal(ext.layers[2].name, '核心主体')
    assert.equal(ext.layers[2].hasAlpha, true)
    assert.ok(ext.layers[2].transparentRatio > 0.5)

    const svgRes = await svc.runSvgLayering({ imagePath: inputPath })
    assert.equal(svgRes.ok, true)
    assert.equal(svgRes.operation, 'svg_layering')
    assert.equal(/<script/i.test(svgRes.xml), false)
    assert.equal(svgRes.nodes.length, 1)
    assert.equal(svgRes.nodes[0].text, '分层海报')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
