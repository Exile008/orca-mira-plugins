import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import vm from 'node:vm'

import { createProfileStore, DEFAULT_PROFILE_ID } from '../src/engines/flow-profile-store.mjs'
import {
  browserInstanceId,
  commandLineMatchesProfile,
  identifyPid,
  profileDirFor,
} from '../src/engines/process-identity.mjs'
import {
  buildChromeArgs,
  cdpClearAndInsertText,
  cdpClickPoint,
  cdpMoveMouse,
  createCdpBrowserManager,
} from '../src/engines/flow-cdp-browser.mjs'
import {
  buildClickSubmitExpression,
  buildFindSlashMenuItemExpression,
  buildLocateTileDownloadExpression,
  buildQuoteExpression,
  buildSubmitExpression,
  CHECK_ENQUEUE_EXPRESSION,
  classifyFlowPage,
  CLICK_PROJECTS_TAB_EXPRESSION,
  CREATE_PROJECT_EXPRESSION,
  createCdpFlow,
  DISMISS_CHANGELOG_EXPRESSION,
  ensureDirectSlashMode,
  extractGoogleAccountEmail,
  FIND_DOWNLOAD_MENU_ITEM_EXPRESSION,
  FIND_ORIGINAL_SIZE_OPTION_EXPRESSION,
  INSPECT_PAGE_EXPRESSION,
  INSPECT_SLASH_STATE_EXPRESSION,
  LOCATE_SUBMIT_CONTROLS_EXPRESSION,
  matchesSlashTriggerMode,
  PROMPT_INPUT_LABEL_RE,
} from '../src/engines/flow-cdp.mjs'
import { macScript } from '../src/engines/flow-mac-ui.mjs'
import { createFlowEngine } from '../src/engines/flow-engine.mjs'
import { registerWorkerHandlers } from '../src/worker.mjs'
import { accountBook } from '../src/engines/flow-account-book.mjs'
import { atomicWriteJson } from '../src/lib/fs-store.mjs'

const PROJ_URL = 'https://flow.google.com/project/11111111-2222-3333-4444-555555555555'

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
    host: { async call() { return {} } },
    commands: { register(id, fn) { commands.set(id, fn) } },
    panels: {
      handle(name, fn) { panelHandlers.set(name, fn) },
      post(name, data) { events.push({ name, data }) },
    },
    log() {},
    _panelHandlers: panelHandlers,
    _events: events,
  }
}

test('profileStore isolates profile dirs, masks emails (no plaintext), and handles CRUD cleanly', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-profiles-'))
  try {
    const store = createProfileStore(dir)
    const init = store.getState()
    assert.equal(init.engineMode, 'auto')
    assert.equal(init.activeProfileId, DEFAULT_PROFILE_ID)
    assert.equal(init.profiles.length, 1)

    // Create second profile
    const p2 = store.createProfile({ label: '副号' })
    assert.ok(p2.id.startsWith('p_'))
    assert.equal(store.getState().activeProfileId, p2.id)
    assert.ok(fs.existsSync(store.getProfileDir(p2.id)))
    assert.notEqual(store.getProfileDir(DEFAULT_PROFILE_ID), store.getProfileDir(p2.id))

    // Updating with full email MUST persist only maskedEmail + sha256 accountKey
    store.updateProfile(p2.id, {
      email: 'Creator.Two@Gmail.com',
      loggedIn: true,
      lastProjectUrl: PROJ_URL,
      lastProjectTitle: 'Cyberpunk Short',
    })
    const rawConfig = fs.readFileSync(store.paths.configFile, 'utf8')
    assert.equal(rawConfig.includes('Creator.Two@Gmail.com'), false, 'plaintext email must never be stored')
    assert.equal(rawConfig.includes('creator.two@gmail.com'), false)
    const updated = store.getProfile(p2.id)
    assert.equal(updated.maskedEmail, 'c…o@gmail.com')
    assert.equal(updated.loggedIn, true)
    assert.equal(updated.lastProjectUrl, PROJ_URL)

    // Rename & select
    store.renameProfile(p2.id, '创作副号')
    assert.equal(store.getProfile(p2.id).label, '创作副号')
    store.selectProfile(DEFAULT_PROFILE_ID)
    assert.equal(store.getState().activeProfileId, DEFAULT_PROFILE_ID)

    // Engine mode persistence across reload
    store.setEngineMode('headless')
    const reloaded = createProfileStore(dir)
    assert.equal(reloaded.getState().engineMode, 'headless')
    assert.equal(reloaded.getProfile(p2.id).maskedEmail, 'c…o@gmail.com')

    // Delete profile removes its isolated profile directory
    const p2Dir = store.getProfileDir(p2.id)
    store.deleteProfile(p2.id)
    assert.equal(fs.existsSync(p2Dir), false)
    assert.equal(store.getState().profiles.length, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('buildChromeArgs never passes --enable-automation and enforces isolated profile flags', () => {
  const loginArgs = buildChromeArgs({
    profileDir: '/tmp/profiles/default',
    cacheDir: '/tmp/cache/default',
    port: 9333,
    headless: false,
  })
  assert.equal(loginArgs.some((a) => /enable-automation/i.test(a)), false)
  assert.ok(loginArgs.includes('--user-data-dir=/tmp/profiles/default'))
  assert.ok(loginArgs.includes('--remote-debugging-port=9333'))
  assert.ok(loginArgs.includes('--no-first-run'))
  assert.ok(loginArgs.includes('--no-default-browser-check'))
  assert.equal(loginArgs.includes('--headless=new'), false)

  const headlessArgs = buildChromeArgs({
    profileDir: '/tmp/profiles/default',
    cacheDir: '/tmp/cache/default',
    port: 9334,
    headless: true,
  })
  assert.equal(headlessArgs.some((a) => /enable-automation/i.test(a)), false)
  assert.ok(headlessArgs.includes('--headless=new'))
  assert.ok(headlessArgs.includes('--user-data-dir=/tmp/profiles/default'))
})

test('stale-PID guard prevents SIGTERM on foreign/unknown PIDs and skips Browser.close on mismatched browserId', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-pid-'))
  try {
    const store = createProfileStore(dir)
    const p1Dir = profileDirFor(dir, 'default')
    const p10Dir = profileDirFor(dir, 'default10')

    // Exact whole-argument matching (prefix collision must be false)
    assert.equal(commandLineMatchesProfile(`/Chrome --user-data-dir=${p1Dir} --no-first-run`, p1Dir), true)
    assert.equal(commandLineMatchesProfile(`/Chrome --user-data-dir="${p1Dir}" --no-first-run`, p1Dir), true)
    assert.equal(commandLineMatchesProfile(`/Chrome --user-data-dir=${p10Dir} --no-first-run`, p1Dir), false)
    assert.equal(commandLineMatchesProfile('/usr/bin/python3 server.py', p1Dir), false)
    assert.equal(browserInstanceId('ws://127.0.0.1:9222/devtools/browser/abc-123-uuid'), 'abc-123-uuid')

    // identifyPid returns 'foreign', 'unknown', 'ours'
    assert.equal(
      await identifyPid(4242, [p1Dir], {
        readCommandLine: async () => ({ status: 'ok', commandLine: '/Applications/Safari.app/Contents/MacOS/Safari' }),
      }),
      'foreign',
    )
    assert.equal(
      await identifyPid(4242, [p1Dir], {
        readCommandLine: async () => ({ status: 'unknown' }),
      }),
      'unknown',
    )
    assert.equal(
      await identifyPid(4242, [p1Dir], {
        readCommandLine: async () => ({ status: 'ok', commandLine: `/Applications/Google Chrome --user-data-dir=${p1Dir}` }),
      }),
      'ours',
    )

    // Case A: foreign PID (reused by another process) -> NEVER killed, stale state cleared
    const runtimeFile = store.getRuntimeStateFile('default')
    fs.writeFileSync(
      runtimeFile,
      JSON.stringify({ pid: 99991, port: 44441, browserId: 'expected-uuid-1', profileId: 'default' }),
    )
    const killedPids = []
    const mgrForeign = createCdpBrowserManager({
      profileStore: store,
      kill: (pid) => killedPids.push(pid),
      readCommandLine: async () => ({ status: 'ok', commandLine: '/usr/bin/vim notes.txt' }),
      fetchImpl: async () => ({ ok: false }),
    })
    const resForeign = await mgrForeign.stopProfileEngine('default')
    assert.equal(resForeign.stopped, true)
    assert.equal(resForeign.identity, 'foreign')
    assert.equal(resForeign.signalled, false)
    assert.deepEqual(killedPids, [], 'MUST NEVER send SIGTERM to foreign PID')
    assert.equal(fs.existsSync(runtimeFile), false, 'stale runtime file cleaned')

    // Case B: unknown PID identity -> NEVER killed, runtime file preserved
    fs.writeFileSync(
      runtimeFile,
      JSON.stringify({ pid: 99992, port: 44442, browserId: 'expected-uuid-2', profileId: 'default' }),
    )
    const mgrUnknown = createCdpBrowserManager({
      profileStore: store,
      kill: (pid) => killedPids.push(pid),
      readCommandLine: async () => ({ status: 'unknown' }),
      fetchImpl: async () => ({ ok: false }),
    })
    const resUnknown = await mgrUnknown.stopProfileEngine('default')
    assert.equal(resUnknown.stopped, false)
    assert.equal(resUnknown.reason, 'unknown-identity')
    assert.deepEqual(killedPids, [])
    assert.equal(fs.existsSync(runtimeFile), true, 'unknown PID record must stay intact')

    // Case C: ours PID, but a different browser answers on the port (mismatched browserId) -> skip Browser.close
    let cdpCloseCalls = 0
    class FakeWs {
      constructor() {
        setTimeout(() => this.onopen?.(), 5)
      }
      send(raw) {
        const msg = JSON.parse(raw)
        if (msg.method === 'Browser.close') cdpCloseCalls++
        setTimeout(() => this.onmessage?.({ data: JSON.stringify({ id: msg.id, result: {} }) }), 5)
      }
      close() {}
    }
    const mgrMismatch = createCdpBrowserManager({
      profileStore: store,
      kill: (pid) => killedPids.push(pid),
      readCommandLine: async () => ({ status: 'ok', commandLine: `/Chrome --user-data-dir=${p1Dir}` }),
      fetchImpl: async () => ({
        ok: true,
        json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:44442/devtools/browser/DIFFERENT-UUID' }),
      }),
      WebSocketImpl: FakeWs,
    })
    const resMismatch = await mgrMismatch.stopProfileEngine('default')
    assert.equal(resMismatch.closedViaCdp, false, 'must NOT call Browser.close on mismatched browserId')
    assert.equal(cdpCloseCalls, 0)
    assert.equal(resMismatch.signalled, true, 'ours PID may be signalled')
    assert.deepEqual(killedPids, [99992])
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('classifyFlowPage and createCdpFlow map CAPTCHA/2FA to NEED_VERIFICATION and login walls to NEED_LOGIN without bypass', async () => {
  assert.equal(
    classifyFlowPage({ href: 'https://accounts.google.com/v3/signin/challenge/pwd', title: 'Sign in' }),
    'verification',
  )
  assert.equal(
    classifyFlowPage({ href: 'https://flow.google.com/', hasRecaptchaIframe: true }),
    'verification',
  )
  assert.equal(
    classifyFlowPage({ href: 'https://flow.google.com/', bodySample: '请完成人机身份验证以继续' }),
    'verification',
  )
  assert.equal(
    classifyFlowPage({ href: 'https://accounts.google.com/ServiceLogin?continue=https://flow.google.com/' }),
    'login',
  )
  assert.equal(
    classifyFlowPage({ href: PROJ_URL, isProject: true, hasPromptInput: true }),
    'ready',
  )

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-auth-'))
  try {
    const store = createProfileStore(dir)
    store.updateProfile('default', { loggedIn: true })

    let evalCount = 0
    const mockBrowser = {
      async evaluate() {
        evalCount++
        return {
          value: {
            href: 'https://accounts.google.com/v3/signin/challenge/recaptcha',
            title: 'Verify it’s you',
            hasRecaptchaIframe: true,
            bodySample: 'Verify it’s you',
          },
        }
      },
      async getRunningStatus() { return { running: true, mode: 'headless' } },
      async stopAllEngines() {},
    }

    const cdpFlow = createCdpFlow({ browser: mockBrowser, profileStore: store })
    await assert.rejects(
      () => cdpFlow.request({ action: 'status', projectId: 'p1' }),
      (err) => err.code === 'NEED_VERIFICATION' && /绝不自动绕过/.test(err.message),
    )
    // Only one read-only inspect call; zero bypass/click evaluation calls!
    assert.equal(evalCount, 1)

    // Login wall clears loggedIn flag and throws NEED_LOGIN
    mockBrowser.evaluate = async () => ({
      value: {
        href: 'https://accounts.google.com/ServiceLogin',
        title: 'Sign in - Google Accounts',
        bodySample: 'Sign in',
      },
    })
    await assert.rejects(
      () => cdpFlow.request({ action: 'status', projectId: 'p1' }),
      (err) => err.code === 'NEED_LOGIN',
    )
    assert.equal(store.getProfile('default').loggedIn, false)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('CDP download sets Browser.setDownloadBehavior(allowAndName, eventsEnabled=true) and lands directly in outputDir', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-cdp-dl-'))
  const outputDir = path.join(dir, 'CraftFlow', 'MyProject')
  try {
    const store = createProfileStore(dir)
    const runtimeFile = store.getRuntimeStateFile('default')
    fs.writeFileSync(
      runtimeFile,
      JSON.stringify({ pid: process.pid, port: 45555, browserId: 'dl-browser-uuid', profileId: 'default' }),
    )

    const cdpCalls = []
    const wsInstances = []
    class FakeDownloadWs {
      constructor(url) {
        this.url = url
        this.readyState = 0
        wsInstances.push(this)
        setTimeout(() => {
          this.readyState = 1
          this.onopen?.()
        }, 5)
      }
      send(raw) {
        const msg = JSON.parse(raw)
        cdpCalls.push({ url: this.url, method: msg.method, params: msg.params })
        setTimeout(() => {
          this.onmessage?.({ data: JSON.stringify({ id: msg.id, result: {} }) })
        }, 5)
      }
      emitEvent(method, params) {
        this.onmessage?.({ data: JSON.stringify({ method, params }) })
      }
      close() {
        this.readyState = 3
      }
    }

    const browser = createCdpBrowserManager({
      profileStore: store,
      fetchImpl: async (url) => {
        if (url.endsWith('/json/version')) {
          return { ok: true, json: async () => ({ webSocketDebuggerUrl: 'ws://127.0.0.1:45555/devtools/browser/dl-browser-uuid' }) }
        }
        return {
          ok: true,
          json: async () => [{ id: 't1', type: 'page', url: PROJ_URL, webSocketDebuggerUrl: 'ws://127.0.0.1:45555/devtools/page/t1' }],
        }
      },
      WebSocketImpl: FakeDownloadWs,
    })

    const guid = 'guid-dl-001'
    const captured = await browser.captureDownload(
      'default',
      outputDir,
      async () => {
        // Simulate Chrome downloading straight into outputDir/<guid>
        const browserWs = wsInstances.find((w) => w.url.includes('/devtools/browser/'))
        assert.ok(browserWs, 'browser-level CDP session should exist')
        fs.writeFileSync(path.join(outputDir, guid), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]))
        browserWs.emitEvent('Browser.downloadWillBegin', { guid, suggestedFilename: 'Ocean_1234abcd.png' })
        browserWs.emitEvent('Browser.downloadProgress', { guid, state: 'completed', totalBytes: 12, receivedBytes: 12 })
      },
      { timeoutMs: 5000, behavior: 'allowAndName' },
    )

    const setDlCall = cdpCalls.find((c) => c.method === 'Browser.setDownloadBehavior')
    assert.ok(setDlCall, 'Browser.setDownloadBehavior must be called')
    assert.deepEqual(setDlCall.params, {
      behavior: 'allowAndName',
      downloadPath: outputDir,
      eventsEnabled: true,
    })
    assert.equal(captured.guid, guid)
    assert.equal(captured.suggestedFilename, 'Ocean_1234abcd.png')
    assert.equal(captured.downloadedPath, path.join(outputDir, guid))
    assert.ok(fs.existsSync(captured.downloadedPath))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('dual-engine auto/headless/chrome routing, cross-engine quoteToken safety gate, MCP status/accounts, and stop()', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-dual-'))
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  let fakeNow = 1_700_000_000_000

  let chromeCalls = 0
  let headlessCalls = 0
  let headlessSubmits = 0
  let chromeSubmits = 0
  let browserStopAllCalls = 0

  const book = accountBook(stateDir, atomicWriteJson)
  book.remember('daily.user@gmail.com', PROJ_URL)

  const profileStore = createProfileStore(dir, { now: () => fakeNow })

  const mockBrowser = {
    async getRunningStatus(profileId) {
      return { running: false, mode: 'stopped', port: null, profileId }
    },
    async stopProfileEngine() {
      return { stopped: true }
    },
    async stopAllEngines() {
      browserStopAllCalls++
      return []
    },
  }

  const mockChromeFlow = {
    async request(args) {
      chromeCalls++
      if (args.action === 'status') {
        return {
          connected: true,
          mac: 'ready',
          linkId: 'mac-link-1',
          title: 'Daily Chrome Project',
          account: { email: 'd…r@gmail.com', accountKey: 'b'.repeat(64), credits: 50 },
        }
      }
      if (args.action === 'quote') {
        return {
          connected: true,
          linkId: 'mac-link-1',
          title: 'Daily Chrome Project',
          account: { email: 'd…r@gmail.com', accountKey: 'b'.repeat(64), credits: 50 },
          credits: 10,
          details: 'Nano Banana 3 · 16:9',
          quoteId: 'chrome-q-1',
          expiresAt: fakeNow + 120_000,
        }
      }
      if (args.action === 'generate') {
        chromeSubmits++
        return { tracking: true, linkId: 'mac-link-1', mode: args.mode, expires: fakeNow + 1_800_000, stage: 'queued' }
      }
      return {}
    },
  }

  const mockHeadlessFlow = {
    invalidateQuote() {},
    async request(args) {
      headlessCalls++
      const prof = profileStore.getActiveProfile()
      if (args.action === 'status') {
        return {
          connected: true,
          mac: 'ready',
          linkId: `cdp-link-${prof.id}`,
          title: `Headless Project (${prof.label})`,
          account: { email: prof.maskedEmail || 'h…1@gmail.com', accountKey: prof.accountKey || 'c'.repeat(64), credits: 200 },
        }
      }
      if (args.action === 'quote') {
        return {
          connected: true,
          linkId: `cdp-link-${prof.id}`,
          title: `Headless Project (${prof.label})`,
          account: { email: prof.maskedEmail || 'h…1@gmail.com', accountKey: prof.accountKey || 'c'.repeat(64), credits: 200 },
          credits: 20,
          details: 'Omni 1.2 Flash · 16:9 · 8s',
          quoteId: `hl-q-${prof.id}`,
          expiresAt: fakeNow + 120_000,
        }
      }
      if (args.action === 'generate') {
        headlessSubmits++
        return { tracking: true, linkId: `cdp-link-${prof.id}`, mode: args.mode, expires: fakeNow + 1_800_000, stage: 'queued' }
      }
      return {}
    },
  }

  const flowEngine = createFlowEngine({
    configDir: dir,
    stateDir,
    profileStore,
    browser: mockBrowser,
    headlessFlow: mockHeadlessFlow,
    chromeFlow: mockChromeFlow,
    now: () => fakeNow,
  })

  const orca = createMockOrca()
  const worker = registerWorkerHandlers(orca, {
    configDir: dir,
    stateDir,
    book,
    flowEngine,
    now: () => fakeNow,
    enableBridge: false,
    writeMcpPointer: false,
  })

  try {
    // 1. Default mode is `auto`, default profile NOT logged in -> routes to `chrome` (zero headless calls!)
    const st1 = await worker.dispatchBridgeMethod('flow_status', { refresh: true })
    assert.equal(st1.engine.mode, 'auto')
    assert.equal(st1.engine.activeEngine, 'chrome')
    assert.equal(st1.engine.headlessRunning, false)
    assert.equal(st1.engine.activeProfileId, 'default')
    assert.equal(Array.isArray(st1.engine.profiles), true)
    assert.equal(chromeCalls, 1)
    assert.equal(headlessCalls, 0, 'auto mode must fall back to chrome with zero headless overhead when not logged in')

    // 2. Quote on chrome, then mark profile logged in (auto -> headless) -> cross-engine quote MUST be rejected!
    const chromeQuote = await worker.dispatchBridgeMethod('flow_check_quote', { mode: 'image', prompt: 'forest sunrise' })
    assert.equal(chromeQuote.engine, 'chrome')
    profileStore.updateProfile('default', { email: 'headless.one@gmail.com', loggedIn: true })
    assert.equal(flowEngine.resolveActiveEngine(), 'headless')

    await assert.rejects(
      () => worker.dispatchBridgeMethod('flow_submit_generation', { quoteToken: chromeQuote.quoteToken, confirmed: true }),
      (err) => err.code === 'ENGINE_OR_PROFILE_CHANGED',
    )
    assert.equal(chromeSubmits, 0)
    assert.equal(headlessSubmits, 0)

    // 3. Refresh status in `auto` now routes to `headless`
    const st2 = await worker.dispatchBridgeMethod('flow_status', { refresh: true })
    assert.equal(st2.engine.activeEngine, 'headless')
    assert.equal(st2.status.engine, 'headless')
    assert.ok(headlessCalls >= 1)

    // 4. Quote on headless Profile A, then switch to Profile B -> cross-profile quote MUST be rejected!
    const hlQuote = await worker.dispatchBridgeMethod('flow_check_quote', { mode: 'video', prompt: 'ocean drone' })
    assert.equal(hlQuote.engine, 'headless')
    assert.equal(hlQuote.profileId, 'default')

    const createdP2 = profileStore.createProfile({ label: '二号机' })
    profileStore.updateProfile(createdP2.id, { email: 'headless.two@gmail.com', loggedIn: true })
    await assert.rejects(
      () => worker.dispatchBridgeMethod('flow_submit_generation', { quoteToken: hlQuote.quoteToken, confirmed: true }),
      (err) => err.code === 'ENGINE_OR_PROFILE_CHANGED',
    )
    assert.equal(headlessSubmits, 0)

    // 5. Explicit mode switching: `chrome` forces chrome even when headless profile is logged in
    await orca._panelHandlers.get('engine.setMode')({ mode: 'chrome' })
    assert.equal(flowEngine.resolveActiveEngine(), 'chrome')
    await orca._panelHandlers.get('engine.setMode')({ mode: 'headless' })
    assert.equal(flowEngine.resolveActiveEngine(), 'headless')

    // 6. flow_list_accounts summarizes BOTH headless profiles AND daily Chrome remembered accounts
    const accList = await worker.dispatchBridgeMethod('flow_list_accounts', { live: false })
    assert.equal(accList.profiles.length, 2)
    assert.equal(accList.accounts.length, 1)
    assert.equal(accList.profiles[0].source, 'headless')
    assert.equal(accList.accounts[0].source, 'chrome')
    assert.equal(accList.accounts[0].email, 'd…r@gmail.com')

    // 7. worker.stop() (invoked by deactivate()) cleanly shuts down headless Chrome engines
    await worker.stop()
    assert.equal(browserStopAllCalls, 1)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.3.2 INSPECT_PAGE_EXPRESSION and classifyFlowPage recognize new Flow home account button, Projects tab, and Start generation button', async () => {
  assert.equal(
    extractGoogleAccountEmail('Google 账号： 阿白 \n(user.demo@example.com), Google One 会员'),
    'user.demo@example.com',
  )
  assert.equal(
    extractGoogleAccountEmail('Google Account: Demo Creator (creator@example.org)'),
    'creator@example.org',
  )

  function makeEl({ tag = 'button', aria = '', title = '', text = '', href = '', role = '', disabled = false, onClick = null }) {
    return {
      tagName: tag.toUpperCase(),
      textContent: text,
      disabled,
      getAttribute(k) {
        if (k === 'aria-label') return aria || null
        if (k === 'title') return title || null
        if (k === 'href') return href || null
        if (k === 'role') return role || null
        return null
      },
      querySelector() { return null },
      click() { onClick?.() },
    }
  }

  let projectsTabClicked = false
  const accountLink = makeEl({
    tag: 'a',
    aria: 'Google 账号： 测试用户 \n(alpha.user@example.com), Google One 会员',
  })
  const startGenBtn = makeEl({ tag: 'button', text: 'arrow_forward\n开始生成' })
  const settingsBtn = makeEl({ tag: 'button', aria: '设置触发器', text: '设置触发器' })
  const projectsTab = makeEl({
    tag: 'button',
    role: 'tab',
    text: 'grid_view项目',
    onClick: () => { projectsTabClicked = true },
  })
  projectsTab.innerText = 'grid_view\n项目'
  const projectCard = {
    innerText: 'Demo Cinema Shot\nedit\ndelete',
    querySelector() { return null },
    parentElement: null,
  }
  const projectAnchor = makeEl({
    tag: 'a',
    href: '/project/11111111-2222-3333-4444-555555555555',
    aria: '打开项目',
    text: '',
  })
  projectAnchor.parentElement = projectCard

  let recaptchaIframes = [
    {
      _vis: 'hidden',
      _rect: { width: 256, height: 60 },
      getAttribute(k) { return k === 'src' ? 'https://www.google.com/recaptcha/enterprise/anchor?k=demo' : null },
      getBoundingClientRect() { return this._rect },
    },
  ]

  const fakeDocument = {
    title: 'Flow',
    body: { innerText: '快速流程\n项目\n设置触发器\n开始生成' },
    documentElement: {},
    querySelector() { return null },
    querySelectorAll(sel) {
      if (sel.includes('recaptcha')) return recaptchaIframes
      if (sel.includes('a[aria-label]')) return [accountLink, startGenBtn, settingsBtn, projectsTab]
      if (sel.includes('[role="tab"]')) return [startGenBtn, settingsBtn, projectsTab]
      if (sel.includes('a[href*="/project/"]')) return projectsTabClicked ? [projectAnchor] : []
      if (sel.startsWith('button,')) return [startGenBtn, settingsBtn, projectsTab]
      return []
    },
    createTreeWalker() {
      return { nextNode() { return null } }
    },
  }

  const sandbox = {
    location: { href: 'https://flow.google.com/?pli=1', origin: 'https://flow.google.com' },
    document: fakeDocument,
    getComputedStyle: (el) => ({ display: 'block', visibility: el?._vis || 'visible', opacity: '1' }),
    NodeFilter: { SHOW_TEXT: 4 },
    URL,
    setTimeout: (fn) => { fn(); return 0 },
  }

  const inspectedBefore = vm.runInNewContext(INSPECT_PAGE_EXPRESSION, sandbox)
  assert.equal(inspectedBefore.isHome, true)
  assert.equal(inspectedBefore.hasRecaptchaIframe, false, 'hidden background reCAPTCHA enterprise anchor must not false-positive')
  assert.equal(inspectedBefore.hasAccountBtn, true)
  assert.equal(inspectedBefore.detectedEmail, 'alpha.user@example.com')
  assert.equal(inspectedBefore.hasStartGenBtn, true)
  assert.equal(inspectedBefore.hasProjectsTab, true)
  assert.equal(inspectedBefore.hasSignInBtn, false)
  assert.equal(inspectedBefore.projects.length, 0)
  assert.equal(classifyFlowPage(inspectedBefore), 'ready')

  // A visible reCAPTCHA challenge bframe MUST still trigger verification
  recaptchaIframes = [
    {
      _vis: 'visible',
      _rect: { width: 400, height: 580 },
      getAttribute(k) { return k === 'src' ? 'https://www.google.com/recaptcha/enterprise/bframe?k=demo' : null },
      getBoundingClientRect() { return this._rect },
    },
  ]
  const inspectedChallenge = vm.runInNewContext(INSPECT_PAGE_EXPRESSION, sandbox)
  assert.equal(inspectedChallenge.hasRecaptchaIframe, true)
  assert.equal(classifyFlowPage(inspectedChallenge), 'verification')
  recaptchaIframes = []

  // Clicking Projects tab reveals project links
  const clickRes = await vm.runInNewContext(CLICK_PROJECTS_TAB_EXPRESSION, sandbox)
  assert.equal(clickRes.clicked, true)
  assert.equal(projectsTabClicked, true)

  const inspectedAfter = vm.runInNewContext(INSPECT_PAGE_EXPRESSION, sandbox)
  assert.equal(inspectedAfter.projects.length, 1)
  assert.equal(inspectedAfter.projects[0].url, PROJ_URL)
  assert.equal(inspectedAfter.projects[0].title, 'Demo Cinema Shot')

  // Verify classifyFlowPage handles positive signals vs sign-in button properly
  assert.equal(
    classifyFlowPage({
      href: 'https://flow.google.com/?pli=1',
      hasProjectsTab: true,
      hasStartGenBtn: true,
      hasSignInBtn: false,
      bodySample: '快速流程 项目 开始生成',
    }),
    'ready',
  )
  assert.equal(
    classifyFlowPage({
      href: 'https://flow.google.com/',
      hasSignInBtn: true,
      hasProjectsTab: true,
      bodySample: 'Sign in',
    }),
    'login',
  )
})

test('v0.3.2 listProjects and createProject auto-click Projects tab on new Flow home page', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-proj-tab-'))
  try {
    const store = createProfileStore(dir)
    store.updateProfile('default', { loggedIn: true })

    let onProjectsTab = false
    let currentUrl = 'https://flow.google.com/?pli=1'
    let tabClickCount = 0

    const mockBrowser = {
      async navigate(_pid, url) {
        currentUrl = url
        if (url === 'https://flow.google.com/') onProjectsTab = false
        return { url }
      },
      async evaluate(_pid, expr) {
        if (expr === CLICK_PROJECTS_TAB_EXPRESSION) {
          tabClickCount++
          onProjectsTab = true
          return { value: { clicked: true } }
        }
        if (expr === CREATE_PROJECT_EXPRESSION) {
          assert.equal(onProjectsTab, true, 'must click Projects tab before creating project')
          currentUrl = PROJ_URL
          return { value: { ok: true, url: PROJ_URL } }
        }
        if (expr === INSPECT_PAGE_EXPRESSION) {
          if (currentUrl === PROJ_URL) {
            return {
              value: {
                href: PROJ_URL,
                title: 'New Studio Project',
                h1Title: 'New Studio Project',
                isProject: true,
                isHome: false,
                hasAccountBtn: true,
                detectedEmail: 'tab.tester@example.com',
                projects: [],
                items: [],
              },
            }
          }
          return {
            value: {
              href: 'https://flow.google.com/?pli=1',
              title: 'Flow',
              isProject: false,
              isHome: true,
              hasAccountBtn: true,
              detectedEmail: 'tab.tester@example.com',
              hasProjectsTab: true,
              hasStartGenBtn: true,
              hasCreateBtn: onProjectsTab,
              projects: onProjectsTab ? [{ url: PROJ_URL, title: 'My First Flow Film' }] : [],
              items: [],
            },
          }
        }
        // READ_ACCOUNT_EXPRESSION
        return { value: { ok: true, email: 'tab.tester@example.com', credits: 180 } }
      },
    }

    const cdpFlow = createCdpFlow({
      browser: mockBrowser,
      profileStore: store,
      sleep: async () => {},
    })

    const listed = await cdpFlow.listProjects('default')
    assert.equal(tabClickCount, 1)
    assert.equal(listed.projects.length, 1)
    assert.equal(listed.projects[0].title, 'My First Flow Film')
    assert.equal(listed.account.email, 't…r@example.com')
    assert.equal(listed.account.credits, 180)
    // Plaintext email must NEVER appear in engine-config.json
    const diskCfg = fs.readFileSync(store.paths.configFile, 'utf8')
    assert.equal(diskCfg.includes('tab.tester@example.com'), false)

    const created = await cdpFlow.createProject('default')
    assert.equal(tabClickCount, 2)
    assert.equal(created.connected, true)
    assert.equal(created.url, PROJ_URL)
    assert.equal(created.title, 'New Studio Project')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.3.2 auto login watcher detects ready home page, switches to headless, opens recent project, and pushes craft-flow.engineUpdate', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-autologin-'))
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  try {
    const store = createProfileStore(dir)
    let popupMode = 'stopped' // 'stopped' | 'login' | 'headless'
    let pollStep = 0
    let onProjectsTab = false
    let currentUrl = 'https://accounts.google.com/ServiceLogin'
    let switchCount = 0

    const mockBrowser = {
      async startVisibleLogin(profileId) {
        popupMode = 'login'
        currentUrl = 'https://accounts.google.com/ServiceLogin'
        return { ok: true, mode: 'login', profileId, port: 49901, pid: 12345 }
      },
      async getRunningStatus(profileId) {
        return { running: popupMode !== 'stopped', mode: popupMode, port: popupMode === 'stopped' ? null : 49901, profileId }
      },
      async switchToHeadless(profileId, { startUrl }) {
        switchCount++
        popupMode = 'headless'
        currentUrl = startUrl || 'https://flow.google.com/'
        onProjectsTab = false
        return { ok: true, mode: 'headless', profileId, port: 49902 }
      },
      async navigate(_pid, url) {
        currentUrl = url
        return { url }
      },
      async stopProfileEngine() {
        popupMode = 'stopped'
        return { stopped: true }
      },
      async stopAllEngines() {
        popupMode = 'stopped'
        return []
      },
      async evaluate(_pid, expr) {
        if (expr === CLICK_PROJECTS_TAB_EXPRESSION) {
          onProjectsTab = true
          return { value: { clicked: true } }
        }
        if (expr === INSPECT_PAGE_EXPRESSION) {
          if (popupMode === 'login') {
            pollStep++
            if (pollStep === 1) {
              return { value: { href: 'https://accounts.google.com/ServiceLogin', title: 'Sign in', bodySample: 'Sign in' } }
            }
            // Step 2: user finished signing in on the new Flow home page
            currentUrl = 'https://flow.google.com/?pli=1'
            return {
              value: {
                href: 'https://flow.google.com/?pli=1',
                title: 'Flow',
                isHome: true,
                isProject: false,
                hasAccountBtn: true,
                detectedEmail: 'auto.login@example.com',
                hasStartGenBtn: true,
                hasProjectsTab: true,
                hasSignInBtn: false,
                projects: [],
                items: [],
              },
            }
          }
          // Headless mode
          if (currentUrl === PROJ_URL) {
            return {
              value: {
                href: PROJ_URL,
                title: 'Recent Flow Project',
                h1Title: 'Recent Flow Project',
                isHome: false,
                isProject: true,
                hasAccountBtn: true,
                detectedEmail: 'auto.login@example.com',
                projects: [],
                items: [{ title: 'Sunset_01', mode: 'image' }],
              },
            }
          }
          return {
            value: {
              href: 'https://flow.google.com/?pli=1',
              title: 'Flow',
              isHome: true,
              isProject: false,
              hasAccountBtn: true,
              detectedEmail: 'auto.login@example.com',
              hasStartGenBtn: true,
              hasProjectsTab: true,
              hasSignInBtn: false,
              projects: onProjectsTab ? [{ url: PROJ_URL, title: 'Recent Flow Project' }] : [],
              items: [],
            },
          }
        }
        // READ_ACCOUNT_EXPRESSION
        return { value: { ok: true, email: 'auto.login@example.com', credits: 420 } }
      },
    }

    const orca = createMockOrca()
    const notifications = []
    orca.host.call = async (method, payload) => {
      if (method === 'notifications.show') notifications.push(payload)
      return {}
    }

    const worker = registerWorkerHandlers(orca, {
      configDir: dir,
      stateDir,
      profileStore: store,
      browser: mockBrowser,
      sleep: async () => {},
      loginPollMs: 20,
      enableBridge: false,
      writeMcpPointer: false,
    })

    try {
      const started = await orca._panelHandlers.get('engine.startLogin')({ profileId: 'default' })
      assert.equal(started.ok, true)
      assert.equal(started.loginWatching, true)
      assert.equal(worker.flowEngine.isWatchingLogin('default'), true)

      // Wait for automatic detection + headless handoff + panel push event
      let pushEvent = null
      for (let i = 0; i < 40; i++) {
        pushEvent = orca._events.find((e) => e.name === 'craft-flow.engineUpdate' && e.data?.type === 'login_succeeded')
        if (pushEvent) break
        await new Promise((r) => setTimeout(r, 25))
      }

      assert.ok(pushEvent, 'must automatically push craft-flow.engineUpdate on login completion')
      assert.equal(switchCount, 1)
      assert.equal(popupMode, 'headless')
      assert.equal(worker.flowEngine.isWatchingLogin(), false, 'watcher timer must be cleaned up after completion')
      assert.equal(pushEvent.data.engine.activeEngine, 'headless')
      assert.equal(pushEvent.data.status.connected, true)
      assert.equal(pushEvent.data.status.url, PROJ_URL)
      assert.equal(pushEvent.data.status.title, 'Recent Flow Project')
      assert.equal(pushEvent.data.status.account.email, 'a…n@example.com')
      assert.equal(pushEvent.data.status.account.credits, 420)
      assert.equal(pushEvent.data.projects.length, 1)
      assert.equal(notifications.length, 1)

      // Disk config must have maskedEmail only (zero plaintext email)
      const savedProfile = store.getProfile('default')
      assert.equal(savedProfile.loggedIn, true)
      assert.equal(savedProfile.maskedEmail, 'a…n@example.com')
      assert.equal(fs.readFileSync(store.paths.configFile, 'utf8').includes('auto.login@example.com'), false)
    } finally {
      await worker.stop()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})


test('v0.3.2 manual popup close triggers headless cookie verification (both logged-in takeover and unlogged cleanup)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-manual-close-'))
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  try {
    const store = createProfileStore(dir)
    let mode = 'stopped'
    let cookieLoggedIn = true
    let onProjectsTab = false
    let currentUrl = 'https://flow.google.com/'
    let stopCalls = 0

    const mockBrowser = {
      async startVisibleLogin(profileId) {
        mode = 'login'
        return { ok: true, mode: 'login', profileId, port: 49911, pid: 22222 }
      },
      async getRunningStatus(profileId) {
        return { running: mode !== 'stopped', mode, port: mode === 'stopped' ? null : 49911, profileId }
      },
      async switchToHeadless(profileId, { startUrl }) {
        mode = 'headless'
        currentUrl = startUrl || 'https://flow.google.com/'
        onProjectsTab = false
        return { ok: true, mode: 'headless', profileId, port: 49912 }
      },
      async navigate(_pid, url) {
        currentUrl = url
        return { url }
      },
      async stopProfileEngine() {
        stopCalls++
        mode = 'stopped'
        return { stopped: true }
      },
      async stopAllEngines() {
        mode = 'stopped'
        return []
      },
      async evaluate(_pid, expr) {
        if (mode === 'stopped') throw new Error('browser not running')
        if (expr === CLICK_PROJECTS_TAB_EXPRESSION) {
          onProjectsTab = true
          return { value: { clicked: true } }
        }
        if (expr === INSPECT_PAGE_EXPRESSION) {
          if (!cookieLoggedIn) {
            return { value: { href: 'https://accounts.google.com/ServiceLogin', title: 'Sign in', bodySample: 'Sign in' } }
          }
          if (currentUrl === PROJ_URL) {
            return {
              value: {
                href: PROJ_URL,
                title: 'Cookie Restored Project',
                h1Title: 'Cookie Restored Project',
                isHome: false,
                isProject: true,
                hasAccountBtn: true,
                detectedEmail: 'closed.popup@example.com',
                projects: [],
                items: [],
              },
            }
          }
          return {
            value: {
              href: 'https://flow.google.com/?pli=1',
              title: 'Flow',
              isHome: true,
              isProject: false,
              hasAccountBtn: true,
              detectedEmail: 'closed.popup@example.com',
              hasProjectsTab: true,
              projects: onProjectsTab ? [{ url: PROJ_URL, title: 'Cookie Restored Project' }] : [],
              items: [],
            },
          }
        }
        return { value: { ok: cookieLoggedIn, email: cookieLoggedIn ? 'closed.popup@example.com' : '', credits: 95 } }
      },
    }

    const orca = createMockOrca()
    const worker = registerWorkerHandlers(orca, {
      configDir: dir,
      stateDir,
      profileStore: store,
      browser: mockBrowser,
      sleep: async () => {},
      loginPollMs: 20,
      enableBridge: false,
      writeMcpPointer: false,
    })

    try {
      // Case A: user logs in and manually closes popup -> watcher detects closed -> headless verifies cookies -> takes over!
      await orca._panelHandlers.get('engine.startLogin')({ profileId: 'default' })
      mode = 'stopped' // simulate user manually closing the Chrome popup window

      let okEvent = null
      for (let i = 0; i < 40; i++) {
        okEvent = orca._events.find((e) => e.name === 'craft-flow.engineUpdate' && e.data?.type === 'login_succeeded')
        if (okEvent) break
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.ok(okEvent, 'closing popup after login should still auto-verify in headless and succeed')
      assert.equal(okEvent.data.status.title, 'Cookie Restored Project')
      assert.equal(okEvent.data.status.account.email, 'c…p@example.com')
      assert.equal(store.getProfile('default').loggedIn, true)

      // Case B: user opens popup and closes it WITHOUT logging in -> headless detects login wall, stops temp browser, emits login_cancelled
      cookieLoggedIn = false
      store.updateProfile('default', { loggedIn: false })
      orca._events.length = 0
      stopCalls = 0

      await orca._panelHandlers.get('engine.startLogin')({ profileId: 'default' })
      mode = 'stopped' // user closed popup without signing in

      let cancelEvent = null
      for (let i = 0; i < 40; i++) {
        cancelEvent = orca._events.find((e) => e.name === 'craft-flow.engineUpdate' && e.data?.type === 'login_cancelled')
        if (cancelEvent) break
        await new Promise((r) => setTimeout(r, 25))
      }
      assert.ok(cancelEvent, 'closing popup without logging in should emit login_cancelled')
      assert.ok(stopCalls >= 1, 'temporary unlogged headless browser must be stopped cleanly')
      assert.equal(mode, 'stopped')
      assert.equal(worker.flowEngine.isWatchingLogin(), false)
    } finally {
      await worker.stop()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})


test('v0.3.3 buildQuoteExpression parses "0 个点数"/"20 个点数", handles "image\\n图片"/"videocam\\n视频" radios & model dropdown', async () => {
  function makeMockNode({
    tag = 'button',
    role = '',
    aria = '',
    title = '',
    text = '',
    innerText = '',
    checked = false,
    childNodes = [],
    onClick = null,
  }) {
    const node = {
      nodeType: 1,
      tagName: tag.toUpperCase(),
      textContent: text,
      innerText: innerText || text,
      childNodes,
      checked,
      _checked: checked,
      getAttribute(k) {
        if (k === 'aria-label') return aria || null
        if (k === 'title') return title || null
        if (k === 'role') return role || null
        if (k === 'aria-checked') return role === 'radio' ? (this._checked ? 'true' : 'false') : null
        return null
      },
      click() {
        onClick?.(this)
      },
    }
    return node
  }

  function makeIconSpan(iconWord) {
    return {
      nodeType: 1,
      tagName: 'MAT-ICON',
      className: 'mat-icon google-symbols',
      childNodes: [{ nodeType: 3, nodeValue: iconWord }],
      getAttribute(k) { return k === 'aria-hidden' ? 'true' : null },
    }
  }

  function runQuoteScenario({ mode, creditText, useDomIconChildren }) {
    let popoverOpen = false
    let modelMenuOpen = false
    let selectedMode = 'image'
    let selectedCount = 'x2'
    let selectedModel = mode === 'video' ? 'Omni 1.2 Flash' : 'Nano Banana 3'

    const promptEl = makeMockNode({ tag: 'div', role: 'textbox', aria: '您希望创作什么？', text: '' })
    const triggerBtn = makeMockNode({
      tag: 'button',
      aria: '设置触发器',
      text: '🍌 Nano Banana 3 crop_16_9 x2',
      onClick: () => { popoverOpen = !popoverOpen },
    })
    const imgRadio = makeMockNode({
      tag: 'button',
      role: 'radio',
      text: 'image图片',
      innerText: 'image\n图片',
      checked: selectedMode === 'image',
      childNodes: useDomIconChildren
        ? [makeIconSpan('image'), { nodeType: 1, tagName: 'SPAN', className: 'toggle-text', childNodes: [{ nodeType: 3, nodeValue: '图片' }], getAttribute() { return null } }]
        : [],
      onClick: () => {
        selectedMode = 'image'
        imgRadio._checked = true
        imgRadio.checked = true
        vidRadio._checked = false
        vidRadio.checked = false
      },
    })
    const vidRadio = makeMockNode({
      tag: 'button',
      role: 'radio',
      text: 'videocam视频',
      innerText: 'videocam\n视频',
      checked: selectedMode === 'video',
      childNodes: useDomIconChildren
        ? [makeIconSpan('videocam'), { nodeType: 1, tagName: 'SPAN', className: 'toggle-text', childNodes: [{ nodeType: 3, nodeValue: '视频' }], getAttribute() { return null } }]
        : [],
      onClick: () => {
        selectedMode = 'video'
        vidRadio._checked = true
        vidRadio.checked = true
        imgRadio._checked = false
        imgRadio.checked = false
      },
    })
    const resRadio = makeMockNode({ tag: 'button', role: 'radio', text: '2K', checked: true })
    const x1Radio = makeMockNode({
      tag: 'button',
      role: 'radio',
      text: 'x1',
      checked: false,
      onClick: () => {
        selectedCount = 'x1'
        x1Radio._checked = true
        x1Radio.checked = true
        x2Radio._checked = false
        x2Radio.checked = false
      },
    })
    const x2Radio = makeMockNode({ tag: 'button', role: 'radio', text: 'x2', checked: true })
    const aspectBtn = makeMockNode({ tag: 'button', aria: '宽高比：16:9', text: '16:9\narrow_drop_down' })
    const modelBtn = makeMockNode({
      tag: 'button',
      aria: '选择模型系列',
      text: `🍌 ${selectedModel}\narrow_drop_down`,
      onClick: () => { modelMenuOpen = !modelMenuOpen },
    })
    const menuItems = [
      makeMockNode({
        tag: 'button',
        role: 'menuitem',
        text: '🍌 Nano Banana Pro 将于 12月22日停用',
        innerText: '🍌 Nano Banana Pro\n将于 12月22日停用',
        onClick: () => { selectedModel = 'Nano Banana Pro'; modelMenuOpen = false },
      }),
      makeMockNode({
        tag: 'button',
        role: 'menuitem',
        text: '🍌 Nano Banana 3',
        onClick: () => { selectedModel = 'Nano Banana 3'; modelMenuOpen = false },
      }),
      makeMockNode({
        tag: 'button',
        role: 'menuitem',
        text: '🍌 Omni 1.2 Flash',
        onClick: () => { selectedModel = 'Omni 1.2 Flash'; modelMenuOpen = false },
      }),
    ]
    const quoteLink = makeMockNode({ tag: 'a', text: creditText })

    const fakeDoc = {
      dispatchEvent() {},
      querySelectorAll(sel) {
        if (sel.includes('textarea')) return [promptEl]
        if (sel.includes('[role="menuitem"]')) return modelMenuOpen ? menuItems : []
        if (sel.includes('[role="radio"]')) return popoverOpen ? [imgRadio, vidRadio, resRadio, x1Radio, x2Radio] : []
        if (sel.includes('[aria-haspopup]')) return popoverOpen ? [modelBtn] : []
        if (sel.includes('[role="combobox"]')) return popoverOpen ? [aspectBtn, modelBtn] : []
        if (sel.includes('[role="link"]')) return popoverOpen ? [quoteLink] : []
        if (sel.includes('button')) return popoverOpen ? [triggerBtn, imgRadio, vidRadio, resRadio, x1Radio, x2Radio, aspectBtn, modelBtn] : [triggerBtn]
        return []
      },
    }

    const sandbox = {
      document: fakeDoc,
      KeyboardEvent: class KeyboardEvent { constructor(t, opts) { this.type = t; this.opts = opts } },
      setTimeout: (fn) => { fn(); return 0 },
    }

    return vm.runInNewContext(buildQuoteExpression(mode), sandbox).then((res) => ({
      res,
      selectedMode,
      selectedCount,
      selectedModel,
      popoverOpen,
    }))
  }

  // Case 1: Image mode with "0 个点数" (Google AI Ultra) and plain textContent "image\n图片"
  const imgRes = await runQuoteScenario({ mode: 'image', creditText: '0 个点数', useDomIconChildren: false })
  assert.equal(imgRes.res.ok, true)
  assert.equal(imgRes.res.credits, 0)
  assert.equal(imgRes.res.details, 'Nano Banana 3 · 2K · 16:9')
  assert.equal(imgRes.selectedMode, 'image')
  assert.equal(imgRes.selectedCount, 'x1')
  assert.equal(imgRes.selectedModel, 'Nano Banana 3')
  assert.equal(imgRes.popoverOpen, false, 'settings popover must be closed in finally')

  // Case 2: Video mode with "20 个点数" and real <mat-icon aria-hidden="true">videocam</mat-icon> children
  const vidRes = await runQuoteScenario({ mode: 'video', creditText: '20 个点数', useDomIconChildren: true })
  assert.equal(vidRes.res.ok, true)
  assert.equal(vidRes.res.credits, 20)
  assert.equal(vidRes.res.details, 'Omni 1.2 Flash · 2K · 16:9')
  assert.equal(vidRes.selectedMode, 'video')
  assert.equal(vidRes.selectedCount, 'x1')
  assert.equal(vidRes.selectedModel, 'Omni 1.2 Flash')
  assert.equal(vidRes.popoverOpen, false)

  // Case 3: English "100 credits" and Chinese "10 积分"
  const enRes = await runQuoteScenario({ mode: 'image', creditText: '100 credits', useDomIconChildren: true })
  assert.equal(enRes.res.ok, true)
  assert.equal(enRes.res.credits, 100)
  const zhRes = await runQuoteScenario({ mode: 'image', creditText: '10 积分', useDomIconChildren: false })
  assert.equal(zhRes.res.ok, true)
  assert.equal(zhRes.res.credits, 10)
})

test('v0.3.3 INSPECT_PAGE_EXPRESSION filters "folder" and Material Icon tokens from project card titles', () => {
  const PROJ_1 = 'https://flow.google.com/project/11111111-2222-3333-4444-555555555555'
  const PROJ_2 = 'https://flow.google.com/project/22222222-3333-4444-5555-666666666666'

  // Project 1: anchor directly contains <mat-icon>folder</mat-icon> + real title span
  const a1 = {
    nodeType: 1,
    tagName: 'A',
    textContent: 'folder12月 16 - 00:14',
    innerText: 'folder\n12月 16 - 00:14',
    childNodes: [
      {
        nodeType: 1,
        tagName: 'MAT-ICON',
        className: 'mat-icon google-symbols',
        childNodes: [{ nodeType: 3, nodeValue: 'folder' }],
        getAttribute(k) { return k === 'aria-hidden' ? 'true' : null },
      },
      {
        nodeType: 1,
        tagName: 'SPAN',
        className: 'project-title',
        childNodes: [{ nodeType: 3, nodeValue: '12月 16 - 00:14' }],
        getAttribute() { return null },
      },
    ],
    getAttribute(k) { return k === 'href' ? PROJ_1 : null },
    querySelector() { return null },
    parentElement: null,
  }

  // Project 2: anchor ONLY contains "folder" icon text (no childNodes), real title lives in parent card
  const parentCard2 = {
    nodeType: 1,
    tagName: 'DIV',
    innerText: 'folder\nmore_vert\n12月 05 - 00:26\n2026年12月5日',
    querySelector() { return null },
    parentElement: null,
  }
  const a2 = {
    nodeType: 1,
    tagName: 'A',
    textContent: 'folder',
    innerText: 'folder',
    getAttribute(k) { return k === 'href' ? PROJ_2 : k === 'aria-label' ? '打开项目' : null },
    querySelector() { return null },
    parentElement: parentCard2,
  }

  const fakeDocument = {
    title: 'Flow',
    body: { innerText: '项目\n12月 16 - 00:14\n12月 05 - 00:26' },
    documentElement: {},
    querySelector() { return null },
    querySelectorAll(sel) {
      if (sel.includes('a[href*="/project/"]')) return [a1, a2]
      return []
    },
    createTreeWalker() { return { nextNode() { return null } } },
  }

  const inspected = vm.runInNewContext(INSPECT_PAGE_EXPRESSION, {
    location: { href: 'https://flow.google.com/?pli=1', origin: 'https://flow.google.com' },
    document: fakeDocument,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    NodeFilter: { SHOW_TEXT: 4 },
    URL,
  })

  assert.equal(inspected.projects.length, 2)
  assert.equal(inspected.projects[0].title, '12月 16 - 00:14')
  assert.equal(inspected.projects[1].title, '12月 05 - 00:26')
  assert.equal(inspected.projects.some((p) => p.title === 'folder'), false)

  // On a project page, the sidebar nav link `<a href="/project/...">folder 库</a>` MUST NOT be returned in projects[]
  const navLibLink = {
    nodeType: 1,
    tagName: 'A',
    textContent: 'folder库',
    innerText: 'folder\n库',
    getAttribute(k) { return k === 'href' ? PROJ_1 : null },
    querySelector() { return null },
    parentElement: null,
  }
  const inspectedOnProject = vm.runInNewContext(INSPECT_PAGE_EXPRESSION, {
    location: { href: PROJ_1, origin: 'https://flow.google.com' },
    document: {
      title: '12月 16 - 00:14',
      body: { innerText: '库\n您希望创作什么？' },
      documentElement: {},
      querySelector() { return null },
      querySelectorAll(sel) {
        if (sel.includes('a[href*="/project/"]')) return [navLibLink]
        if (sel.includes('h1')) return [{ textContent: '12月 16 - 00:14', getAttribute() { return null } }]
        return []
      },
      createTreeWalker() { return { nextNode() { return null } } },
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    NodeFilter: { SHOW_TEXT: 4 },
    URL,
  })
  assert.equal(inspectedOnProject.isProject, true)
  assert.equal(inspectedOnProject.isHome, false)
  assert.deepEqual(Array.from(inspectedOnProject.projects), [])
  assert.equal(inspectedOnProject.h1Title, '12月 16 - 00:14')
})

test('v0.3.3 buildSubmitExpression handles ProseMirror contenteditable via execCommand and falls back to CDP Input.insertText', async () => {
  // Case A: execCommand('insertText') succeeds directly on ProseMirror contenteditable DIV
  let submitClicked = false
  let focused = false
  const execCalls = []
  const submitBtn = {
    tagName: 'BUTTON',
    disabled: true,
    textContent: 'arrow_forward',
    getAttribute(k) { return k === 'aria-label' ? '开始生成' : null },
    click() { submitClicked = true },
  }
  const proseMirrorEl = {
    tagName: 'DIV',
    isContentEditable: true,
    textContent: '',
    innerText: '',
    getAttribute(k) {
      if (k === 'aria-label') return '您希望创作什么？'
      if (k === 'contenteditable') return 'true'
      return null
    },
    focus() { focused = true },
    dispatchEvent() {},
  }

  const sandboxDirect = {
    window: { getSelection: () => null },
    document: {
      execCommand(cmd, _ui, val) {
        execCalls.push([cmd, val])
        if (cmd === 'insertText') {
          // Simulate ProseMirror splitting lines into paragraphs (textContent joins without \n)
          proseMirrorEl.innerText = val
          proseMirrorEl.textContent = String(val).replace(/\n/g, '')
          submitBtn.disabled = false
          return true
        }
        return true
      },
      querySelectorAll(sel) {
        if (sel.includes('textarea')) return [proseMirrorEl]
        if (sel.includes('button')) return [submitBtn]
        return []
      },
    },
    Event: class Event {},
    InputEvent: class InputEvent {},
    setTimeout: (fn) => { fn(); return 0 },
  }

  const resDirect = await vm.runInNewContext(buildSubmitExpression('第一行提示词\n第二行提示词'), sandboxDirect)
  assert.equal(resDirect.submitted, true)
  assert.equal(focused, true)
  assert.equal(submitClicked, true)
  assert.ok(execCalls.some(([cmd]) => cmd === 'insertText'))

  // Case B: execCommand is a no-op -> returns { needCdpInsert: true }, then buildClickSubmitExpression succeeds after CDP Input.insertText
  const proseMirrorFallback = {
    tagName: 'DIV',
    isContentEditable: true,
    textContent: '',
    innerText: '',
    getAttribute(k) {
      if (k === 'aria-label') return '您希望创作什么？'
      if (k === 'contenteditable') return 'true'
      return null
    },
    focus() {},
    dispatchEvent() {},
  }
  let fallbackClicked = false
  const fallbackBtn = {
    tagName: 'BUTTON',
    disabled: true,
    textContent: 'arrow_forward',
    getAttribute(k) { return k === 'aria-label' ? '开始生成' : null },
    click() { fallbackClicked = true },
  }
  const sandboxFallback = {
    window: { getSelection: () => null },
    document: {
      execCommand() { return false },
      querySelectorAll(sel) {
        if (sel.includes('textarea')) return [proseMirrorFallback]
        if (sel.includes('button')) return [fallbackBtn]
        return []
      },
    },
    Event: class Event {},
    InputEvent: class InputEvent {},
    setTimeout: (fn) => { fn(); return 0 },
  }
  const step1 = await vm.runInNewContext(buildSubmitExpression('一杯热拿铁'), sandboxFallback)
  assert.equal(step1.needCdpInsert, true)
  assert.equal(fallbackClicked, false)

  // Simulate CDP Input.insertText populating ProseMirror and enabling submit
  proseMirrorFallback.innerText = '一杯热拿铁'
  proseMirrorFallback.textContent = '一杯热拿铁'
  fallbackBtn.disabled = false
  const step2 = await vm.runInNewContext(buildClickSubmitExpression('一杯热拿铁'), sandboxFallback)
  assert.equal(step2.submitted, true)
  assert.equal(fallbackClicked, true)
})

test('v0.3.4 dormant headless profile (loggedIn=true, headlessRunning=false, lastProjectUrl set) auto-wakes on checkQuote, refresh, and recovery without false "尚未就绪"', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-wake-quote-'))
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  try {
    const store = createProfileStore(dir)
    store.updateProfile('default', {
      email: 'wake.tester@gmail.com',
      loggedIn: true,
      lastProjectUrl: PROJ_URL,
      lastProjectTitle: '12月 16 - 00:14',
    })

    // Simulate freshly restarted / idle-reclaimed dormant headless engine (NOT running yet!)
    let running = false
    let currentUrl = ''
    let spawnCount = 0
    const navigatedUrls = []

    const mockBrowser = {
      async getRunningStatus(profileId) {
        return { running, mode: running ? 'headless' : 'stopped', port: running ? 49921 : null, profileId }
      },
      async navigate(_pid, url) {
        if (!running) {
          running = true
          spawnCount++
        }
        currentUrl = url
        navigatedUrls.push(url)
        return { url }
      },
      async stopProfileEngine() {
        running = false
        currentUrl = ''
        return { stopped: true }
      },
      async stopAllEngines() {
        running = false
        currentUrl = ''
        return []
      },
      async evaluate(_pid, expr, opts = {}) {
        if (!running) {
          if (opts.allowSpawn === false) throw new Error('后台静默浏览器未运行。')
          running = true
          spawnCount++
          currentUrl = opts.startUrl || 'https://flow.google.com/'
        }
        if (expr === INSPECT_PAGE_EXPRESSION) {
          const onProject = currentUrl === PROJ_URL
          return {
            value: {
              href: currentUrl,
              title: onProject ? '12月 16 - 00:14' : 'Flow',
              h1Title: onProject ? '12月 16 - 00:14' : '',
              isProject: onProject,
              isHome: !onProject,
              hasAccountBtn: true,
              detectedEmail: 'wake.tester@gmail.com',
              hasPromptInput: onProject,
              hasProjectsTab: !onProject,
              projects: !onProject ? [{ url: PROJ_URL, title: '12月 16 - 00:14' }] : [],
              items: [],
              pending: 0,
            },
          }
        }
        // Quote expression
        if (String(expr).includes('Settings trigger') || String(expr).includes('生成设置')) {
          return {
            value: {
              ok: true,
              credits: 0,
              details: 'Nano Banana 3 · 2K · 中 · 16:9',
              settings: ['2K', '中', '16:9'],
            },
          }
        }
        // READ_ACCOUNT_EXPRESSION
        return { value: { ok: true, email: 'wake.tester@gmail.com', credits: 9692 } }
      },
    }

    const orca = createMockOrca()
    const statusBarUpdates = []
    orca.host.call = async (method, payload) => {
      if (method === 'statusBar.update') statusBarUpdates.push(payload)
      return {}
    }

    const worker = registerWorkerHandlers(orca, {
      configDir: dir,
      stateDir,
      profileStore: store,
      browser: mockBrowser,
      sleep: async () => {},
      enableBridge: false,
      writeMcpPointer: false,
    })

    try {
      // Pre-condition: dormant state right after plugin restart (connected=false, headlessRunning=false)
      assert.equal(running, false)
      assert.equal(worker.flowEngine.resolveActiveEngine(), 'headless')

      // 1. Directly invoke MCP flow_check_quote from dormant state -> MUST auto-wake, open lastProjectUrl, and quote!
      const q1 = await worker.dispatchBridgeMethod('flow_check_quote', {
        mode: 'image',
        prompt: '测试休眠秒启查价',
      })
      assert.equal(running, true, 'headless Chrome must be woken up automatically')
      assert.equal(spawnCount, 1)
      assert.equal(currentUrl, PROJ_URL, 'must open remembered lastProjectUrl')
      assert.equal(q1.credits, 0)
      assert.equal(q1.details, 'Nano Banana 3 · 2K · 中 · 16:9')
      assert.ok(q1.quoteToken.startsWith('qt_'))
      assert.equal(q1.accountEmail, 'w…r@gmail.com')
      assert.equal(q1.accountCredits, 9692)
      assert.equal(q1.projectTitle, '12月 16 - 00:14')

      // Status bar & panel push events should reflect woken running state + live credits
      const enginePush = orca._events.find((e) => e.name === 'craft-flow.engineUpdate' && e.data?.type === 'headless_ready')
      assert.ok(enginePush, 'panel must receive craft-flow.engineUpdate after auto-wake')
      assert.equal(enginePush.data.engine.headlessRunning, true)
      assert.equal(enginePush.data.status.connected, true)
      assert.equal(enginePush.data.status.account.credits, 9692)
      const statePush = orca._events.find((e) => e.name === 'flow.stateChanged' && e.data?.engine?.headlessRunning === true)
      assert.ok(statePush, 'flow.stateChanged must carry refreshed engine state')
      assert.ok(statusBarUpdates.some((u) => String(u.text).includes('9692')), 'status bar must update with live credits')

      // 2. Simulate 10-min idle reclaim (engine.reclaim) + an active pending recovery receipt on disk
      await orca._panelHandlers.get('engine.reclaim')({})
      assert.equal(running, false)

      const recFile = path.join(stateDir, 'profiles', 'default', 'flow-pending.json')
      fs.mkdirSync(path.dirname(recFile), { recursive: true, mode: 0o700 })
      fs.writeFileSync(
        recFile,
        JSON.stringify({
          id: 'cdp-11111111-2222-3333-4444-555555555555',
          url: PROJ_URL,
          mode: 'image',
          projectHash: 'a'.repeat(64),
          titleHash: 'b'.repeat(64),
          beforeHashes: [],
          expires: Date.now() + 20 * 60_000,
          uncertain: false,
          tracking: true,
        }),
        { mode: 0o600 },
      )

      // Panel flow.checkQuote from reclaimed state (even with recovery receipt!) MUST still wake & return quote + engineState
      const q2 = await orca._panelHandlers.get('flow.checkQuote')({
        mode: 'image',
        prompt: '回收后再次查价',
      })
      assert.equal(running, true)
      assert.equal(q2.credits, 0)
      assert.ok(q2.quoteToken.startsWith('qt_'))
      assert.equal(q2.engineState.headlessRunning, true)
      assert.equal(q2.status.connected, true)
      assert.equal(q2.status.account.credits, 9692)
      assert.ok(q2.status.recovery, 'recovery metadata must remain intact while connected')

      // 3. Reclaim again and test Refresh (flow_status refresh=true) & checkRecovery auto-wake from dormancy
      await orca._panelHandlers.get('engine.reclaim')({})
      assert.equal(running, false)
      const stRefreshed = await worker.dispatchBridgeMethod('flow_status', { refresh: true })
      assert.equal(running, true)
      assert.equal(stRefreshed.engine.headlessRunning, true)
      assert.equal(stRefreshed.status.connected, true)
      assert.equal(stRefreshed.status.account.credits, 9692)

      await orca._panelHandlers.get('engine.reclaim')({})
      assert.equal(running, false)
      const recCheck = await worker.dispatchBridgeMethod('flow_check_recovery', { mode: 'auto' })
      assert.equal(running, true)
      assert.equal(recCheck.hasRecovery, true)
      assert.equal(recCheck.kind, 'tracking')
      assert.equal(recCheck.engine.headlessRunning, true)
    } finally {
      await worker.stop()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})


test('v0.3.4 dormant headless profile with empty lastProjectUrl discovers projects and opens first project (or hints + 新建项目 if empty)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-wake-noproj-'))
  const stateDir = path.join(dir, 'state')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  try {
    const store = createProfileStore(dir)
    store.updateProfile('default', {
      email: 'discover.user@gmail.com',
      loggedIn: true,
      lastProjectUrl: '',
      lastProjectTitle: '',
    })

    let running = false
    let currentUrl = ''
    let onProjectsTab = false
    let availableProjects = [{ url: PROJ_URL, title: 'Auto Discovered Project' }]

    const mockBrowser = {
      async getRunningStatus(profileId) {
        return { running, mode: running ? 'headless' : 'stopped', port: running ? 49922 : null, profileId }
      },
      async navigate(_pid, url) {
        running = true
        currentUrl = url
        if (url === 'https://flow.google.com/') onProjectsTab = false
        return { url }
      },
      async stopProfileEngine() {
        running = false
        currentUrl = ''
        return { stopped: true }
      },
      async stopAllEngines() {
        running = false
        currentUrl = ''
        return []
      },
      async evaluate(_pid, expr, opts = {}) {
        if (!running) {
          running = true
          currentUrl = opts.startUrl || 'https://flow.google.com/'
        }
        if (expr === CLICK_PROJECTS_TAB_EXPRESSION) {
          onProjectsTab = true
          return { value: { clicked: true } }
        }
        if (expr === INSPECT_PAGE_EXPRESSION) {
          const onProject = currentUrl === PROJ_URL
          return {
            value: {
              href: currentUrl,
              title: onProject ? 'Auto Discovered Project' : 'Flow',
              h1Title: onProject ? 'Auto Discovered Project' : '',
              isProject: onProject,
              isHome: !onProject,
              hasAccountBtn: true,
              detectedEmail: 'discover.user@gmail.com',
              hasPromptInput: onProject,
              hasProjectsTab: !onProject,
              hasCreateBtn: !onProject && onProjectsTab,
              projects: !onProject && onProjectsTab ? availableProjects : [],
              items: [],
              pending: 0,
            },
          }
        }
        if (String(expr).includes('Settings trigger') || String(expr).includes('生成设置')) {
          return { value: { ok: true, credits: 20, details: 'Omni 1.2 Flash · 16:9', settings: ['16:9'] } }
        }
        return { value: { ok: true, email: 'discover.user@gmail.com', credits: 300 } }
      },
    }

    const orca = createMockOrca()
    const worker = registerWorkerHandlers(orca, {
      configDir: dir,
      stateDir,
      profileStore: store,
      browser: mockBrowser,
      sleep: async () => {},
      enableBridge: false,
      writeMcpPointer: false,
    })

    try {
      // Case A: lastProjectUrl is empty -> auto-discovers projects via listProjects/Projects tab and opens first project!
      const q = await worker.dispatchBridgeMethod('flow_check_quote', { mode: 'video', prompt: '自动发现首个项目查价' })
      assert.equal(q.credits, 20)
      assert.equal(q.projectTitle, 'Auto Discovered Project')
      assert.equal(store.getProfile('default').lastProjectUrl, PROJ_URL)

      // Case B: truly zero projects -> throws clear NO_PROJECT message guiding to "+ 新建项目"
      availableProjects = []
      store.updateProfile('default', { lastProjectUrl: '', lastProjectTitle: '' })
      await orca._panelHandlers.get('engine.reclaim')({})
      await assert.rejects(
        () => worker.dispatchBridgeMethod('flow_check_quote', { mode: 'image', prompt: '空账号查价' }),
        (err) => err.code === 'NO_PROJECT' && /\+ 新建项目/.test(err.message),
      )
    } finally {
      await worker.stop()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.3.5 INSPECT_PAGE_EXPRESSION and flow-mac-ui recognize "已加入队列" and FLOW-GRID-TILE-CONTAINER with Chinese commas', () => {
  // 1. flow-mac-ui JXA script includes 已加入队列
  assert.match(macScript, /已加入队列/)

  // 2. INSPECT_PAGE_EXPRESSION recognizes 已加入队列 + FLOW-GRID-TILE-CONTAINER (depth=5)
  const tileContainer = {
    tagName: 'FLOW-GRID-TILE-CONTAINER',
    getAttribute(k) {
      if (k === 'role') return 'group'
      if (k === 'aria-label') return '一只坐在窗台的橘猫，温暖午后阳光，胶片质感'
      return null
    },
    parentElement: null,
  }
  const d4 = { tagName: 'DIV', getAttribute: () => null, parentElement: tileContainer }
  const d3 = { tagName: 'DIV', getAttribute: () => null, parentElement: d4 }
  const d2 = { tagName: 'DIV', getAttribute: () => null, parentElement: d3 }
  const d1 = { tagName: 'DIV', getAttribute: () => null, parentElement: d2 }
  const imgEl = {
    tagName: 'IMG',
    getAttribute(k) {
      if (k === 'alt') return '显示用户图片的图块'
      return null
    },
    parentElement: d1,
  }

  const textNodes = [{ nodeValue: '已加入队列' }, { nodeValue: '28%' }]
  let textIdx = 0
  const ctx = vm.createContext({
    location: { href: PROJ_URL, origin: 'https://flow.google.com' },
    NodeFilter: { SHOW_TEXT: 4 },
    document: {
      title: 'Google Flow - 12月 16 - 00:14',
      body: { innerText: '已加入队列\n28%' },
      documentElement: {},
      querySelectorAll(sel) {
        if (sel === '[aria-label], img[alt]') return [imgEl]
        if (sel.includes('h1')) return [{ textContent: '12月 16 - 00:14', getAttribute: () => '' }]
        return []
      },
      createTreeWalker() {
        return {
          nextNode() {
            return textNodes[textIdx++] || null
          },
        }
      },
    },
  })
  const res = vm.runInContext(INSPECT_PAGE_EXPRESSION, ctx)
  assert.equal(res.queued, true)
  assert.equal(res.percent, 28)
  assert.equal(res.pending, 1)
  assert.deepEqual(JSON.parse(JSON.stringify(res.items)), [
    { title: '一只坐在窗台的橘猫，温暖午后阳光，胶片质感', mode: 'image' },
  ])
})

test('v0.3.5 cdpClickPoint & cdpClearAndInsertText issue trusted mouse/key/insertText CDP sequences', async () => {
  const calls = []
  const fakeCdp = {
    async call(method, params) {
      calls.push({ method, params })
      return {}
    },
  }
  const fastSleep = async () => {}

  await cdpMoveMouse(fakeCdp, 470.4, 256.8, { sleep: fastSleep })
  assert.deepEqual(calls[0], {
    method: 'Input.dispatchMouseEvent',
    params: { type: 'mouseMoved', x: 470, y: 257 },
  })

  calls.length = 0
  await cdpClickPoint(fakeCdp, 980, 697, { button: 'left', sleep: fastSleep })
  assert.deepEqual(
    calls.map((c) => `${c.method}:${c.params.type}:${c.params.button || ''}`),
    [
      'Input.dispatchMouseEvent:mouseMoved:',
      'Input.dispatchMouseEvent:mousePressed:left',
      'Input.dispatchMouseEvent:mouseReleased:left',
    ],
  )

  calls.length = 0
  await cdpClearAndInsertText(fakeCdp, 566, 697, '一只坐在窗台的橘猫，温暖午后阳光', {
    platform: 'darwin',
    sleep: fastSleep,
  })
  assert.equal(calls[0].params.type, 'mouseMoved')
  assert.equal(calls[1].params.type, 'mousePressed')
  assert.equal(calls[2].params.type, 'mouseReleased')
  assert.equal(calls[3].method, 'Input.dispatchKeyEvent')
  assert.equal(calls[3].params.modifiers, 4) // Meta on macOS
  assert.deepEqual(calls[3].params.commands, ['selectAll'])
  assert.equal(calls[5].params.key, 'Backspace')
  assert.equal(calls[7].method, 'Input.insertText')
  assert.equal(calls[7].params.text, '一只坐在窗台的橘猫，温暖午后阳光')
})

test('v0.3.5 real CDP submit verifies 6s enqueue acceptance and rejects fake queuing when page stays unchanged', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-v035-submit-'))
  try {
    const store = createProfileStore(dir)
    store.updateProfile('default', { email: 'u@gmail.com', loggedIn: true, lastProjectUrl: PROJ_URL })
    let savedReceipt = null
    const receipt = {
      read: () => savedReceipt,
      readForReview: () => savedReceipt,
      save: (job) => {
        savedReceipt = { ...job }
      },
      forget: () => {
        savedReceipt = null
      },
    }

    const promptText = '一只坐在窗台的橘猫，温暖午后阳光，胶片质感'
    let editorValue = ''
    let submitAccepted = true
    let queuedNow = false
    let clickedPoints = []
    let insertedCalls = []

    const browser = {
      async clearAndInsertText(_pid, x, y, text) {
        insertedCalls.push({ x, y, text })
        editorValue = text
        return { ok: true }
      },
      async clickPoint(_pid, x, y, opts) {
        clickedPoints.push({ x, y, button: opts?.button || 'left' })
        if (submitAccepted) {
          editorValue = ''
          queuedNow = true
        }
        return { x, y }
      },
      async evaluate(_pid, expr) {
        if (expr === INSPECT_PAGE_EXPRESSION) {
          return {
            value: {
              href: PROJ_URL,
              title: '12月 16 - 00:14',
              h1Title: '12月 16 - 00:14',
              isProject: true,
              hasAccountBtn: true,
              hasPromptInput: true,
              items: [],
              pending: 0,
            },
          }
        }
        if (String(expr).includes('Settings trigger') || String(expr).includes('生成设置')) {
          return { value: { ok: true, credits: 0, details: 'Nano Banana 3 · 2K · 中 · 16:9', settings: ['2K', '16:9'] } }
        }
        if (expr === LOCATE_SUBMIT_CONTROLS_EXPRESSION) {
          return {
            value: {
              ok: true,
              flowAgentChecked: false,
              promptText: editorValue,
              submitDisabled: !editorValue,
              promptRect: { x: 390, y: 687, width: 353, height: 20, cx: 566, cy: 697 },
              submitRect: { x: 964, y: 681, width: 32, height: 32, cx: 980, cy: 697 },
            },
          }
        }
        if (expr === CHECK_ENQUEUE_EXPRESSION) {
          return {
            value: {
              href: PROJ_URL,
              title: '12月 16 - 00:14',
              bodySample: queuedNow ? '已加入队列' : '',
              hasRecaptchaIframe: false,
              hasTurnstile: false,
              promptText: editorValue,
              queued: queuedNow,
              percent: null,
              pending: queuedNow ? 1 : 0,
              itemCount: 0,
            },
          }
        }
        return { value: { ok: true, email: 'u@gmail.com', credits: 9692 } }
      },
    }

    const cdpFlow = createCdpFlow({
      browser,
      profileStore: store,
      receiptFactory: () => receipt,
      sleep: async () => {},
    })

    // Case A: Real CDP submit succeeds -> prompt clears + 已加入队列 detected -> enters real tracking
    const q1 = await cdpFlow.request({ action: 'quote', mode: 'image', prompt: promptText, projectId: 'p1' })
    assert.equal(q1.credits, 0)
    const gen1 = await cdpFlow.request({
      action: 'generate',
      mode: 'image',
      prompt: promptText,
      quoteId: q1.quoteId,
      credits: 0,
      projectId: 'p1',
    })
    assert.equal(gen1.tracking, true)
    assert.equal(gen1.stage, 'queued')
    assert.equal(insertedCalls.length, 1)
    assert.equal(insertedCalls[0].text, promptText)
    assert.deepEqual(clickedPoints[0], { x: 980, y: 697, button: 'left' })
    assert.ok(savedReceipt?.tracking, 'receipt should be saved as tracking after verified enqueue')

    // Case B: Submit click does NOT take effect (prompt stays in box, 0 queue signals for 6s) -> rejects & clears receipt
    savedReceipt = null
    editorValue = ''
    queuedNow = false
    submitAccepted = false
    const q2 = await cdpFlow.request({ action: 'quote', mode: 'image', prompt: promptText, projectId: 'p1' })
    await assert.rejects(
      () =>
        cdpFlow.request({
          action: 'generate',
          mode: 'image',
          prompt: promptText,
          quoteId: q2.quoteId,
          credits: 0,
          projectId: 'p1',
        }),
      (err) => err.code === 'SUBMIT_NOT_ACCEPTED',
    )
    assert.equal(savedReceipt, null, 'must NOT leave a fake tracking receipt when submit was not accepted')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.3.5 FLOW-GRID-TILE-CONTAINER locates internal download button, handles direct & size-menu downloads, and worker auto-downloads when ready', async () => {
  // 1. Test buildLocateTileDownloadExpression & FIND_ORIGINAL_SIZE_OPTION_EXPRESSION in fake DOM
  const titleWithComma = '一只坐在窗台的橘猫，温暖午后阳光，胶片质感'
  const dlBtn = {
    tagName: 'BUTTON',
    getAttribute: (k) => (k === 'aria-label' ? '下载' : null),
    getBoundingClientRect: () => ({ left: 312, top: 140, width: 28, height: 28 }),
  }
  const tile = {
    tagName: 'FLOW-GRID-TILE-CONTAINER',
    getAttribute: (k) => (k === 'aria-label' ? titleWithComma : k === 'role' ? 'group' : null),
    getBoundingClientRect: () => ({ left: 248, top: 132, width: 444, height: 250 }),
    scrollIntoView: () => {},
    querySelector: (sel) => (sel.includes('aria-label="下载"') ? dlBtn : null),
    querySelectorAll: (sel) => {
      if (sel === '[aria-label], img[alt]') {
        return [{ getAttribute: (k) => (k === 'alt' ? '显示用户图片的图块' : null) }]
      }
      return [dlBtn]
    },
  }
  const origMenuBtn = {
    tagName: 'BUTTON',
    getAttribute: (k) => (k === 'role' ? 'menuitem' : null),
    innerText: '原始尺寸 (2K)',
    getBoundingClientRect: () => ({ left: 320, top: 180, width: 120, height: 32 }),
  }
  const domCtx = vm.createContext({
    document: {
      querySelectorAll(sel) {
        if (sel === 'flow-grid-tile-container') return [tile]
        if (sel.includes('[role="menuitem"]')) return [origMenuBtn]
        return []
      },
    },
  })
  const loc = vm.runInContext(buildLocateTileDownloadExpression(titleWithComma, 'image', 0), domCtx)
  assert.equal(loc.ok, true)
  assert.equal(loc.tileTag, 'FLOW-GRID-TILE-CONTAINER')
  assert.equal(loc.hasDownloadBtn, true)
  assert.deepEqual({ cx: loc.downloadBtnRect.cx, cy: loc.downloadBtnRect.cy }, { cx: 326, cy: 154 })

  const sizeOpt = vm.runInContext(FIND_ORIGINAL_SIZE_OPTION_EXPRESSION, domCtx)
  assert.equal(sizeOpt.ok, true)
  assert.equal(sizeOpt.kind, 'original')
  assert.deepEqual({ cx: sizeOpt.rect.cx, cy: sizeOpt.rect.cy }, { cx: 380, cy: 196 })

  // 2. Test full worker submit -> background poll -> automatic CDP original download into outputDir (behavior: 'allow')
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-v035-e2e-'))
  const stateDir = path.join(dir, 'state')
  const outBase = path.join(dir, 'CraftFlow')
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 })
  try {
    const store = createProfileStore(dir)
    store.updateProfile('default', {
      email: 'cat.user@gmail.com',
      loggedIn: true,
      lastProjectUrl: PROJ_URL,
      lastProjectTitle: '12月 16 - 00:14',
    })

    let phase = 'idle' // idle -> queued -> ready
    let editorValue = ''
    let captureBehavior = null
    const cdpActions = []

    const browser = {
      async getRunningStatus(profileId) {
        return { running: true, mode: 'headless', port: 49999, profileId }
      },
      async stopAllEngines() {
        return []
      },
      async navigate() {
        return { url: PROJ_URL }
      },
      async moveMouse(_pid, x, y) {
        cdpActions.push({ op: 'moveMouse', x, y })
      },
      async clearAndInsertText(_pid, x, y, text) {
        cdpActions.push({ op: 'clearAndInsertText', x, y, text })
        editorValue = text
      },
      async clickPoint(_pid, x, y, opts) {
        cdpActions.push({ op: 'clickPoint', x, y, button: opts?.button || 'left' })
        if (x === 980 && y === 697) {
          editorValue = ''
          phase = 'queued'
        }
      },
      async captureDownload(_pid, downloadPath, triggerFn, opts) {
        captureBehavior = opts?.behavior
        fs.mkdirSync(downloadPath, { recursive: true })
        let started = false
        await triggerFn({ hasStarted: () => started, isCompleted: () => false })
        started = true
        const rawFile = path.join(downloadPath, `${titleWithComma}_abcd1234.png`)
        // Valid 16-byte PNG header
        fs.writeFileSync(rawFile, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0, 0, 0, 0, 0]))
        return {
          guid: 'guid-cat-1',
          suggestedFilename: path.basename(rawFile),
          downloadedPath: rawFile,
          downloadPath,
          behavior: opts?.behavior || 'allow',
        }
      },
      async evaluate(_pid, expr) {
        if (expr === INSPECT_PAGE_EXPRESSION) {
          const items = phase === 'ready' ? [{ title: titleWithComma, mode: 'image' }] : []
          const isQueued = phase === 'queued'
          if (phase === 'queued') phase = 'ready' // next poll observes ready!
          return {
            value: {
              href: PROJ_URL,
              title: '12月 16 - 00:14',
              h1Title: '12月 16 - 00:14',
              isProject: true,
              hasAccountBtn: true,
              detectedEmail: 'cat.user@gmail.com',
              hasPromptInput: true,
              items,
              pending: isQueued ? 1 : 0,
              queued: isQueued,
              percent: null,
            },
          }
        }
        if (String(expr).includes('Settings trigger') || String(expr).includes('生成设置')) {
          return { value: { ok: true, credits: 0, details: 'Nano Banana 3 · 2K · 16:9', settings: ['2K', '16:9'] } }
        }
        if (expr === LOCATE_SUBMIT_CONTROLS_EXPRESSION) {
          return {
            value: {
              ok: true,
              flowAgentChecked: false,
              promptText: editorValue,
              submitDisabled: !editorValue,
              promptRect: { x: 390, y: 687, width: 353, height: 20, cx: 566, cy: 697 },
              submitRect: { x: 964, y: 681, width: 32, height: 32, cx: 980, cy: 697 },
            },
          }
        }
        if (expr === CHECK_ENQUEUE_EXPRESSION) {
          return {
            value: {
              href: PROJ_URL,
              title: '12月 16 - 00:14',
              bodySample: '已加入队列',
              hasRecaptchaIframe: false,
              hasTurnstile: false,
              promptText: editorValue,
              queued: true,
              percent: null,
              pending: 1,
              itemCount: 0,
            },
          }
        }
        if (String(expr).includes('flow-grid-tile-container')) {
          return {
            value: {
              ok: true,
              tileTag: 'FLOW-GRID-TILE-CONTAINER',
              tileRect: { x: 248, y: 132, width: 444, height: 250, cx: 470, cy: 257 },
              hasDownloadBtn: true,
              downloadBtnRect: { x: 312, y: 140, width: 28, height: 28, cx: 326, cy: 154 },
            },
          }
        }
        if (expr === FIND_ORIGINAL_SIZE_OPTION_EXPRESSION) {
          return { value: { ok: false } } // direct blob download without submenu
        }
        if (expr === FIND_DOWNLOAD_MENU_ITEM_EXPRESSION) {
          return { value: { ok: false } }
        }
        return { value: { ok: true, email: 'cat.user@gmail.com', credits: 9692 } }
      },
    }

    const orca = createMockOrca()
    const worker = registerWorkerHandlers(orca, {
      configDir: dir,
      stateDir,
      outputBaseDir: outBase,
      profileStore: store,
      browser,
      sleep: async () => {},
      trackPollMs: 15,
      enableBridge: false,
      writeMcpPointer: false,
    })

    try {
      const q = await worker.dispatchBridgeMethod('flow_check_quote', { mode: 'image', prompt: titleWithComma })
      assert.equal(q.credits, 0)
      const submitted = await worker.dispatchBridgeMethod('flow_submit_generation', {
        quoteToken: q.quoteToken,
        confirmed: true,
      })
      assert.equal(submitted.tracking, true)

      // Wait briefly for the background poller to observe ready and auto-download the original
      for (let i = 0; i < 40; i++) {
        if (orca._events.some((e) => e.name === 'flow.outputSaved')) break
        await new Promise((r) => setTimeout(r, 20))
      }

      const savedEv = orca._events.find((e) => e.name === 'flow.outputSaved')
      assert.ok(savedEv, 'worker auto-poller should auto-download and emit flow.outputSaved')
      assert.equal(captureBehavior, 'allow')
      assert.ok(cdpActions.some((a) => a.op === 'moveMouse' && a.x === 470 && a.y === 257), 'must hover tile before clicking download')
      assert.ok(cdpActions.some((a) => a.op === 'clickPoint' && a.x === 326 && a.y === 154), 'must real-CDP click download button')

      const outputs = await worker.dispatchBridgeMethod('flow_list_outputs', { kind: 'image' })
      assert.equal(outputs.total, 1, 'outputDir should hold exactly 1 clean saved original without raw temp duplicate')
      assert.match(outputs.items[0].name, /^一只坐在窗台的橘猫.*_\d{8}_\d{6}_[a-f0-9]+\.png$/)
    } finally {
      await worker.stop()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.3.6 DISMISS_CHANGELOG_EXPRESSION dismisses changelog dialog and NEVER touches reCAPTCHA or login dialogs', async () => {
  function makeEl({ tag = 'DIV', role = '', text = '', aria = '', rect = { width: 640, height: 600 }, children = [], iframes = [], onClick = null, unsafeNode = false }) {
    const el = {
      nodeType: 1,
      tagName: tag,
      hidden: false,
      innerText: text,
      textContent: text,
      _rect: rect,
      getAttribute(k) {
        if (k === 'role') return role || null
        if (k === 'aria-label') return aria || null
        return null
      },
      hasAttribute() { return false },
      getBoundingClientRect() { return this._rect },
      querySelectorAll(sel) {
        if (sel.includes('iframe')) return iframes
        if (sel.includes('button')) return children
        return []
      },
      querySelector(sel) {
        if (unsafeNode && sel.includes('recaptcha')) return { tagName: 'DIV' }
        return null
      },
      click() { onClick?.(this) },
    }
    return el
  }

  // Case 1: Changelog dialog with changelogs/ iframe + "查看所有更新日志" & "开始使用"
  let dialogOpen = true
  let dismissedClicked = false
  const viewAllBtn = makeEl({ tag: 'BUTTON', text: '查看所有更新日志', rect: { width: 121, height: 34 } })
  const startBtn = makeEl({
    tag: 'BUTTON',
    text: '开始使用',
    rect: { width: 72, height: 34 },
    onClick: () => {
      dismissedClicked = true
      dialogOpen = false
    },
  })
  const changelogDlg = makeEl({
    tag: 'MAT-DIALOG-CONTAINER',
    role: 'dialog',
    text: '查看所有更新日志\n开始使用',
    iframes: [{ getAttribute: (k) => (k === 'src' ? 'https://www.gstatic.com/aitestkitchen/website/flow/changelogs/2026-12-14.html' : null) }],
    children: [viewAllBtn, startBtn],
  })

  const res1 = await vm.runInNewContext(DISMISS_CHANGELOG_EXPRESSION, {
    document: {
      querySelectorAll(sel) {
        if (sel.includes('mat-dialog-container')) return dialogOpen ? [changelogDlg] : []
        return []
      },
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    setTimeout: (fn) => { fn(); return 0 },
  })
  assert.equal(res1.dismissed, true)
  assert.equal(res1.confirmedGone, true)
  assert.equal(res1.buttonText, '开始使用')
  assert.equal(dismissedClicked, true)

  // Case 2: Dialog containing reCAPTCHA iframe (even with "关闭" button!) MUST NEVER be clicked
  let recaptchaClicked = false
  const closeBtn = makeEl({
    tag: 'BUTTON',
    text: 'Close',
    rect: { width: 64, height: 32 },
    onClick: () => { recaptchaClicked = true },
  })
  const recaptchaDlg = makeEl({
    tag: 'MAT-DIALOG-CONTAINER',
    role: 'dialog',
    text: '更新日志 安全验证',
    iframes: [{ getAttribute: (k) => (k === 'src' ? 'https://www.google.com/recaptcha/api2/bframe' : null) }],
    children: [closeBtn],
    unsafeNode: true,
  })
  const res2 = await vm.runInNewContext(DISMISS_CHANGELOG_EXPRESSION, {
    document: {
      querySelectorAll(sel) {
        if (sel.includes('mat-dialog-container')) return [recaptchaDlg]
        return []
      },
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    setTimeout: (fn) => { fn(); return 0 },
  })
  assert.equal(res2.dismissed, false)
  assert.equal(recaptchaClicked, false, 'MUST NEVER click buttons inside a reCAPTCHA / verification dialog')
})

test('v0.3.6 buildQuoteExpression skips hidden 0x0 trigger, parses "生成将消耗 0 个点数" & "Will use 20 credits", and handles already-open popover without mode/x1 radios', async () => {
  function makeNode({
    tag = 'BUTTON',
    role = '',
    aria = '',
    text = '',
    rect = { width: 80, height: 34 },
    hidden = false,
    checked = false,
    onClick = null,
    children = [],
  }) {
    return {
      nodeType: 1,
      tagName: tag,
      hidden,
      checked,
      _checked: checked,
      textContent: text,
      innerText: text,
      childNodes: [],
      getAttribute(k) {
        if (k === 'aria-label') return aria || null
        if (k === 'role') return role || null
        if (k === 'aria-checked') return role === 'radio' ? (this._checked ? 'true' : 'false') : null
        return null
      },
      hasAttribute(k) { return k === 'hidden' && this.hidden },
      getBoundingClientRect() { return rect },
      querySelectorAll(sel) {
        return children.filter((c) => {
          if (sel.includes('a') && c.tagName === 'A') return true
          if (sel.includes('flow-credit-cost-label') && c.tagName === 'FLOW-CREDIT-COST-LABEL') return true
          if (sel.includes('span') && c.tagName === 'SPAN') return true
          return false
        })
      },
      click() { onClick?.(this) },
    }
  }

  // Scenario A: Hidden 0x0 duplicate trigger + visible trigger + new Flow UI ("生成将消耗 0 个点数", no mode/x1 radios)
  let hiddenTriggerClicks = 0
  let visibleTriggerClicks = 0
  let popoverOpen = false

  const promptEl = makeNode({ tag: 'DIV', role: 'textbox', aria: '描述您的目标，输入 @ 添加媒体，输入 / 直接撰写提示词', text: '', rect: { width: 500, height: 24 } })
  const hiddenTrigger = makeNode({
    aria: '设置触发器',
    rect: { width: 0, height: 0 },
    hidden: true,
    onClick: () => { hiddenTriggerClicks++ },
  })
  const visibleTrigger = makeNode({
    aria: '设置触发器',
    rect: { width: 96, height: 32 },
    onClick: () => {
      visibleTriggerClicks++
      popoverOpen = !popoverOpen
    },
  })
  const modelBtn = makeNode({ aria: '选择模型系列', text: '🍌 Nano Banana 3\narrow_drop_down', rect: { width: 280, height: 34 } })
  const aspectBtn = makeNode({ aria: '宽高比：16:9', text: '16:9\narrow_drop_down', rect: { width: 280, height: 34 } })
  const resRadio = makeNode({ role: 'radio', text: '2K', checked: true, rect: { width: 138, height: 34 } })
  const costLabel = makeNode({ tag: 'FLOW-CREDIT-COST-LABEL', text: '生成将消耗 0 个点数', rect: { width: 220, height: 24 } })
  const overlayPane = makeNode({ tag: 'FLOW-PROMPT-BOX-SETTINGS', text: '生成将消耗 0 个点数', rect: { width: 296, height: 253 }, children: [costLabel] })

  const fakeDocA = {
    dispatchEvent() {},
    querySelectorAll(sel) {
      if (sel.includes('mat-dialog-container')) return []
      if (sel.includes('textarea')) return [promptEl]
      if (sel.includes('flow-prompt-box-settings')) return popoverOpen ? [overlayPane] : []
      if (sel.includes('[role="menuitem"]')) return []
      if (sel.includes('[role="radio"]')) return popoverOpen ? [resRadio] : []
      if (sel.includes('[aria-haspopup]')) return popoverOpen ? [modelBtn] : []
      if (sel.includes('[role="combobox"]')) return popoverOpen ? [aspectBtn, modelBtn] : []
      if (sel.includes('flow-credit-cost-label') || sel.includes('[role="link"]')) return popoverOpen ? [costLabel] : []
      if (sel.includes('button')) return popoverOpen ? [hiddenTrigger, visibleTrigger, modelBtn, aspectBtn, resRadio] : [hiddenTrigger, visibleTrigger]
      return []
    },
  }

  const resA = await vm.runInNewContext(buildQuoteExpression('image'), {
    document: fakeDocA,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    KeyboardEvent: class KeyboardEvent { constructor(t, o) { this.type = t; this.o = o } },
    setTimeout: (fn) => { fn(); return 0 },
  })
  assert.equal(resA.ok, true)
  assert.equal(resA.credits, 0)
  assert.equal(resA.details, 'Nano Banana 3 · 2K · 16:9')
  assert.equal(hiddenTriggerClicks, 0, 'must NEVER click hidden 0x0 trigger when a visible trigger exists')
  assert.equal(visibleTriggerClicks, 2, 'visible trigger opens popover and closes it in finally')
  assert.equal(popoverOpen, false)

  // Scenario B: Popover ALREADY open on entry with "Will use 20 credits" -> must NOT toggle it closed before reading
  let triggerClicksBeforeRead = 0
  popoverOpen = true
  const costEn = makeNode({ tag: 'FLOW-CREDIT-COST-LABEL', text: 'Will use 20 credits', rect: { width: 200, height: 22 } })
  const overlayEn = makeNode({ tag: 'FLOW-PROMPT-BOX-SETTINGS', text: 'Will use 20 credits', rect: { width: 296, height: 253 }, children: [costEn] })
  const vidModelBtn = makeNode({ aria: '选择模型系列', text: 'Omni 1.2 Flash\narrow_drop_down', rect: { width: 280, height: 34 } })
  const toggleBtnB = makeNode({
    aria: '设置触发器',
    rect: { width: 96, height: 32 },
    onClick: () => {
      if (popoverOpen) triggerClicksBeforeRead++
      popoverOpen = !popoverOpen
    },
  })
  const fakeDocB = {
    dispatchEvent() {},
    querySelectorAll(sel) {
      if (sel.includes('mat-dialog-container')) return []
      if (sel.includes('textarea')) return [promptEl]
      if (sel.includes('flow-prompt-box-settings')) return popoverOpen ? [overlayEn] : []
      if (sel.includes('[role="menuitem"]')) return []
      if (sel.includes('[role="radio"]')) return popoverOpen ? [resRadio] : []
      if (sel.includes('[aria-haspopup]')) return popoverOpen ? [vidModelBtn] : []
      if (sel.includes('[role="combobox"]')) return popoverOpen ? [aspectBtn, vidModelBtn] : []
      if (sel.includes('flow-credit-cost-label') || sel.includes('[role="link"]')) return popoverOpen ? [costEn] : []
      if (sel.includes('button')) return popoverOpen ? [toggleBtnB, vidModelBtn, aspectBtn, resRadio] : [toggleBtnB]
      return []
    },
  }
  const resB = await vm.runInNewContext(buildQuoteExpression('video'), {
    document: fakeDocB,
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    KeyboardEvent: class KeyboardEvent { constructor(t, o) { this.type = t; this.o = o } },
    setTimeout: (fn) => { fn(); return 0 },
  })
  assert.equal(resB.ok, true)
  assert.equal(resB.credits, 20)
  assert.equal(triggerClicksBeforeRead, 1, 'should only click trigger once in finally to close, never toggling closed before reading')
})

test('v0.3.6 createCdpFlow auto-dismisses changelog dialog on inspect/quote, strips Google Flow title prefix, and worker enforces quote timeout', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-v036-cdp-'))
  const stateDir = path.join(dir, 'state')
  const outBase = path.join(dir, 'outputs')
  try {
    const store = createProfileStore(dir)
    store.updateProfile('default', { loggedIn: true, lastProjectUrl: PROJ_URL, lastProjectTitle: '12月 16 - 00:14' })

    let changelogVisible = true
    let dismissCalls = 0
    const browser = {
      async getRunningStatus() { return { running: true, mode: 'headless', port: 51749, profileId: 'default' } },
      async stopProfileEngine() { return { stopped: true } },
      async stopAllEngines() { return [] },
      async navigate() { return { url: PROJ_URL } },
      async evaluate(_pid, expr) {
        if (expr === DISMISS_CHANGELOG_EXPRESSION) {
          dismissCalls++
          changelogVisible = false
          return { value: { dismissed: true, confirmedGone: true, buttonText: '开始使用' } }
        }
        if (expr === INSPECT_PAGE_EXPRESSION) {
          return {
            value: {
              href: PROJ_URL,
              title: 'Google Flow - 12月 16 - 00:14',
              h1Title: changelogVisible ? '' : '12月 16 - 00:14',
              isProject: true,
              isHome: false,
              hasChangelogDialog: changelogVisible,
              hasAccountBtn: true,
              hasPromptInput: true,
              hasStartGenBtn: true,
              items: [],
              pending: 0,
            },
          }
        }
        if (expr.includes('Nano Banana 3')) {
          return { value: { ok: true, credits: 0, details: 'Nano Banana 3 · 2K · 16:9', settings: ['2K', '16:9'] } }
        }
        return { value: { ok: true, email: 'test@gmail.com', credits: 9692 } }
      },
    }

    const orca = createMockOrca()
    const worker = registerWorkerHandlers(orca, {
      configDir: dir,
      stateDir,
      outputBaseDir: outBase,
      profileStore: store,
      browser,
      sleep: async () => {},
      enableBridge: false,
      writeMcpPointer: false,
    })

    try {
      const q = await worker.dispatchBridgeMethod('flow_check_quote', { mode: 'image', prompt: '测试自动关更新日志并查价' })
      assert.equal(dismissCalls, 1, 'should auto-dismiss changelog dialog once')
      assert.equal(q.credits, 0)
      assert.equal(q.projectTitle, '12月 16 - 00:14')
      assert.equal(q.outputDir, path.join(outBase, '12月 16 - 00_14'))
      assert.equal(q.outputDir.includes('Google Flow'), false, 'outputDir must NEVER drift with Google Flow prefix')
    } finally {
      await worker.stop()
    }

    // Timeout guardrail test: hung quote must fail cleanly within quoteTimeoutMs
    const slowBrowser = {
      ...browser,
      async evaluate() {
        return await new Promise(() => {}) // never resolves
      },
    }
    const slowWorker = registerWorkerHandlers(createMockOrca(), {
      configDir: dir,
      stateDir,
      outputBaseDir: outBase,
      profileStore: store,
      browser: slowBrowser,
      quoteTimeoutMs: 60,
      enableBridge: false,
      writeMcpPointer: false,
    })
    try {
      await assert.rejects(
        () => slowWorker.dispatchBridgeMethod('flow_check_quote', { mode: 'image', prompt: '超时测试' }),
        (err) => err.code === 'TIMEOUT' && /查价超时/.test(err.message),
      )
    } finally {
      await slowWorker.stop()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.3.6 small-screen <-> big-screen ui.syncState, flow.bootstrap restore, craft-flow.stateSync anti-echo & outputs project/all scope', async () => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cf-v036-sync-')))
  const stateDir = path.join(dir, 'state')
  const outBase = path.join(dir, 'outputs')
  try {
    // Seed a real PNG in another project subfolder so project-vs-all scope is exercised
    const otherProjDir = path.join(outBase, '12月 16 - 00_14')
    fs.mkdirSync(otherProjDir, { recursive: true })
    const rawPngPath = path.join(otherProjDir, 'cat_sample.png')
    fs.writeFileSync(rawPngPath, Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(64, 3)]))
    const pngPath = fs.realpathSync(rawPngPath)

    const orca = createMockOrca()
    const worker = registerWorkerHandlers(orca, {
      configDir: dir,
      stateDir,
      outputBaseDir: outBase,
      enableBridge: false,
      writeMcpPointer: false,
    })

    try {
      const syncHandler = orca._panelHandlers.get('ui.syncState')
      const draftHandler = orca._panelHandlers.get('draft.save')
      const bootstrapHandler = orca._panelHandlers.get('flow.bootstrap')
      const outputsHandler = orca._panelHandlers.get('outputs.list')
      assert.ok(syncHandler && draftHandler && bootstrapHandler && outputsHandler)

      // 1. Small-screen client writes draft & syncs UI state before clicking "大屏"
      await draftHandler({ image: '霓虹赛博猫咪封面', sourceClientId: 'sidebar-1' })
      const synced = await syncHandler({
        activeTab: 'svg',
        stageMode: 'media',
        mode: 'image',
        selectedOutputPath: pngPath,
        outputsScope: 'project',
        stage3d: { exploded: true, rotX: 24, rotY: -18, gap: 60 },
        sourceClientId: 'sidebar-1',
        reason: 'open_workbench',
      })
      assert.equal(synced.ok, true)
      assert.equal(synced.uiState.activeTab, 'svg')
      assert.equal(synced.uiState.selectedOutputPath, pngPath)
      assert.equal(synced.uiState.sourceClientId, 'sidebar-1')

      // Verify craft-flow.stateSync broadcast carries sourceClientId for anti-echo filtering
      const syncEvents = orca._events.filter((e) => e.name === 'craft-flow.stateSync')
      assert.ok(syncEvents.length >= 2)
      const lastSync = syncEvents[syncEvents.length - 1].data
      assert.equal(lastSync.sourceClientId, 'sidebar-1')
      assert.equal(lastSync.uiState.activeTab, 'svg')
      assert.equal(lastSync.uiState.stage3d.exploded, true)
      assert.equal(lastSync.uiState.stage3d.gap, 60)
      assert.equal(lastSync.draft.image, '霓虹赛博猫咪封面')
      assert.equal(lastSync.selectedOutput?.path, pngPath)

      // 2. Big-screen (.gflow) boots up and calls flow.bootstrap -> gets exact mirrored state!
      const boot = await bootstrapHandler({ refresh: false })
      assert.equal(boot.uiState.activeTab, 'svg')
      assert.equal(boot.uiState.selectedOutputPath, pngPath)
      assert.equal(boot.selectedOutput?.path, pngPath)
      assert.equal(boot.draft.image, '霓虹赛博猫咪封面')
      assert.ok(boot.studioProject?.id)
      assert.ok(Array.isArray(boot.studioProjects) && boot.studioProjects.length >= 1)

      // 3. Outputs scope: current project ("Default") is empty, but allTotal reports 1 so UI can offer 1-click "查看全部成品 (1)"
      const projList = await outputsHandler({ scope: 'project' })
      assert.equal(projList.scope, 'project')
      assert.equal(projList.total, 0)
      assert.equal(projList.allTotal, 1)

      const allList = await outputsHandler({ scope: 'all' })
      assert.equal(allList.scope, 'all')
      assert.equal(allList.total, 1)
      assert.equal(allList.items[0].path, pngPath)
    } finally {
      await worker.stop()
    }

    // 4. Restart worker and verify sharedUiState persisted on disk in state/ui-state.json
    const orca2 = createMockOrca()
    const worker2 = registerWorkerHandlers(orca2, {
      configDir: dir,
      stateDir,
      outputBaseDir: outBase,
      enableBridge: false,
      writeMcpPointer: false,
    })
    try {
      const boot2 = await orca2._panelHandlers.get('flow.bootstrap')({ refresh: false })
      assert.equal(boot2.uiState.activeTab, 'svg')
      assert.equal(boot2.uiState.selectedOutputPath, pngPath)
      assert.equal(boot2.uiState.stage3d.gap, 60)
    } finally {
      await worker2.stop()
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.3.7 DISMISS_CHANGELOG_EXPRESSION dismisses chained changelog -> .walkthrough-dialog (跳过/Skip) and NEVER touches reCAPTCHA or login dialogs', async () => {
  function makeDlg({
    tag = 'DIV',
    role = '',
    className = '',
    text = '',
    rect = { width: 480, height: 320 },
    buttons = [],
    iframes = [],
    unsafeNode = false,
  }) {
    return {
      nodeType: 1,
      tagName: tag,
      className,
      hidden: false,
      innerText: text,
      textContent: text,
      getAttribute(k) {
        if (k === 'role') return role || null
        return null
      },
      hasAttribute() { return false },
      getBoundingClientRect() { return rect },
      querySelectorAll(sel) {
        if (sel.includes('iframe')) return iframes
        if (sel.includes('button')) return buttons
        return []
      },
      querySelector(sel) {
        if (unsafeNode && sel.includes('recaptcha')) return { tagName: 'DIV' }
        return null
      },
    }
  }
  function makeBtn({ text = '', aria = '', onClick = null, rect = { width: 72, height: 34 } }) {
    return {
      nodeType: 1,
      tagName: 'BUTTON',
      hidden: false,
      innerText: text,
      textContent: text,
      getAttribute(k) {
        if (k === 'aria-label') return aria || null
        return null
      },
      hasAttribute() { return false },
      getBoundingClientRect() { return rect },
      click() { onClick?.(this) },
    }
  }

  // Case 1: Changelog dialog opens 5-step .walkthrough-dialog upon clicking "开始使用" -> dismissed in 2 rounds!
  let changelogOpen = true
  let walkthroughOpen = false
  let nextClicks = 0
  let skipClicks = 0
  const startBtn = makeBtn({
    text: '开始使用',
    onClick: () => {
      changelogOpen = false
      walkthroughOpen = true
    },
  })
  const nextBtn = makeBtn({ text: '下一步', onClick: () => { nextClicks++ } })
  const skipBtn = makeBtn({
    text: '跳过',
    onClick: () => {
      skipClicks++
      walkthroughOpen = false
    },
  })
  const changelogDlg = makeDlg({
    tag: 'MAT-DIALOG-CONTAINER',
    role: 'dialog',
    text: '查看所有更新日志\n开始使用',
    iframes: [{ getAttribute: (k) => (k === 'src' ? 'https://www.gstatic.com/aitestkitchen/website/flow/changelogs/2026-12-14.html' : null) }],
    buttons: [startBtn],
  })
  const walkthroughDlg = makeDlg({
    className: 'walkthrough-dialog',
    text: '1/5 认识全新 Flow 工作台\n下一步\n跳过',
    buttons: [nextBtn, skipBtn],
  })

  const res1 = await vm.runInNewContext(DISMISS_CHANGELOG_EXPRESSION, {
    document: {
      querySelectorAll(sel) {
        if (sel.includes('.walkthrough-dialog')) return walkthroughOpen ? [walkthroughDlg] : []
        if (sel.includes('mat-dialog-container')) return changelogOpen ? [changelogDlg] : []
        return []
      },
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    setTimeout: (fn) => { fn(); return 0 },
  })
  assert.equal(res1.dismissed, true)
  assert.equal(res1.confirmedGone, true)
  assert.equal(res1.buttonText, '跳过')
  assert.deepEqual(Array.from(res1.dismissedKinds), ['changelog', 'walkthrough'])
  assert.equal(skipClicks, 1)
  assert.equal(nextClicks, 0, 'must NEVER click 下一步/Next instead of 跳过/Skip')

  // Case 2: English standalone .walkthrough-dialog with "Skip"
  let enOpen = true
  let enSkipClicks = 0
  const enWalkthrough = makeDlg({
    className: 'walkthrough-dialog',
    text: '1/5 New Flow workspace\nNext\nSkip',
    buttons: [
      makeBtn({ text: 'Next' }),
      makeBtn({ text: 'Skip', onClick: () => { enSkipClicks++; enOpen = false } }),
    ],
  })
  const res2 = await vm.runInNewContext(DISMISS_CHANGELOG_EXPRESSION, {
    document: {
      querySelectorAll(sel) {
        if (sel.includes('.walkthrough-dialog')) return enOpen ? [enWalkthrough] : []
        return []
      },
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    setTimeout: (fn) => { fn(); return 0 },
  })
  assert.equal(res2.dismissed, true)
  assert.equal(res2.confirmedGone, true)
  assert.equal(res2.buttonText, 'Skip')
  assert.equal(enSkipClicks, 1)

  // Case 3: .walkthrough-dialog containing reCAPTCHA / login wall MUST NEVER be clicked
  let unsafeClicked = false
  const unsafeWalkthrough = makeDlg({
    className: 'walkthrough-dialog',
    text: '1/5 Verify it’s you — reCAPTCHA',
    buttons: [makeBtn({ text: 'Skip', onClick: () => { unsafeClicked = true } })],
    unsafeNode: true,
  })
  const res3 = await vm.runInNewContext(DISMISS_CHANGELOG_EXPRESSION, {
    document: {
      querySelectorAll(sel) {
        if (sel.includes('.walkthrough-dialog')) return [unsafeWalkthrough]
        return []
      },
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    setTimeout: (fn) => { fn(); return 0 },
  })
  assert.equal(res3.dismissed, false)
  assert.equal(unsafeClicked, false, 'MUST NEVER click Skip inside a walkthrough dialog containing CAPTCHA/login signals')
})

test('v0.3.7 prompt matching supports 12-14 new aria-label, legacy aria-label, and unique visible .ProseMirror[role="textbox"] fallback', async () => {
  for (const label of [
    '描述您的目标，输入 @ 添加媒体，输入 / 直接撰写提示词',
    'Describe your goal, type @ to add media, type / to write a prompt',
    '您希望创作什么？',
    'What do you want to create?',
  ]) {
    assert.equal(PROMPT_INPUT_LABEL_RE.test(label), true, `PROMPT_INPUT_LABEL_RE should match "${label}"`)
  }
  assert.equal(PROMPT_INPUT_LABEL_RE.test('搜索作品'), false)

  function makeFakeTextbox({ aria = '', className = 'ProseMirror', role = 'textbox', rect = { left: 100, top: 600, width: 420, height: 32 }, text = '' }) {
    return {
      nodeType: 1,
      tagName: 'DIV',
      className,
      hidden: false,
      innerText: text,
      textContent: text,
      isContentEditable: true,
      getAttribute(k) {
        if (k === 'aria-label') return aria || null
        if (k === 'role') return role || null
        if (k === 'contenteditable') return 'true'
        return null
      },
      hasAttribute() { return false },
      getBoundingClientRect() { return rect },
      scrollIntoView() {},
    }
  }
  const submitBtn = {
    nodeType: 1,
    tagName: 'BUTTON',
    hidden: false,
    disabled: false,
    innerText: '开始生成',
    textContent: '开始生成',
    getAttribute(k) { return k === 'aria-label' ? '开始生成' : null },
    hasAttribute() { return false },
    getBoundingClientRect() { return { left: 960, top: 600, width: 36, height: 36 } },
    scrollIntoView() {},
  }

  // Case A: Hidden legacy input (0x0) + visible new 12-14 input -> picks visible new 12-14 input
  const hiddenOld = makeFakeTextbox({ aria: '您希望创作什么？', rect: { left: 0, top: 0, width: 0, height: 0 }, text: 'stale' })
  const visibleNew = makeFakeTextbox({
    aria: '描述您的目标，输入 @ 添加媒体，输入 / 直接撰写提示词',
    rect: { left: 320, top: 700, width: 520, height: 28 },
    text: 'hello new flow',
  })
  const locA = vm.runInNewContext(LOCATE_SUBMIT_CONTROLS_EXPRESSION, {
    document: {
      querySelectorAll(sel) {
        if (sel.includes('textarea')) return [hiddenOld, visibleNew]
        if (sel.includes('button')) return [submitBtn]
        return []
      },
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  })
  assert.equal(locA.ok, true)
  assert.equal(locA.promptText, 'hello new flow')
  assert.equal(locA.promptRect.x, 320)

  // Case B: Unlabeled unique visible .ProseMirror[role="textbox"] fallback succeeds
  const uniquePm = makeFakeTextbox({ aria: 'Future Flow prompt label', className: 'tiptap ProseMirror', role: 'textbox', rect: { left: 200, top: 680, width: 480, height: 30 }, text: 'pm text' })
  const locB = vm.runInNewContext(LOCATE_SUBMIT_CONTROLS_EXPRESSION, {
    document: {
      querySelectorAll(sel) {
        if (sel.includes('textarea')) return [uniquePm]
        if (sel.includes('button')) return [submitBtn]
        return []
      },
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  })
  assert.equal(locB.ok, true)
  assert.equal(locB.promptText, 'pm text')

  // Case C: Two unlabeled visible .ProseMirror[role="textbox"] -> does NOT guess ambiguously
  const pm2 = makeFakeTextbox({ aria: 'Other editor', className: 'ProseMirror', role: 'textbox', rect: { left: 200, top: 400, width: 300, height: 30 } })
  const locC = vm.runInNewContext(LOCATE_SUBMIT_CONTROLS_EXPRESSION, {
    document: {
      querySelectorAll(sel) {
        if (sel.includes('textarea')) return [uniquePm, pm2]
        if (sel.includes('button')) return [submitBtn]
        return []
      },
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
  })
  assert.equal(locC.ok, false)
  assert.equal(locC.error, 'CONTROL')
})

test('v0.3.7 SUBMIT_NOT_ACCEPTED clears residual draft via clearAndInsertText("") and inspect auto-dismisses standalone walkthrough dialog', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-v037-cleanup-'))
  try {
    const store = createProfileStore(dir)
    store.updateProfile('default', { loggedIn: true, lastProjectUrl: PROJ_URL, lastProjectTitle: '12月 16 - 00:14' })

    let walkthroughVisible = true
    let dismissCalls = 0
    let editorValue = ''
    const clearInsertLog = []
    let savedReceipt = null
    const receipt = {
      read: () => savedReceipt,
      readForReview: () => savedReceipt,
      save: (j) => { savedReceipt = { ...j } },
      forget: () => { savedReceipt = null },
    }

    const browser = {
      async clearAndInsertText(_pid, x, y, text) {
        clearInsertLog.push({ x, y, text })
        editorValue = text
        return { ok: true }
      },
      async clickPoint(_pid, x, y) {
        // Simulate submit click NOT accepted (e.g., overlay blocked it)
        return { x, y }
      },
      async evaluate(_pid, expr) {
        if (expr === DISMISS_CHANGELOG_EXPRESSION) {
          dismissCalls++
          walkthroughVisible = false
          return { value: { dismissed: true, confirmedGone: true, buttonText: '跳过', dismissedKinds: ['walkthrough'] } }
        }
        if (expr === INSPECT_PAGE_EXPRESSION) {
          return {
            value: {
              href: PROJ_URL,
              title: 'Google Flow - 12月 16 - 00:14',
              h1Title: '12月 16 - 00:14',
              isProject: true,
              isHome: false,
              hasChangelogDialog: false,
              hasWalkthroughDialog: walkthroughVisible,
              hasAccountBtn: true,
              hasPromptInput: true,
              hasStartGenBtn: true,
              items: [],
              pending: 0,
            },
          }
        }
        if (String(expr).includes('Settings trigger') || String(expr).includes('生成设置')) {
          if (editorValue) return { value: { error: 'DRAFT' } }
          return { value: { ok: true, credits: 0, details: 'Nano Banana 3 · 2K · 16:9', settings: ['2K', '16:9'] } }
        }
        if (expr === LOCATE_SUBMIT_CONTROLS_EXPRESSION) {
          return {
            value: {
              ok: true,
              flowAgentChecked: false,
              promptText: editorValue,
              submitDisabled: !editorValue,
              promptRect: { x: 390, y: 687, width: 353, height: 20, cx: 566, cy: 697 },
              submitRect: { x: 964, y: 681, width: 32, height: 32, cx: 980, cy: 697 },
            },
          }
        }
        if (expr === CHECK_ENQUEUE_EXPRESSION) {
          return {
            value: {
              href: PROJ_URL,
              title: '12月 16 - 00:14',
              bodySample: '',
              hasRecaptchaIframe: false,
              hasTurnstile: false,
              promptText: editorValue,
              queued: false,
              percent: null,
              pending: 0,
              itemCount: 0,
            },
          }
        }
        return { value: { ok: true, email: 'u@gmail.com', credits: 9692 } }
      },
    }

    const cdpFlow = createCdpFlow({
      browser,
      profileStore: store,
      receiptFactory: () => receipt,
      sleep: async () => {},
    })

    const q1 = await cdpFlow.request({ action: 'quote', mode: 'image', prompt: '测试清空草稿', projectId: 'p1' })
    assert.equal(dismissCalls, 1, 'standalone .walkthrough-dialog must be auto-dismissed during inspect')
    assert.equal(q1.credits, 0)

    await assert.rejects(
      () =>
        cdpFlow.request({
          action: 'generate',
          mode: 'image',
          prompt: '测试清空草稿',
          quoteId: q1.quoteId,
          credits: 0,
          projectId: 'p1',
        }),
      (err) => err.code === 'SUBMIT_NOT_ACCEPTED',
    )
    assert.equal(editorValue, '', 'residual prompt text must be cleared on SUBMIT_NOT_ACCEPTED')
    assert.equal(clearInsertLog.length, 2)
    assert.equal(clearInsertLog[1].text, '')

    // Next quote immediately succeeds without hitting DRAFT!
    const q2 = await cdpFlow.request({ action: 'quote', mode: 'image', prompt: '第二次查价', projectId: 'p1' })
    assert.equal(q2.credits, 0)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.3.7 multi-variant batch (2 identical-title outputs from Flow 12-14) resolves ready, populates firstImage, and auto-downloads via macImport', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-v037-batch-'))
  try {
    const store = createProfileStore(dir)
    store.updateProfile('default', { loggedIn: true, lastProjectUrl: PROJ_URL, lastProjectTitle: '12月 16 - 00:14' })

    const oldItems = [
      { title: '橘猫', mode: 'image' },
      { title: '热拿铁', mode: 'image' },
    ]
    const newTitle = '清晨木桌上的抹茶拿铁与牛角包，暖阳侧逆光，电影级静物摄影'
    let currentItems = [...oldItems]
    let savedReceipt = null
    const receipt = {
      read: () => savedReceipt,
      readForReview: () => savedReceipt,
      save: (j) => { savedReceipt = { ...j } },
      forget: () => { savedReceipt = null },
    }
    const downloadedPath = path.join(dir, 'batch_out.jpg')
    fs.writeFileSync(downloadedPath, Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46, 0x49, 0x46]))

    let editorValue = ''
    let queuedNow = false
    const browser = {
      async clearAndInsertText(_pid, _x, _y, text) { editorValue = text; return { ok: true } },
      async moveMouse() { return { ok: true } },
      async clickPoint() { editorValue = ''; queuedNow = true; return { ok: true } },
      async captureDownload(_pid, _outDir, triggerFn) {
        await triggerFn({ hasStarted: () => true })
        return { guid: 'g1', suggestedFilename: 'out.jpg', downloadedPath, behavior: 'allow' }
      },
      async evaluate(_pid, expr) {
        if (expr === INSPECT_PAGE_EXPRESSION) {
          return {
            value: {
              href: PROJ_URL,
              title: 'Google Flow - 12月 16 - 00:14',
              h1Title: '12月 16 - 00:14',
              isProject: true,
              isHome: false,
              hasAccountBtn: true,
              hasPromptInput: true,
              hasStartGenBtn: true,
              items: currentItems,
              pending: 0,
            },
          }
        }
        if (String(expr).includes('Settings trigger')) {
          return { value: { ok: true, credits: 0, details: 'Nano Banana 3 · 2K · 16:9', settings: ['2K', '16:9'] } }
        }
        if (expr === LOCATE_SUBMIT_CONTROLS_EXPRESSION) {
          return {
            value: {
              ok: true,
              flowAgentChecked: false,
              promptText: editorValue,
              submitDisabled: !editorValue,
              promptRect: { x: 100, y: 600, width: 400, height: 24, cx: 300, cy: 612 },
              submitRect: { x: 960, y: 600, width: 32, height: 32, cx: 976, cy: 616 },
            },
          }
        }
        if (expr === CHECK_ENQUEUE_EXPRESSION) {
          return {
            value: {
              href: PROJ_URL,
              title: '12月 16 - 00:14',
              bodySample: queuedNow ? '已加入队列' : '',
              hasRecaptchaIframe: false,
              hasTurnstile: false,
              promptText: editorValue,
              queued: queuedNow,
              percent: null,
              pending: queuedNow ? 1 : 0,
              itemCount: currentItems.length,
            },
          }
        }
        if (String(expr).includes('flow-grid-tile-container')) {
          return {
            value: {
              ok: true,
              tileTag: 'FLOW-GRID-TILE-CONTAINER',
              tileRect: { x: 100, y: 100, width: 240, height: 140, cx: 220, cy: 170 },
              hasDownloadBtn: true,
              downloadBtnRect: { x: 300, y: 120, width: 28, height: 28, cx: 314, cy: 134 },
            },
          }
        }
        return { value: { ok: true, email: 'u@gmail.com', credits: 9692 } }
      },
    }

    const cdpFlow = createCdpFlow({
      browser,
      profileStore: store,
      receiptFactory: () => receipt,
      resolveOutputDir: () => dir,
      sleep: async () => {},
    })

    const q = await cdpFlow.request({ action: 'quote', mode: 'image', prompt: newTitle, projectId: 'p1' })
    await cdpFlow.request({ action: 'generate', mode: 'image', prompt: newTitle, quoteId: q.quoteId, credits: 0, projectId: 'p1' })

    // Flow 12-14 produces 2 identical-title tiles at the top of the grid!
    currentItems = [
      { title: newTitle, mode: 'image' },
      { title: newTitle, mode: 'image' },
      ...oldItems,
    ]
    const st = await cdpFlow.request({ action: 'status', projectId: 'p1' })
    assert.equal(st.images, 4)
    assert.equal(st.firstImage, newTitle)

    const tr = await cdpFlow.request({ action: 'macTrack', projectId: 'p1' })
    assert.equal(tr.stage, 'ready', '2-variant batch must resolve as ready instead of stuck in waiting')

    let savedTitle = ''
    const imp = await cdpFlow.request(
      { action: 'macImport', projectId: 'p1' },
      {
        save: async (fp, mode, title) => {
          savedTitle = title
          return { output: { path: fp, mode, title } }
        },
      },
    )
    assert.equal(savedTitle, newTitle)
    assert.equal(imp.downloadedViaCdp, true)
    assert.equal(savedReceipt, null, 'receipt must be cleared after batch import')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('v0.3.8 Flow 12-14 ensureDirectSlashMode switches /video & /image, parses 24 credits quote, and preserves command badge on submit', async () => {
  // 1. matchesSlashTriggerMode & PROMPT_INPUT_LABEL_RE
  assert.equal(matchesSlashTriggerMode('Omni 1.2 Flash\ncrop_16_9\n8 秒\nx1', 'video'), true)
  assert.equal(matchesSlashTriggerMode('Omni 1.2 Flash\ncrop_16_9\n8 秒\nx1', 'image'), false)
  assert.equal(matchesSlashTriggerMode('🍌 Nano Banana 3\ncrop_16_9\nx1', 'image'), true)
  assert.equal(matchesSlashTriggerMode('🍌 Nano Banana 3\ncrop_16_9\nx1', 'video'), false)
  assert.equal(PROMPT_INPUT_LABEL_RE.test('请描述视频内容'), true)
  assert.equal(PROMPT_INPUT_LABEL_RE.test('请描述图片内容'), true)

  // 2. ensureDirectSlashMode from default Agent composer -> /video -> switch to /image
  let activeSlash = null // null | 'video' | 'image'
  let menuOpenFor = null
  const ops = []
  const fakeCdp = {
    async clickPoint(x, y) {
      ops.push({ op: 'clickPoint', x, y })
      if (x === 420 && y === 697) {
        activeSlash = null // Remove command button clicked
      } else if (x === 659 && y === 622 && menuOpenFor) {
        activeSlash = menuOpenFor
        menuOpenFor = null
      }
    },
    async clearAndInsertText(x, y, text, opts) {
      ops.push({ op: 'clearAndInsertText', x, y, text, skipClear: Boolean(opts?.skipClear) })
      if (text === '/video') menuOpenFor = 'video'
      if (text === '/image') menuOpenFor = 'image'
    },
    async evaluate(expr) {
      if (expr === DISMISS_CHANGELOG_EXPRESSION) {
        ops.push({ op: 'dismiss' })
        return { value: { dismissed: false, confirmedGone: true } }
      }
      if (expr === INSPECT_SLASH_STATE_EXPRESSION) {
        return {
          value: {
            slashState: true,
            hasVisibleTrigger: Boolean(activeSlash),
            triggerText:
              activeSlash === 'video'
                ? 'Omni 1.2 Flash\ncrop_16_9\n8 秒\nx1'
                : activeSlash === 'image'
                  ? '🍌 Nano Banana 3\ncrop_16_9\nx1'
                  : '',
            triggerRect: activeSlash ? { cx: 1014, cy: 697, width: 180, height: 32 } : null,
            hasRemoveCommandBtn: Boolean(activeSlash),
            removeCommandRect: activeSlash ? { cx: 420, cy: 697, width: 24, height: 24 } : null,
            hasPromptInput: true,
            promptRect: { cx: 776, cy: 697, width: 420, height: 28 },
            promptText: '',
            promptAria:
              activeSlash === 'video'
                ? '请描述视频内容'
                : activeSlash === 'image'
                  ? '请描述图片内容'
                  : '描述您的目标，输入 @ 添加媒体，输入 / 直接撰写提示词',
          },
        }
      }
      if (String(expr).includes('targetCmd')) {
        if (menuOpenFor && String(expr).includes(`"/${menuOpenFor}"`)) {
          return {
            value: {
              ok: true,
              cmd: `/${menuOpenFor}`,
              text: `Direct generation · skips agent /${menuOpenFor}`,
              rect: { cx: 659, cy: 622, width: 240, height: 40 },
            },
          }
        }
        return { value: { ok: false } }
      }
      return { value: null }
    },
  }

  // Agent -> /video
  const toVideo = await ensureDirectSlashMode(fakeCdp, 'video', { sleep: async () => {} })
  assert.equal(toVideo.ok, true)
  assert.equal(toVideo.switched, true)
  assert.equal(activeSlash, 'video')
  assert.ok(ops.some((o) => o.op === 'dismiss'))
  assert.ok(ops.some((o) => o.op === 'clearAndInsertText' && o.text === '/video' && o.skipClear === true))

  // Already /video -> no-op
  const alreadyVid = await ensureDirectSlashMode(fakeCdp, 'video', { sleep: async () => {} })
  assert.equal(alreadyVid.ok, true)
  assert.equal(alreadyVid.alreadyActive, true)

  // /video -> /image (must click Remove command first!)
  const toImage = await ensureDirectSlashMode(fakeCdp, 'image', { sleep: async () => {} })
  assert.equal(toImage.ok, true)
  assert.equal(toImage.switched, true)
  assert.equal(activeSlash, 'image')
  assert.ok(ops.some((o) => o.op === 'clickPoint' && o.x === 420 && o.y === 697))
  assert.ok(ops.some((o) => o.op === 'clearAndInsertText' && o.text === '/image'))

  // 3. buildQuoteExpression('video') parses "生成将消耗 24 个点数" and captures "Omni 1.2 Flash · 16:9 · 720p · 8 秒"
  let popoverOpen = false
  const makeNode = ({ tag = 'BUTTON', role = '', aria = '', text = '', checked = false, onClick = null }) => ({
    nodeType: 1,
    tagName: tag,
    hidden: false,
    innerText: text,
    textContent: text,
    checked,
    _checked: checked,
    childNodes: [],
    getAttribute(k) {
      if (k === 'role') return role || null
      if (k === 'aria-label') return aria || null
      if (k === 'aria-checked') return role === 'radio' ? (this._checked ? 'true' : 'false') : null
      return null
    },
    hasAttribute() { return false },
    getBoundingClientRect: () => ({ left: 100, top: 100, width: 120, height: 32 }),
    querySelectorAll() { return [] },
    click() { onClick?.(this) },
  })
  const promptEl = makeNode({ tag: 'DIV', role: 'textbox', aria: '请描述视频内容', text: '' })
  const trigBtn = makeNode({
    tag: 'BUTTON',
    aria: '设置触发器',
    text: 'Omni 1.2 Flash\ncrop_16_9\n8 秒\nx1',
    onClick: () => { popoverOpen = !popoverOpen },
  })
  const modelBtn = makeNode({ tag: 'BUTTON', aria: '选择模型系列', text: 'Omni 1.2 Flash\narrow_drop_down' })
  const r169 = makeNode({ tag: 'BUTTON', role: 'radio', text: 'crop_16_9\n16:9', checked: true })
  const r720 = makeNode({ tag: 'BUTTON', role: 'radio', text: '720p', checked: true })
  const rx1 = makeNode({ tag: 'BUTTON', role: 'radio', text: 'x1', checked: true })
  const costLbl = makeNode({ tag: 'FLOW-CREDIT-COST-LABEL', text: '生成将消耗 24 个点数' })
  const overlayPane = {
    nodeType: 1,
    tagName: 'DIV',
    hidden: false,
    innerText: 'crop_16_9\n16:9\nOmni 1.2 Flash\n720p\n时长\n8 秒\nx1\n生成将消耗 24 个点数',
    textContent: 'crop_16_9\n16:9\nOmni 1.2 Flash\n720p\n时长\n8 秒\nx1\n生成将消耗 24 个点数',
    getAttribute: () => null,
    hasAttribute: () => false,
    getBoundingClientRect: () => ({ left: 500, top: 300, width: 320, height: 240 }),
    querySelectorAll(sel) {
      if (sel.includes('flow-credit-cost-label')) return [costLbl]
      return [costLbl]
    },
  }
  const quoteResult = await vm.runInNewContext(buildQuoteExpression('video'), {
    document: {
      querySelectorAll(sel) {
        if (sel.includes('textarea')) return [promptEl]
        if (sel.includes('role="radio"')) return popoverOpen ? [r169, r720, rx1] : []
        if (sel.includes('aria-haspopup')) return popoverOpen ? [modelBtn] : []
        if (sel.includes('.cdk-overlay-pane') || sel.includes('flow-prompt-box-settings')) return popoverOpen ? [overlayPane] : []
        if (sel.includes('flow-credit-cost-label')) return popoverOpen ? [costLbl] : []
        if (sel.includes('button')) return popoverOpen ? [trigBtn, modelBtn, r169, r720, rx1] : [trigBtn]
        return []
      },
      dispatchEvent() {},
    },
    getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1' }),
    KeyboardEvent: class { constructor(t, o) { this.type = t; Object.assign(this, o) } },
    setTimeout: (fn) => { fn(); return 0 },
  })
  assert.equal(quoteResult.ok, true)
  assert.equal(quoteResult.credits, 24)
  assert.equal(quoteResult.details, 'Omni 1.2 Flash · 16:9 · 720p · 8 秒')

  // 4. cdpClearAndInsertText with skipClear: true NEVER sends Backspace (preserves /video command chip)
  const cdpCalls = []
  await cdpClearAndInsertText(
    { async call(method, params) { cdpCalls.push({ method, params }); return {} } },
    776,
    697,
    'cinematic coffee steam slow motion',
    { skipClear: true, sleep: async () => {} },
  )
  assert.equal(cdpCalls.some((c) => c.method === 'Input.dispatchKeyEvent'), false, 'skipClear must NOT send Backspace')
  assert.ok(cdpCalls.some((c) => c.method === 'Input.insertText' && c.params.text === 'cinematic coffee steam slow motion'))
})
