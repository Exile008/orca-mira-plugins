import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'
import { fileURLToPath } from 'node:url'
import { createMcpHandler, TOOLS, validateSubmitSafetyGate } from '../src/mcp-server.mjs'
import { registerWorkerHandlers } from '../src/worker.mjs'
import { BRIDGE_METHODS, createCraftFlowBridgeClient, readBridgeHandle } from '../src/bridge.mjs'

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function createMockOrca() {
  const storage = new Map()
  const panelHandlers = new Map()
  const commands = new Map()
  const events = []
  return {
    storage: {
      async get(k) { return storage.get(k) },
      async set(k, v) { storage.set(k, v) },
    },
    host: {
      async call() { return {} },
    },
    commands: {
      register(id, fn) { commands.set(id, fn) },
    },
    panels: {
      handle(name, fn) { panelHandlers.set(name, fn) },
      post(name, data) { events.push({ name, data }) },
    },
    log() {},
    _panelHandlers: panelHandlers,
    _commands: commands,
    _events: events,
  }
}

test('orca-plugin.json and package.json match Craft Flow v0.3.8 specification', () => {
  const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'orca-plugin.json'), 'utf8'))
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'))

  assert.equal(pkg.type, 'module')
  assert.equal(pkg.dependencies, undefined)
  assert.equal(manifest.manifestVersion, 2)
  assert.equal(manifest.id, 'craft-flow')
  assert.equal(manifest.version, '0.3.8')
  assert.equal(pkg.version, '0.3.8')
  assert.deepEqual(
    manifest.capabilities.map((c) => c.kind),
    ['storage:own', 'secrets:own', 'workspace:read', 'agent:read', 'notifications:show'],
  )
  assert.equal(manifest.license, 'MIT')
  assert.equal(manifest.repository, 'https://github.com/WoYun520/orca-mira-plugins')
  assert.equal(manifest.homepage, 'https://github.com/WoYun520/orca-mira-plugins')
  assert.match(manifest.name, /非官方|Unofficial/i)
  assert.match(manifest.description, /Unofficial|非官方/i)
  assert.match(manifest.contributes.panels[0].title, /Unofficial|非官方/i)
  assert.match(manifest.contributes.customEditors[0].title, /Unofficial|非官方/i)
  assert.match(manifest.contributes.newFiles[0].title, /Unofficial|非官方/i)
  assert.match(manifest.contributes.commands[0].title, /Unofficial|非官方/i)
  assert.match(manifest.contributes.statusBarItems[0].text, /Unofficial|非官方/i)
  assert.match(manifest.contributes.statusBarItems[0].tooltip, /Unofficial|非官方/i)
  assert.equal(manifest.execution, 'trusted-worker')
  assert.equal(manifest.contributes.panels[0].id, 'craft-flow-panel')
  assert.equal(manifest.contributes.panels[0].whenHidden, 'keep')
  assert.deepEqual(manifest.contributes.customEditors[0].extensions, ['.gflow'])
  assert.equal(manifest.contributes.newFiles[0].extension, '.gflow')
  assert.equal(manifest.contributes.keybindings[0].key, 'Mod+Alt+F')
  assert.equal(manifest.contributes.statusBarItems[0].id, 'craft-flow-status')
  assert.equal(manifest.contributes.mcpServers[0].name, 'craft-flow')
  assert.ok(fs.existsSync(path.join(ROOT, manifest.contributes.newFiles[0].template)))
  assert.ok(fs.existsSync(path.join(ROOT, 'LICENSE')))
  assert.ok(fs.existsSync(path.join(ROOT, 'README.md')))
})

test('panel.html uses Obsidian Atelier 4-zone Studio UI, is strictly CSP-safe, and has valid JS & RPC wiring', () => {
  const html = fs.readFileSync(path.join(ROOT, 'src', 'panel.html'), 'utf8')
  const workerSrc = fs.readFileSync(path.join(ROOT, 'src', 'worker.mjs'), 'utf8')
  assert.equal(/\son(click|change|input|load|submit)\s*=/i.test(html), false, 'no inline event handlers allowed')
  assert.equal(/<script[^>]+src=["']https?:/i.test(html), false, 'no external script tags allowed')
  assert.equal(/<link[^>]+href=["']https?:/i.test(html), false, 'no external stylesheets/fonts allowed')
  assert.equal(/\p{Extended_Pictographic}/u.test(html), false, 'no raw emoji icons in studio chrome')

  // Verify Obsidian Atelier design tokens (dark obsidian + vermilion accent + warm paper light theme)
  assert.match(html, /--cf-bg:\s*#090a0e/i)
  assert.match(html, /--cf-panel:\s*#0e1016/i)
  assert.match(html, /--cf-accent:\s*#e85432/i)
  assert.match(html, /\[data-theme="light"\]/)
  assert.match(html, /--cf-bg:\s*#f5f2ec/i)
  assert.match(html, /--cf-accent:\s*#d63e2c/i)
  assert.match(html, /--cf-checker:/)
  assert.match(html, /tabular-nums/)

  // Verify 4-zone Studio architecture (icon rail, live stage, right inspector, bottom timeline dock, audit modal)
  assert.match(html, /class="cf-rail"/)
  assert.match(html, /class="cf-stage"/)
  assert.match(html, /class="cf-inspector"/)
  assert.match(html, /class="cf-timeline-dock"/)
  assert.match(html, /id="auditModal"/)
  assert.match(html, /id="themeToggleBtn"/)
  assert.match(html, /localStorage/)

  // Verify inline script syntax, DOM ID integrity, and worker RPC parity
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/)
  assert.ok(scriptMatch, 'panel.html must contain inline script')
  assert.doesNotThrow(() => new vm.Script(scriptMatch[1], { filename: 'panel.inline.js' }))
  const idsInHtml = new Set([...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]))
  const missingIds = [...scriptMatch[1].matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]).filter((id) => !idsInHtml.has(id))
  assert.deepEqual(missingIds, [], `Missing DOM IDs referenced in script: ${missingIds.join(', ')}`)
  const workerHandlers = new Set([...workerSrc.matchAll(/orca\.panels\.handle\('([^']+)'/g)].map((m) => m[1]))
  const missingRpcs = [...scriptMatch[1].matchAll(/req(?:WithRetry|WithTimeout)?\(\s*'([^']+)'/g)].map((m) => m[1]).filter((r) => !workerHandlers.has(r))
  assert.deepEqual(missingRpcs, [], `Unknown worker RPCs called by panel.html: ${missingRpcs.join(', ')}`)

  // Verify v0.1.3 anti-rate-limit preview resilience & 12-item LRU Blob URL cache exist in panel.html
  assert.match(html, /outputs\.preparePreview/)
  assert.match(html, /rate_limited/)
  assert.match(html, /RATE_LIMIT_BACKOFF_MS\s*=\s*\[250,\s*500,\s*1000,\s*1800/)
  assert.match(html, /PREVIEW_CACHE_MAX\s*=\s*12/)
  assert.match(html, /previewToken/)
  assert.match(html, /URL\.revokeObjectURL/)
  assert.match(html, /直接用系统播放器打开/)

  function walk(dir) {
    for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, ent.name)
      if (ent.isDirectory()) walk(full)
      else if (ent.name.endsWith('.mjs') || ent.name.endsWith('.html')) {
        const txt = fs.readFileSync(full, 'utf8')
        assert.equal(/antigravity/i.test(txt), false, `Found Antigravity reference in ${full}`)
      }
    }
  }
  walk(path.join(ROOT, 'src'))
  const uiJs = fs.readFileSync(path.join(ROOT, 'src', 'engines', 'flow-mac-ui.mjs'), 'utf8')
  assert.ok(uiJs.includes('com.stablyai.orca'), 'host bundle ID must target Orca')
})

test('MCP server exposes exact 17 tools and blocks flow_submit_generation without confirmation or quoteToken', async () => {
  assert.deepEqual(
    TOOLS.map((t) => t.name),
    [
      'flow_status',
      'flow_list_accounts',
      'flow_check_quote',
      'flow_submit_generation',
      'flow_check_recovery',
      'flow_collect_item',
      'flow_list_outputs',
      'flow_music_status',
      'studio_get_project',
      'studio_manage_layers',
      'studio_extract_layers',
      'studio_edit_svg_text',
      'studio_timeline_edit',
      'studio_timeline_export',
      'studio_list_workflows',
      'studio_run_workflow',
      'studio_api_status',
    ],
  )

  let bridgeCalls = 0
  const handle = createMcpHandler({
    bridgeLoader: async () => ({
      async call(method, args) {
        bridgeCalls++
        return { ok: true, method, args }
      },
    }),
  })

  const initRes = await handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })
  assert.equal(initRes.result.serverInfo.name, 'craft-flow')
  assert.equal(initRes.result.serverInfo.version, '0.3.8')

  const listRes = await handle({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(listRes.result.tools.length, 17)
  assert.deepEqual([...BRIDGE_METHODS], TOOLS.map((t) => t.name), 'BRIDGE_METHODS must match MCP TOOLS 1:1')

  // Missing confirmed
  const noConfirm = await handle({
    jsonrpc: '2.0',
    id: 3,
    method: 'tools/call',
    params: { name: 'flow_submit_generation', arguments: { quoteToken: 'qt_1234567890123456' } },
  })
  assert.equal(noConfirm.result.isError, true)
  assert.match(noConfirm.result.content[0].text, /安全拦截/)
  assert.equal(bridgeCalls, 0)

  // confirmed: false
  const falseConfirm = await handle({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'flow_submit_generation', arguments: { quoteToken: 'qt_1234567890123456', confirmed: false } },
  })
  assert.equal(falseConfirm.result.isError, true)
  assert.equal(bridgeCalls, 0)

  // Missing quoteToken
  const noToken = await handle({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'flow_submit_generation', arguments: { confirmed: true } },
  })
  assert.equal(noToken.result.isError, true)
  assert.equal(bridgeCalls, 0)

  assert.throws(() => validateSubmitSafetyGate({ confirmed: true, quoteToken: 'short' }), /quoteToken/)
})

test('MCP -> HMAC bridge -> worker enforces 2-minute quoteToken expiry and one-time consumption', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-mcp-e2e-'))
  let fakeNow = 1_700_000_000_000
  let submitCount = 0

  const mockFlow = {
    async request(args) {
      if (args.action === 'status') {
        return {
          connected: true,
          mac: 'ready',
          linkId: 'mac-link-1',
          title: 'Demo Project',
          account: { email: 'alice@gmail.com', accountKey: 'a'.repeat(64), credits: 100 },
          images: 0,
          videos: 0,
        }
      }
      if (args.action === 'quote') {
        return {
          connected: true,
          linkId: 'mac-link-1',
          title: 'Demo Project',
          account: { email: 'alice@gmail.com', accountKey: 'a'.repeat(64), credits: 100 },
          credits: 10,
          details: 'Nano Banana 3 · 16:9',
          quoteId: 'q-1',
          expiresAt: fakeNow + 120_000,
        }
      }
      if (args.action === 'generate') {
        submitCount++
        return { tracking: true, linkId: 'mac-link-1', mode: args.mode, expires: fakeNow + 1_800_000, stage: 'queued' }
      }
      return {}
    },
  }

  const orca = createMockOrca()
  const worker = registerWorkerHandlers(orca, {
    configDir: dir,
    outputBaseDir: path.join(dir, 'outputs'),
    flow: mockFlow,
    now: () => fakeNow,
    writeMcpPointer: false,
    enableBridge: true,
  })
  await worker.bridgeReady

  try {
    const handle = await readBridgeHandle(dir)
    assert.ok(handle)
    const client = createCraftFlowBridgeClient(handle)
    const mcp = createMcpHandler({ bridgeLoader: async () => client })

    // 1. Check quote
    const qRes = await mcp({
      jsonrpc: '2.0',
      id: 10,
      method: 'tools/call',
      params: { name: 'flow_check_quote', arguments: { mode: 'image', prompt: 'sunset over ocean' } },
    })
    assert.equal(qRes.result.isError, undefined)
    const quoted = JSON.parse(qRes.result.content[0].text)
    assert.equal(quoted.credits, 10)
    assert.ok(quoted.quoteToken.startsWith('qt_'))
    assert.equal(submitCount, 0)

    // 2. Expired quoteToken must be rejected
    fakeNow += 121_000
    const expRes = await mcp({
      jsonrpc: '2.0',
      id: 11,
      method: 'tools/call',
      params: { name: 'flow_submit_generation', arguments: { quoteToken: quoted.quoteToken, confirmed: true } },
    })
    assert.equal(expRes.result.isError, true)
    assert.match(expRes.result.content[0].text, /超过 2 分钟有效期/)
    assert.equal(submitCount, 0)

    // 3. Fresh quote -> submit once succeeds -> replay fails
    const q2Res = await mcp({
      jsonrpc: '2.0',
      id: 12,
      method: 'tools/call',
      params: { name: 'flow_check_quote', arguments: { mode: 'image', prompt: 'mountain dawn' } },
    })
    const quoted2 = JSON.parse(q2Res.result.content[0].text)
    const subRes = await mcp({
      jsonrpc: '2.0',
      id: 13,
      method: 'tools/call',
      params: { name: 'flow_submit_generation', arguments: { quoteToken: quoted2.quoteToken, confirmed: true } },
    })
    assert.equal(subRes.result.isError, undefined)
    assert.equal(submitCount, 1)

    const replayRes = await mcp({
      jsonrpc: '2.0',
      id: 14,
      method: 'tools/call',
      params: { name: 'flow_submit_generation', arguments: { quoteToken: quoted2.quoteToken, confirmed: true } },
    })
    assert.equal(replayRes.result.isError, true)
    assert.match(replayRes.result.content[0].text, /无效或已被使用/)
    assert.equal(submitCount, 1)

    // 4. Studio MCP tools over HMAC bridge: project, live SVG edit, workflows list & SHA-256 script block, api status
    const projRes = await mcp({ jsonrpc: '2.0', id: 15, method: 'tools/call', params: { name: 'studio_get_project', arguments: {} } })
    assert.equal(projRes.result.isError, undefined)
    const projData = JSON.parse(projRes.result.content[0].text)
    assert.equal(projData.id, 'default')

    const svgLoadRes = await mcp({
      jsonrpc: '2.0',
      id: 16,
      method: 'tools/call',
      params: { name: 'studio_edit_svg_text', arguments: { action: 'load_template', templateId: 'x-cover-5x2' } },
    })
    assert.equal(svgLoadRes.result.isError, undefined)
    const svgEditRes = await mcp({
      jsonrpc: '2.0',
      id: 17,
      method: 'tools/call',
      params: { name: 'studio_edit_svg_text', arguments: { action: 'edit_node', id: 'headline', text: 'MCP 活字标题' } },
    })
    const svgEdited = JSON.parse(svgEditRes.result.content[0].text)
    assert.equal(svgEdited.updatedNode.text, 'MCP 活字标题')

    const wfListRes = await mcp({ jsonrpc: '2.0', id: 18, method: 'tools/call', params: { name: 'studio_list_workflows', arguments: {} } })
    const wfList = JSON.parse(wfListRes.result.content[0].text)
    assert.equal(wfList.moduleCount, 12)
    assert.equal(wfList.packCount, 8)

    // Script pack without approvedSha256 MUST be blocked and return source for audit
    const wfBlockedRes = await mcp({
      jsonrpc: '2.0',
      id: 19,
      method: 'tools/call',
      params: { name: 'studio_run_workflow', arguments: { packId: 'naked-eye-3d' } },
    })
    const wfBlocked = JSON.parse(wfBlockedRes.result.content[0].text)
    assert.equal(wfBlocked.ok, false)
    assert.equal(wfBlocked.blocked, true)
    assert.equal(wfBlocked.code, 'AUDIT_REQUIRED')
    assert.ok(wfBlocked.audit?.files?.some((f) => f.relPath === 'run.py'))

    const apiStatRes = await mcp({ jsonrpc: '2.0', id: 20, method: 'tools/call', params: { name: 'studio_api_status', arguments: {} } })
    const apiStat = JSON.parse(apiStatRes.result.content[0].text)
    assert.equal(apiStat.configured, false)

    client.close()
  } finally {
    await worker.stop()
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
