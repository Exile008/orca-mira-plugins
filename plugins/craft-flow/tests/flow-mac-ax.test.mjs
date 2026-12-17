import test from 'node:test'
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { macScript } from '../src/engines/flow-mac-ui.mjs'
import { FLOW_ERRORS } from '../src/engines/flow-mac.mjs'
import { musicMacScript } from '../src/engines/flow-music-mac.mjs'

function nsArray(arr) {
  return {
    count: arr.length,
    objectAtIndex(i) {
      return arr[i]
    },
  }
}

function makeFlowWindowNode({
  id,
  title,
  url,
  minimized = false,
  projectTitle = 'Demo Flow Project',
  headingLevel,
  extraHeadings = [],
  extraChildren = [],
}) {
  const heading = { _id: `${id}:heading`, AXRole: 'AXHeading', AXTitle: projectTitle }
  if (headingLevel !== undefined) heading.AXValue = headingLevel
  const promptInput = { _id: `${id}:prompt`, AXRole: 'AXTextArea', AXDescription: 'What do you want to create?', AXValue: '' }
  const startBtn = { _id: `${id}:start`, AXRole: 'AXButton', AXDescription: 'Start generation', AXEnabled: false }
  const settingsBtn = { _id: `${id}:settings`, AXRole: 'AXButton', AXDescription: 'Settings trigger', AXEnabled: true }
  const agentCheck = { _id: `${id}:agent`, AXRole: 'AXCheckBox', AXDescription: 'Flow Agent', AXValue: 0 }
  const webArea = {
    _id: `${id}:doc`,
    AXRole: 'AXWebArea',
    AXURL: { absoluteString: url },
    AXChildren: [heading, ...extraHeadings, promptInput, startBtn, settingsBtn, agentCheck, ...extraChildren],
  }
  const container = {
    _id: `${id}:group`,
    AXRole: 'AXGroup',
    AXChildren: [webArea],
    _requiresEnhancedAx: true,
  }
  return {
    _id: id,
    AXRole: 'AXWindow',
    AXTitle: title,
    AXMinimized: minimized,
    AXChildren: [container],
  }
}

function makeMusicWindowNode({ id, title, url, minimized = false, profile = 'creator_one' }) {
  const profileLink = {
    _id: `${id}:profile`,
    AXRole: 'AXLink',
    AXDescription: 'Profile',
    AXURL: { absoluteString: `https://www.flowmusic.app/${profile}` },
  }
  const webArea = {
    _id: `${id}:doc`,
    AXRole: 'AXWebArea',
    AXURL: { absoluteString: url },
    AXChildren: [profileLink],
  }
  const container = {
    _id: `${id}:group`,
    AXRole: 'AXGroup',
    AXChildren: [webArea],
    _requiresEnhancedAx: true,
  }
  return {
    _id: id,
    AXRole: 'AXWindow',
    AXTitle: title,
    AXMinimized: minimized,
    AXModal: false,
    AXChildren: [container],
  }
}

function runJxaScript(script, payload, { initialEnhancedAx = false, windows = [], pid = 4242 } = {}) {
  let enhancedAx = initialEnhancedAx
  const delays = []
  const seCalls = []
  const appNode = { _id: `app:${pid}`, _isApp: true }

  const $fn = (v) => v
  $fn.NSUTF8StringEncoding = 4
  $fn.NSFileHandle = {
    fileHandleWithStandardInput: {
      readDataToEndOfFile: JSON.stringify(payload),
    },
  }
  $fn.NSString = {
    alloc: {
      initWithDataEncoding(raw) {
        return raw
      },
    },
  }
  $fn.AXIsProcessTrusted = () => true
  $fn.NSWorkspace = {
    sharedWorkspace: {
      URLForApplicationWithBundleIdentifier() {
        return { isNil: () => false, path: '/Applications/Google Chrome.app' }
      },
    },
  }
  $fn.NSRunningApplication = {
    runningApplicationsWithBundleIdentifier() {
      return nsArray([
        {
          activationPolicy: 0,
          bundleURL: { path: '/Applications/Google Chrome.app' },
          processIdentifier: pid,
          active: false,
        },
      ])
    },
  }
  $fn.AXUIElementCreateApplication = (targetPid) => {
    assert.equal(targetPid, pid)
    return appNode
  }
  $fn.CFHash = (el) => {
    let h = 0
    const s = String(el._id || '')
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0
    return h
  }
  $fn.AXUIElementCopyAttributeValue = (el, key, ref) => {
    if (el._isApp) {
      if (key === 'AXEnhancedUserInterface') {
        ref[0] = enhancedAx
        return 0
      }
      if (key === 'AXWindows') {
        ref[0] = nsArray(windows)
        return 0
      }
      return -25212
    }
    if (key === 'AXChildren') {
      if (el._requiresEnhancedAx && !enhancedAx) {
        ref[0] = nsArray([])
        return 0
      }
      ref[0] = nsArray(el.AXChildren || [])
      return 0
    }
    if (Object.hasOwn(el, key)) {
      ref[0] = el[key]
      return 0
    }
    return -25212
  }

  const sandbox = {
    ObjC: {
      import() {},
      unwrap: (v) => v,
      castRefToObject: (v) => v,
    },
    $: $fn,
    Ref: () => [null],
    delay: (sec) => {
      delays.push(sec)
    },
    Application: (name) => {
      assert.equal(name, 'System Events')
      return {
        applicationProcesses: {
          whose(filter) {
            return [
              {
                attributes: {
                  byName(attrName) {
                    return {
                      set value(val) {
                        seCalls.push({ unixId: filter.unixId, attrName, val })
                        if (filter.unixId === pid && attrName === 'AXEnhancedUserInterface') {
                          enhancedAx = Boolean(val)
                        }
                      },
                    }
                  },
                },
              },
            ]
          },
        },
      }
    },
  }

  vm.createContext(sandbox)
  vm.runInContext(script, sandbox)
  const rawResult = vm.runInContext('run()', sandbox)
  return {
    result: JSON.parse(rawResult),
    delays,
    seCalls,
    enhancedAx,
  }
}

test('flow-mac-ui.mjs and flow-music-mac.mjs embed valid JXA with AXEnhancedUserInterface auto-enable', () => {
  new vm.Script(macScript)
  new vm.Script(musicMacScript)

  assert.match(macScript, /function ensureChromeWebAx\(app,\s*pid\)/)
  assert.match(macScript, /AXEnhancedUserInterface/)
  assert.ok(
    macScript.indexOf('ensureChromeWebAx(app, pid)') < macScript.indexOf('list(app,"AXWindows")'),
    'flow-mac-ui must call ensureChromeWebAx before scanning AXWindows',
  )

  assert.match(musicMacScript, /function ensureChromeWebAx\(app,\s*pid\)/)
  assert.match(musicMacScript, /AXEnhancedUserInterface/)
  assert.ok(
    musicMacScript.indexOf('ensureChromeWebAx(app, pid)') < musicMacScript.indexOf('items(app,"AXWindows")'),
    'flow-music-mac must call ensureChromeWebAx before scanning AXWindows',
  )
})

test('flow-mac-ui auto-enables AXEnhancedUserInterface when false and skips delay when already true', () => {
  const url = 'https://flow.google.com/project/11111111-2222-3333-4444-555555555555'
  const flowWin = makeFlowWindowNode({
    id: 'win-flow-1',
    title: 'Google Flow - Demo Flow Project - Google Chrome',
    url,
  })

  const first = runJxaScript(macScript, { op: 'connect', frontOnly: true }, { initialEnhancedAx: false, windows: [flowWin] })
  assert.equal(first.result.error, undefined)
  assert.equal(first.result.ref.url, url)
  assert.equal(first.result.ref.title, 'Demo Flow Project')
  assert.equal(first.enhancedAx, true)
  assert.deepEqual(first.seCalls, [{ unixId: 4242, attrName: 'AXEnhancedUserInterface', val: true }])
  assert.deepEqual(first.delays, [0.25])

  const second = runJxaScript(macScript, { op: 'connect', frontOnly: true }, { initialEnhancedAx: true, windows: [flowWin] })
  assert.equal(second.result.error, undefined)
  assert.equal(second.result.ref.url, url)
  assert.deepEqual(second.seCalls, [])
  assert.deepEqual(second.delays, [])
})

test('flow-mac-ui connect falls back to unique non-minimized Flow window, reports MULTIPLE or CONNECT appropriately', () => {
  const url1 = 'https://flow.google.com/project/11111111-2222-3333-4444-555555555555'
  const url2 = 'https://flow.google.com/project/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee'
  const otherWin = makeFlowWindowNode({
    id: 'win-other',
    title: 'Inbox - Gmail - Google Chrome',
    url: 'https://mail.google.com/',
  })
  const flowWin1 = makeFlowWindowNode({
    id: 'win-flow-1',
    title: 'Google Flow - Project One - Google Chrome',
    url: url1,
    projectTitle: 'Project One',
  })
  const flowWin2 = makeFlowWindowNode({
    id: 'win-flow-2',
    title: 'Google Flow - Project Two - Google Chrome',
    url: url2,
    projectTitle: 'Project Two',
  })
  const minimizedFlow = makeFlowWindowNode({
    id: 'win-flow-min',
    title: 'Google Flow - Hidden - Google Chrome',
    url: url2,
    minimized: true,
    projectTitle: 'Hidden',
  })

  // 1. Front is non-Flow, exactly 1 non-minimized Flow window behind it -> auto-selects it
  const fallback = runJxaScript(
    macScript,
    { op: 'connect', frontOnly: true },
    { initialEnhancedAx: true, windows: [otherWin, minimizedFlow, flowWin1] },
  )
  assert.equal(fallback.result.error, undefined)
  assert.equal(fallback.result.ref.url, url1)
  assert.equal(fallback.result.ref.title, 'Project One')

  // 2. Front is non-Flow, 2 non-minimized Flow windows behind it -> MULTIPLE
  const multiple = runJxaScript(
    macScript,
    { op: 'connect', frontOnly: true },
    { initialEnhancedAx: true, windows: [otherWin, flowWin1, flowWin2] },
  )
  assert.deepEqual(multiple.result, { error: 'MULTIPLE' })

  // 3. Front IS a non-minimized Flow window even when another Flow window exists -> picks front
  const frontWins = runJxaScript(
    macScript,
    { op: 'connect', frontOnly: true },
    { initialEnhancedAx: true, windows: [flowWin2, flowWin1] },
  )
  assert.equal(frontWins.result.error, undefined)
  assert.equal(frontWins.result.ref.url, url2)
  assert.equal(frontWins.result.ref.title, 'Project Two')

  // 4. Only non-Flow or minimized Flow windows -> CONNECT
  const missing = runJxaScript(
    macScript,
    { op: 'connect', frontOnly: true },
    { initialEnhancedAx: true, windows: [otherWin, minimizedFlow] },
  )
  assert.deepEqual(missing.result, { error: 'CONNECT' })
})

test('flow-music-mac auto-enables AXEnhancedUserInterface when false and skips delay when already true', () => {
  const sessionUrl = 'https://www.flowmusic.app/session/11111111-2222-3333-4444-555555555555'
  const musicWin = makeMusicWindowNode({
    id: 'win-music-1',
    title: 'Google Flow Music - Session - Google Chrome',
    url: sessionUrl,
  })

  const first = runJxaScript(musicMacScript, { op: 'locate' }, { initialEnhancedAx: false, windows: [musicWin] })
  assert.equal(first.result.error, undefined)
  assert.equal(first.result.ref.url, sessionUrl)
  assert.equal(first.result.profile, 'creator_one')
  assert.equal(first.enhancedAx, true)
  assert.deepEqual(first.seCalls, [{ unixId: 4242, attrName: 'AXEnhancedUserInterface', val: true }])
  assert.deepEqual(first.delays, [0.25])

  const second = runJxaScript(musicMacScript, { op: 'locate' }, { initialEnhancedAx: true, windows: [musicWin] })
  assert.equal(second.result.error, undefined)
  assert.equal(second.result.ref.url, sessionUrl)
  assert.deepEqual(second.seCalls, [])
  assert.deepEqual(second.delays, [])
})

test('FLOW_ERRORS.CONNECT gives clear guidance for switching back to Flow tab and keeping window visible', () => {
  assert.match(FLOW_ERRORS.CONNECT, /Google Flow/)
  assert.match(FLOW_ERRORS.CONNECT, /素材库/)
  assert.match(FLOW_ERRORS.CONNECT, /最小化/)
  assert.match(FLOW_ERRORS.CONNECT, /连接当前项目/)
})

test('flow-mac-ui snapshot prefers level=1 AXHeading over date-group h2 headings and allows >1800 nodes', () => {
  const url = 'https://flow.google.com/project/22222222-3333-4444-5555-666666666666'

  // 1. Project h1 + multiple date-group h2 headings -> connects cleanly with h1 title
  const withDateGroups = makeFlowWindowNode({
    id: 'win-dated',
    title: 'Google Flow - 12月 05 - 00:26 - Google Chrome',
    url,
    projectTitle: '12月 05 - 00:26',
    headingLevel: 1,
    extraHeadings: [
      { _id: 'win-dated:h2-1', AXRole: 'AXHeading', AXTitle: '12月5日周六', AXValue: 2 },
      { _id: 'win-dated:h2-2', AXRole: 'AXHeading', AXTitle: '12月6日周日', AXValue: 2 },
    ],
  })
  const ok = runJxaScript(macScript, { op: 'connect', frontOnly: true }, { initialEnhancedAx: true, windows: [withDateGroups] })
  assert.equal(ok.result.error, undefined)
  assert.equal(ok.result.ref.title, '12月 05 - 00:26')
  assert.equal(ok.result.ref.url, url)

  // 2. Two h1 headings -> still fails with PAGE
  const twoH1 = makeFlowWindowNode({
    id: 'win-two-h1',
    title: 'Google Flow - Dup - Google Chrome',
    url,
    projectTitle: 'First H1',
    headingLevel: 1,
    extraHeadings: [{ _id: 'win-two-h1:h1-2', AXRole: 'AXHeading', AXTitle: 'Second H1', AXValue: 1 }],
  })
  const dupH1 = runJxaScript(macScript, { op: 'connect', frontOnly: true }, { initialEnhancedAx: true, windows: [twoH1] })
  assert.deepEqual(dupH1.result, { error: 'PAGE' })

  // 3. Multiple non-h1 headings (no level=1 present) -> falls back to all headings and fails with PAGE
  const onlyH2s = makeFlowWindowNode({
    id: 'win-h2-only',
    title: 'Google Flow - H2 Only - Google Chrome',
    url,
    projectTitle: '12月5日周六',
    headingLevel: 2,
    extraHeadings: [{ _id: 'win-h2-only:h2-2', AXRole: 'AXHeading', AXTitle: '12月6日周日', AXValue: 2 }],
  })
  const noH1 = runJxaScript(macScript, { op: 'connect', frontOnly: true }, { initialEnhancedAx: true, windows: [onlyH2s] })
  assert.deepEqual(noH1.result, { error: 'PAGE' })

  // 4. Large project with >1800 AX nodes (e.g. 2200 static text nodes) still succeeds under 6000 limit
  const manyNodes = Array.from({ length: 2200 }, (_, i) => ({
    _id: `win-large:txt-${i}`,
    AXRole: 'AXStaticText',
    AXValue: `tile-${i}`,
  }))
  const largeProject = makeFlowWindowNode({
    id: 'win-large',
    title: 'Google Flow - Large Library - Google Chrome',
    url,
    projectTitle: 'Large Library',
    headingLevel: 1,
    extraHeadings: [{ _id: 'win-large:h2', AXRole: 'AXHeading', AXTitle: '12月5日周六', AXValue: 2 }],
    extraChildren: manyNodes,
  })
  const largeRes = runJxaScript(macScript, { op: 'connect', frontOnly: true }, { initialEnhancedAx: true, windows: [largeProject] })
  assert.equal(largeRes.result.error, undefined)
  assert.equal(largeRes.result.ref.title, 'Large Library')
})

test('flow-mac-ui v0.3.6 credit quote regex matches "生成将消耗 0 个点数", "Will use 20 credits", "0 个点数", "100 credits", and "10 积分"', () => {
  const m = macScript.match(/s\.find\("AXLink",(\/[^/]+\/i)\)/)
  assert.ok(m, 'must define AXLink credit regex in macScript')
  const creditRe = vm.runInNewContext(m[1])
  for (const [sample, expected] of [
    ['生成将消耗 0 个点数', 0],
    ['Will use 20 credits', 20],
    ['消耗 15 积分', 15],
    ['0 个点数', 0],
    ['20 个点数', 20],
    ['1,200 個點數', 1200],
    ['100 credits', 100],
    ['10 积分', 10],
    ['5 AI credits', 5],
    ['0 點數', 0],
  ]) {
    const hit = creditRe.exec(sample)
    assert.ok(hit, `expected creditRe to match "${sample}"`)
    assert.equal(Number(hit[1].replace(/,/g, '')), expected)
  }
  assert.equal(creditRe.test('Nano Banana 3'), false)

  assert.match(macScript, /\(\?:videocam\\s\*\)\?\(\?:Video\|视频/)
  assert.match(macScript, /\(\?:image\\s\*\)\?\(\?:Image\|图片\|图像/)
})

test('flow-mac-ui v0.3.7 prompt regex matches both legacy and 12-14 Chinese/English prompt aria-labels', () => {
  const m = macScript.match(/const prompt=(\/[^\n]+\/i);/)
  assert.ok(m, 'must define prompt regex in macScript')
  const promptRe = vm.runInNewContext(m[1])
  for (const sample of [
    'What do you want to create?',
    '您希望创作什么？',
    '你想创作什么?',
    '描述您的目标，输入 @ 添加媒体，输入 / 直接撰写提示词',
    'Describe your goal, type @ to add media, type / to write a prompt directly',
    '直接撰写提示词',
    'Type / to write a prompt',
  ]) {
    assert.equal(promptRe.test(sample), true, `expected promptRe to match "${sample}"`)
  }
  assert.equal(promptRe.test('搜索项目'), false)
})
