import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import { mkdir, rm, writeFile } from 'node:fs/promises'
import { homedir, tmpdir } from 'node:os'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

import { startCraftFlowBridge } from './bridge.mjs'
import { accountBook, accountKey } from './engines/flow-account-book.mjs'
import { createFlowEngine } from './engines/flow-engine.mjs'
import { openMac } from './engines/flow-mac.mjs'
import { macProjectBookmark } from './engines/flow-mac-start.mjs'
import { createFlowMusic } from './engines/flow-music.mjs'
import { createMusicMac } from './engines/flow-music-mac.mjs'
import { macReceipt } from './engines/flow-receipt.mjs'
import { createGeminiApiService } from './engines/gemini-api.mjs'
import { extractLayersLocal, getLocalLayerExtractStatus } from './engines/layer-extract.mjs'
import { openFlowMusic } from './engines/music-file.mjs'
import { inspectFlowPackAudit, listPlazaAndWorkflows } from './engines/plaza.mjs'
import { inspectImageFile } from './engines/png-inspect.mjs'
import {
  createStudioProjectStore,
  LAYER_SLOTS,
  MAX_RGBA_LAYERS,
  MAX_TIMELINE_CLIPS,
  normalizeClip,
  normalizeLayer,
} from './engines/studio-project.mjs'
import {
  getSvgTemplate,
  inspectSvgTextNodes,
  rasterizeSvgToPng,
  sanitizeSvgXml,
  stripInternalSvgAttrs,
  SVG_TEMPLATES,
  updateSvgTextNode,
} from './engines/svg-live.mjs'
import {
  buildTimelineRenderPlan,
  getFfmpegStatus,
  probeMediaInfo,
  renderTimelineVideo,
} from './engines/timeline-compositor.mjs'
import { runFlowPack } from './engines/workflows.mjs'
import { atomicWriteJson, ensurePrivateDirSync } from './lib/fs-store.mjs'
import { defaultOrcaCliRunner, deliverToOrcaBot, listOrcaBots, resolveOrcaBin } from './lib/orca-cli.mjs'
import {
  assertAllowedMediaPath,
  DEFAULT_CHUNK_BYTES,
  DEFAULT_OUTPUT_BASE_DIR,
  defaultProjectOutputDir,
  listOutputFiles,
  normalizeProjectTitle,
  prepareMediaPreview,
  pruneEmptyDriftedDirs,
  readMediaChunk,
  saveMediaBuffer,
  saveOriginalFile,
} from './lib/outputs.mjs'

export { resolveOrcaBin }

const execFileAsync = promisify(execFile)
const PLUGIN_ID_SUFFIX = '.craft-flow'
const STATUS_BAR_ID = 'craft-flow-status'
const DEFAULT_CONFIG_DIR = join(homedir(), '.config', 'orca-craft-flow')
const DEFAULT_PROJECT_ID = 'orca_craft_flow_default'
const STORAGE_DRAFTS_KEY = 'draftsByAccount'
const STORAGE_OUTPUT_PREF_KEY = 'outputDirPref'
const GUEST_ACCOUNT_KEY = '__guest__'
const MAX_UPLOAD_BYTES = 128 * 1024 * 1024
const DEFAULT_QUOTE_TIMEOUT_MS = 35_000
const VALID_UI_TABS = new Set(['flow', 'layers', 'svg', 'plaza', 'music', 'timeline', 'outputs', 'settings'])
const VALID_STAGE_MODES = new Set(['media', '3d', 'svg', 'context'])

function withTimeout(promise, ms, message) {
  if (!(ms > 0)) return promise
  let timer = null
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        reject(Object.assign(new Error(message || '操作超时，请稍后重试。'), { code: 'TIMEOUT' }))
      }, ms)
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer)
  })
}

function defaultSharedUiState() {
  return {
    activeTab: 'flow',
    stageMode: 'media',
    mode: 'image',
    selectedOutputPath: '',
    outputsScope: 'project',
    studioProjectId: '',
    stage3d: { exploded: false, rotX: 16, rotY: -22, gap: 44 },
    updatedAt: 0,
    sourceClientId: '',
  }
}

function normalizeSharedUiState(cur, patch = {}, sourceClientId = '', timestamp = Date.now()) {
  const base = cur && typeof cur === 'object' ? cur : defaultSharedUiState()
  const next = {
    activeTab: VALID_UI_TABS.has(patch.activeTab) ? patch.activeTab : base.activeTab || 'flow',
    stageMode: VALID_STAGE_MODES.has(patch.stageMode) ? patch.stageMode : base.stageMode || 'media',
    mode: patch.mode === 'video' || patch.mode === 'image' ? patch.mode : base.mode || 'image',
    selectedOutputPath:
      typeof patch.selectedOutputPath === 'string'
        ? patch.selectedOutputPath.trim().slice(0, 1024)
        : base.selectedOutputPath || '',
    outputsScope:
      patch.outputsScope === 'all' || patch.outputsScope === 'project'
        ? patch.outputsScope
        : base.outputsScope || 'project',
    studioProjectId:
      typeof patch.studioProjectId === 'string'
        ? patch.studioProjectId.trim().slice(0, 128)
        : base.studioProjectId || '',
    stage3d: {
      exploded:
        patch.stage3d && typeof patch.stage3d.exploded === 'boolean'
          ? patch.stage3d.exploded
          : Boolean(base.stage3d?.exploded),
      rotX:
        patch.stage3d && Number.isFinite(Number(patch.stage3d.rotX))
          ? Math.max(-55, Math.min(55, Number(patch.stage3d.rotX)))
          : Number.isFinite(Number(base.stage3d?.rotX))
            ? Number(base.stage3d.rotX)
            : 16,
      rotY:
        patch.stage3d && Number.isFinite(Number(patch.stage3d.rotY))
          ? Math.max(-65, Math.min(65, Number(patch.stage3d.rotY)))
          : Number.isFinite(Number(base.stage3d?.rotY))
            ? Number(base.stage3d.rotY)
            : -22,
      gap:
        patch.stage3d && Number.isFinite(Number(patch.stage3d.gap))
          ? Math.max(0, Math.min(120, Number(patch.stage3d.gap)))
          : Number.isFinite(Number(base.stage3d?.gap))
            ? Number(base.stage3d.gap)
            : 44,
    },
    updatedAt: timestamp,
    sourceClientId: typeof sourceClientId === 'string' ? sourceClientId.slice(0, 128) : base.sourceClientId || '',
  }
  return next
}

function emptyDraft() {
  return { image: '', video: '', music: '', updatedAt: 0 }
}

function normalizeDraftMap(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [k, v] of Object.entries(raw)) {
    if (!k || !v || typeof v !== 'object') continue
    out[String(k)] = {
      image: typeof v.image === 'string' ? v.image.slice(0, 5000) : '',
      video: typeof v.video === 'string' ? v.video.slice(0, 5000) : '',
      music: typeof v.music === 'string' ? v.music.slice(0, 4000) : '',
      updatedAt: Number.isFinite(v.updatedAt) ? v.updatedAt : 0,
    }
  }
  return out
}

export function registerWorkerHandlers(orca, options = {}) {
  const configDir = options.configDir || DEFAULT_CONFIG_DIR
  const stateDir = options.stateDir || join(configDir, 'state')
  const previewCacheDir = options.previewCacheDir || join(configDir, 'preview-cache')
  const outputBaseDir = options.outputBaseDir || DEFAULT_OUTPUT_BASE_DIR
  const now = options.now || Date.now
  const orcaCli = options.orcaCli || defaultOrcaCliRunner
  const enableBridge = options.enableBridge !== false
  const writeMcpPointer = options.writeMcpPointer !== false
  const systemOpen =
    options.systemOpen ||
    (async (args) => {
      const reveal = Array.isArray(args) && args[0] === '-R'
      const target = reveal ? args[1] : args?.[0]
      if (!target) throw new Error('缺少目标文件路径。')
      if (process.platform === 'darwin') {
        await execFileAsync('/usr/bin/open', reveal ? ['-R', target] : [target], { timeout: 8000 })
      } else if (process.platform === 'win32') {
        await execFileAsync('explorer.exe', reveal ? [`/select,${target}`] : [target], { timeout: 8000 })
      } else {
        await execFileAsync('xdg-open', [reveal ? dirname(target) : target], { timeout: 8000 })
      }
    })

  ensurePrivateDirSync(stateDir)

  const book = options.book || accountBook(stateDir, atomicWriteJson)
  const bookmark = options.bookmark || macProjectBookmark(stateDir, atomicWriteJson)
  const receipt = options.receipt || macReceipt(stateDir, atomicWriteJson)

  const uiStateFile = join(stateDir, 'ui-state.json')
  const quoteTimeoutMs = options.quoteTimeoutMs ?? DEFAULT_QUOTE_TIMEOUT_MS
  let cachedSelfPluginKey = null
  let bridgeServer = null
  let lastFlowStatus = { connected: false, mac: process.platform === 'darwin' ? 'unknown' : 'unsupported' }
  let lastTrackingView = null
  let pendingQuote = null // { quoteToken, quoteId, linkId, engine, profileId, mode, prompt, credits, details, accountEmail, projectTitle, expiresAt }
  let draftsByAccount = {}
  let outputPref = { mode: 'default', customDir: '', workspacePath: '', workspaceName: '' }
  let sharedUiState = defaultSharedUiState()
  let stateLoaded = false
  let cachedBotServerMap = new Map()
  const manualUploads = new Map() // transferId -> { chunks: Buffer[], size, total, name, timer }
  const trackPollMs = options.trackPollMs ?? 3500
  let headlessTrackTimer = null
  let headlessTrackSeq = 0
  let headlessTrackInFlight = false
  let importTrackingInFlight = null

  function activeAccountKey() {
    if (lastFlowStatus?.account?.accountKey) return String(lastFlowStatus.account.accountKey)
    if (lastFlowStatus?.account?.email) {
      const k = accountKey(lastFlowStatus.account.email)
      if (k) return k
    }
    if (flowEngine.resolveActiveEngine() === 'headless') {
      const prof = flowEngine.profileStore.getActiveProfile()
      if (prof?.accountKey) return prof.accountKey
      if (prof?.id) return `profile:${prof.id}`
    }
    return GUEST_ACCOUNT_KEY
  }

  function currentProjectName() {
    return normalizeProjectTitle(lastFlowStatus?.title || '', 'Default')
  }

  function resolveActiveOutputDir() {
    if (outputPref.mode === 'workspace' && outputPref.workspacePath) {
      return join(resolve(outputPref.workspacePath), 'craft-flow-outputs')
    }
    if (outputPref.mode === 'custom' && outputPref.customDir) {
      return resolve(outputPref.customDir)
    }
    return defaultProjectOutputDir(currentProjectName(), outputBaseDir)
  }

  function allowedMediaRoots() {
    const roots = [resolveActiveOutputDir(), outputBaseDir]
    if (outputPref.workspacePath) roots.push(join(resolve(outputPref.workspacePath), 'craft-flow-outputs'))
    if (outputPref.customDir) roots.push(resolve(outputPref.customDir))
    return Array.from(new Set(roots.filter(Boolean)))
  }

  async function saveFlowOriginal(tempFile, mode, title) {
    const outputDir = resolveActiveOutputDir()
    const saved = await saveOriginalFile(tempFile, {
      outputDir,
      mode: mode === 'video' ? 'video' : 'image',
      titleHint: title || currentProjectName(),
      now: now(),
    })
    lastTrackingView = null
    sharedUiState = normalizeSharedUiState(sharedUiState, { selectedOutputPath: saved.path }, '', now())
    persistUiState()
    orca.panels.post('flow.outputSaved', { item: saved })
    void broadcastStateSync({ reason: 'output_saved', includeOutputs: true })
    void orca.host
      .call('notifications.show', {
        title: 'Craft Flow 作品已保存',
        body: `${saved.kind === 'video' ? '视频' : '图片'}已存入 ${saved.name}`,
      })
      .catch(() => {})
    return { saved: true, output: saved }
  }

  async function saveMusicOriginal(_projectId, { buffer }, title) {
    const outputDir = resolveActiveOutputDir()
    const saved = await saveMediaBuffer(buffer, {
      outputDir,
      fileNameHint: title || 'lyria_music',
      expectedKind: 'audio',
      now: now(),
    })
    sharedUiState = normalizeSharedUiState(sharedUiState, { selectedOutputPath: saved.path }, '', now())
    persistUiState()
    orca.panels.post('flow.outputSaved', { item: saved })
    void broadcastStateSync({ reason: 'music_saved', includeOutputs: true })
    void orca.host
      .call('notifications.show', {
        title: 'Flow Music 配乐已保存',
        body: `MP3 已存入 ${saved.name}`,
      })
      .catch(() => {})
    return { saved: true, output: saved }
  }

  const flowEngine =
    options.flowEngine ||
    createFlowEngine({
      configDir,
      stateDir,
      profileStore: options.profileStore,
      browser: options.browser,
      headlessFlow: options.headlessFlow,
      chromeFlow: options.flow,
      flowRun: options.flowRun,
      flowOpen: options.flowOpen || openMac,
      flowWatch: options.flowWatch,
      now,
      sleep: options.sleep,
      bookmark,
      receipt,
      book,
      resolveOutputDir: resolveActiveOutputDir,
      log: (m) => orca.log?.(m),
      idleReapMs: options.idleReapMs,
      ...(options.loginPollMs !== undefined ? { loginPollMs: options.loginPollMs } : {}),
      ...(options.loginWatchTimeoutMs !== undefined ? { loginWatchTimeoutMs: options.loginWatchTimeoutMs } : {}),
    })
  const flow = flowEngine

  async function handleEngineLoginEvent(ev) {
    if (!ev || typeof ev !== 'object') return
    await loadPersistedState()
    if (ev.type === 'login_succeeded' && ev.status) {
      pendingQuote = null
      lastFlowStatus = ev.status
      updateStatusBar()
      const acctKey = activeAccountKey()
      const projects = Array.isArray(ev.projects)
        ? ev.projects
        : Array.isArray(ev.status?.projects)
          ? ev.status.projects
          : []
      const message = ev.message || '登录成功，已自动切入后台静默并加载项目！'
      orca.panels.post('craft-flow.engineUpdate', {
        type: 'login_succeeded',
        status: lastFlowStatus,
        engine: ev.engine,
        projects,
        accountKey: acctKey,
        draft: getDraftForAccount(acctKey),
        outputDir: resolveActiveOutputDir(),
        message,
      })
      void orca.host
        .call('notifications.show', {
          title: 'Craft Flow 已切入后台静默',
          body: message,
        })
        .catch(() => {})
      return
    }
    if (ev.type === 'login_verification') {
      lastFlowStatus = {
        ...lastFlowStatus,
        connected: false,
        engine: 'headless',
        needsVerification: true,
        errorCode: 'NEED_VERIFICATION',
        error: ev.message || '检测到 Google 安全验证，请在弹窗中完成验证。',
      }
      updateStatusBar()
      orca.panels.post('craft-flow.engineUpdate', {
        type: 'login_verification',
        status: lastFlowStatus,
        engine: ev.engine,
        projects: [],
        message: ev.message || '',
      })
      return
    }
    updateStatusBar()
    orca.panels.post('craft-flow.engineUpdate', {
      type: ev.type || 'engine_update',
      status: lastFlowStatus,
      engine: ev.engine,
      projects: Array.isArray(ev.projects) ? ev.projects : [],
      message: ev.message || '',
    })
  }
  flowEngine.setLoginEventListener?.(handleEngineLoginEvent)

  const music =
    options.music ||
    createFlowMusic({
      directory: stateDir,
      verifyProject: () => {},
      save: saveMusicOriginal,
      mac: options.musicMac || createMusicMac(),
      now,
      watch: options.musicWatch,
      results: options.musicResults,
    })

  const studioStore =
    options.studioStore ||
    createStudioProjectStore({
      configDir,
      now,
    })

  const geminiApi =
    options.geminiApi ||
    createGeminiApiService({
      orca,
      fetchFn: options.fetchFn || globalThis.fetch,
      now,
    })

  const workflowSrcRoot = options.workflowSrcRoot || undefined
  const userWorkflowsDir = options.userWorkflowsDir || join(configDir, 'user-workflows')
  const timelineExecFile = options.timelineExecFile || undefined
  const workflowExecFile = options.workflowExecFile || undefined
  const svgExecFile = options.svgExecFile || undefined
  const layerExtractLocalFn = options.extractLayersLocal || extractLayersLocal

  async function loadPersistedState() {
    if (stateLoaded) return
    stateLoaded = true
    try {
      const savedDrafts = await orca.storage.get(STORAGE_DRAFTS_KEY)
      draftsByAccount = normalizeDraftMap(savedDrafts)
    } catch {}
    try {
      const savedPref = await orca.storage.get(STORAGE_OUTPUT_PREF_KEY)
      if (savedPref && typeof savedPref === 'object') {
        outputPref = {
          mode: ['default', 'workspace', 'custom'].includes(savedPref.mode) ? savedPref.mode : 'default',
          customDir: typeof savedPref.customDir === 'string' ? savedPref.customDir : '',
          workspacePath: typeof savedPref.workspacePath === 'string' ? savedPref.workspacePath : '',
          workspaceName: typeof savedPref.workspaceName === 'string' ? savedPref.workspaceName : '',
        }
      }
    } catch {}
    try {
      if (existsSync(uiStateFile)) {
        const parsed = JSON.parse(readFileSync(uiStateFile, 'utf8'))
        if (parsed && typeof parsed === 'object') {
          sharedUiState = normalizeSharedUiState(defaultSharedUiState(), parsed, parsed.sourceClientId || '', Number(parsed.updatedAt) || 0)
        }
      }
    } catch {}
  }

  function persistUiState() {
    try {
      atomicWriteJson(uiStateFile, sharedUiState)
    } catch {}
  }

  function getPublicPendingQuote(engineObj = null) {
    if (!pendingQuote) return null
    if (pendingQuote.expiresAt <= now()) {
      pendingQuote = null
      return null
    }
    const activeEngine = engineObj?.activeEngine || flowEngine.resolveActiveEngine()
    const activeProfileId = engineObj?.activeProfileId || flowEngine.profileStore.getState().activeProfileId
    const matches =
      pendingQuote.linkId === lastFlowStatus?.linkId &&
      pendingQuote.engine === activeEngine &&
      (pendingQuote.engine !== 'headless' || pendingQuote.profileId === activeProfileId)
    if (!matches) return null
    return {
      quoteToken: pendingQuote.quoteToken,
      mode: pendingQuote.mode,
      engine: pendingQuote.engine,
      profileId: pendingQuote.profileId,
      credits: pendingQuote.credits,
      details: pendingQuote.details,
      expiresAt: pendingQuote.expiresAt,
      accountEmail: pendingQuote.accountEmail,
      projectTitle: pendingQuote.projectTitle,
    }
  }

  async function resolveSelectedOutputMeta(selectedPath, listedItems = []) {
    const cleanPath = typeof selectedPath === 'string' ? selectedPath.trim() : ''
    if (!cleanPath) return null
    const existing = Array.isArray(listedItems) ? listedItems.find((it) => it && it.path === cleanPath) : null
    if (existing) return existing
    try {
      const checked = await assertAllowedMediaPath(cleanPath, allowedMediaRoots())
      return {
        id: cleanPath.slice(-16),
        name: checked.realPath.split('/').pop() || checked.realPath,
        path: checked.realPath,
        kind: checked.kind,
        mimeType: checked.mimeType,
        size: checked.stat.size,
        mtimeMs: checked.stat.mtimeMs,
      }
    } catch {
      return null
    }
  }

  async function broadcastStateSync({
    sourceClientId = '',
    reason = '',
    includeOutputs = false,
    outputsData = null,
    studioProject = null,
    engine = null,
  } = {}) {
    try {
      await loadPersistedState()
      const eng = engine || (await flowEngine.getEngineStatus().catch(() => null))
      const acctKey = activeAccountKey()
      let projView = studioProject
      if (!projView) {
        try {
          projView = enrichProjectView(studioStore.getProject(sharedUiState.studioProjectId || undefined))
        } catch {
          projView = null
        }
      }
      let outputsPayload = outputsData
      if (includeOutputs && !outputsPayload) {
        outputsPayload = await listOutputsInfo({ kind: 'all', limit: 80, scope: sharedUiState.outputsScope }).catch(() => null)
      }
      const selectedOutput = await resolveSelectedOutputMeta(
        sharedUiState.selectedOutputPath,
        outputsPayload?.items || [],
      )
      const payload = {
        sourceClientId: String(sourceClientId || ''),
        reason: String(reason || ''),
        updatedAt: now(),
        uiState: { ...sharedUiState },
        status: lastFlowStatus,
        ...(eng ? { engine: eng } : {}),
        tracking: lastTrackingView,
        pendingQuote: getPublicPendingQuote(eng),
        accountKey: acctKey,
        draft: getDraftForAccount(acctKey),
        outputDir: resolveActiveOutputDir(),
        outputPref,
        ...(outputsPayload ? { outputs: outputsPayload } : {}),
        ...(selectedOutput ? { selectedOutput } : {}),
        ...(projView ? { studioProject: projView } : {}),
        studioProjects: studioStore.listProjects().projects || [],
      }
      orca.panels.post('craft-flow.stateSync', payload)
      return payload
    } catch {
      return null
    }
  }

  async function persistDrafts() {
    await orca.storage.set(STORAGE_DRAFTS_KEY, draftsByAccount).catch(() => {})
  }

  async function persistOutputPref() {
    await orca.storage.set(STORAGE_OUTPUT_PREF_KEY, outputPref).catch(() => {})
  }

  function getDraftForAccount(key = activeAccountKey()) {
    return draftsByAccount[key] ? { ...draftsByAccount[key] } : emptyDraft()
  }

  async function setDraftForAccount(key, patch) {
    await loadPersistedState()
    const targetKey = String(key || activeAccountKey() || GUEST_ACCOUNT_KEY)
    const cur = draftsByAccount[targetKey] || emptyDraft()
    draftsByAccount[targetKey] = {
      image: typeof patch.image === 'string' ? patch.image.slice(0, 5000) : cur.image,
      video: typeof patch.video === 'string' ? patch.video.slice(0, 5000) : cur.video,
      music: typeof patch.music === 'string' ? patch.music.slice(0, 4000) : cur.music,
      updatedAt: now(),
    }
    await persistDrafts()
    return { accountKey: targetKey, draft: { ...draftsByAccount[targetKey] } }
  }

  function updateStatusBar() {
    let text = 'Craft Flow (非官方)'
    let tone = 'neutral'
    let tooltip = '打开 Craft Flow 非官方社区创作台 (Cmd+Option+F)'

    if (lastTrackingView?.tracking) {
      const pct = Number.isInteger(lastTrackingView.percent) ? ` ${lastTrackingView.percent}%` : ''
      const stageLabel =
        lastTrackingView.stage === 'ready'
          ? '待取回'
          : lastTrackingView.stage === 'queued'
            ? '排队中'
            : `生成中${pct}`
      text = `Flow · ${stageLabel}`
      tone = 'accent'
      tooltip = `Google Flow 任务进行中（${stageLabel}），点击打开面板查看`
    } else if (lastFlowStatus?.recovery) {
      text = 'Flow · 待找回'
      tone = 'warning'
      tooltip = '有未核对的 Google Flow 生成记录，点击打开面板找回原件（不会重复扣点）'
    } else if (flowEngine.isWatchingLogin?.()) {
      text = 'Flow · 等待登录'
      tone = 'accent'
      tooltip = '正在自动检测 Google Flow 登录状态，登录完成后将自动关窗切入后台静默'
    } else if (lastFlowStatus?.needsVerification) {
      text = 'Flow · 需弹窗验证'
      tone = 'warning'
      tooltip = 'Google 需要人机校验或安全验证，点击打开面板弹窗亲自处理'
    } else if (lastFlowStatus?.mac === 'permission') {
      text = 'Flow · 需辅助功能权限'
      tone = 'warning'
      tooltip = '请在 macOS 系统设置 → 隐私与安全性 → 辅助功能 中授权 Orca'
    } else if (lastFlowStatus?.connected) {
      const credits = lastFlowStatus?.account?.credits
      const engTag = lastFlowStatus?.engine === 'headless' ? '后台' : ''
      text = Number.isSafeInteger(credits)
        ? `Flow${engTag ? '·' + engTag : ''} · ${credits} 积分`
        : engTag
          ? 'Flow · 后台静默'
          : 'Flow · 已连接'
      tone = 'neutral'
      tooltip = `已连接 ${lastFlowStatus.title || 'Google Flow'}${lastFlowStatus?.account?.email ? ` (${lastFlowStatus.account.email})` : ''}`
    } else {
      const activeEng = flowEngine.resolveActiveEngine()
      const activeProf = flowEngine.profileStore.getActiveProfile()
      if (activeEng === 'headless' && activeProf?.loggedIn) {
        text = 'Flow · 后台待命'
        tooltip = '后台静默引擎已休眠待命，查价或刷新时自动秒启'
      } else {
        text = activeEng === 'headless' ? 'Flow · 待登录' : 'Flow · 未连接'
      }
      tone = 'neutral'
    }

    void orca.host.call('statusBar.update', { id: STATUS_BAR_ID, text, tone, tooltip }).catch(() => {})
  }

  async function resolveSelfPluginKey() {
    if (cachedSelfPluginKey) return cachedSelfPluginKey
    try {
      const res = await orcaCli(['plugin', 'list', '--json'], 6000)
      const list = res.ok && Array.isArray(res.data?.result?.plugins) ? res.data.result.plugins : []
      const match = list.find((p) => typeof p?.pluginKey === 'string' && p.pluginKey.endsWith(PLUGIN_ID_SUFFIX))
      if (match?.pluginKey) {
        cachedSelfPluginKey = String(match.pluginKey)
        return cachedSelfPluginKey
      }
    } catch {}
    return `local${PLUGIN_ID_SUFFIX}`
  }

  // --- Shared Core Service (used by both Panel RPC and HMAC Bridge / MCP) ---

  async function ensureHeadlessReady({ requireProject = true, forceWake = false } = {}) {
    await loadPersistedState()
    const engineBefore = await flowEngine.getEngineStatus()
    if (engineBefore.activeEngine !== 'headless') {
      return { woke: false, status: lastFlowStatus, engine: engineBefore }
    }
    const activeProfile = engineBefore.activeProfile
    if (!activeProfile?.loggedIn) {
      return { woke: false, status: lastFlowStatus, engine: engineBefore }
    }
    const needsProject = requireProject && Boolean(lastFlowStatus?.onHome)
    const disconnected =
      !lastFlowStatus?.connected ||
      !lastFlowStatus?.linkId ||
      lastFlowStatus?.engine !== 'headless' ||
      lastFlowStatus?.profileId !== engineBefore.activeProfileId ||
      !engineBefore.headlessRunning ||
      needsProject

    if (!forceWake && !disconnected) {
      return { woke: false, status: lastFlowStatus, engine: engineBefore }
    }

    try {
      const woken = await flowEngine.ensureHeadlessReady({
        profileId: engineBefore.activeProfileId,
        projectId: DEFAULT_PROJECT_ID,
        requireProject,
      })
      if (woken?.status) {
        lastFlowStatus = woken.status
      }
      const engineAfter = woken?.engine || (await flowEngine.getEngineStatus())
      if (!lastFlowStatus?.recovery && !lastFlowStatus?.canTrack) {
        lastTrackingView = null
      }
      updateStatusBar()
      const acctKey = activeAccountKey()
      orca.panels.post('craft-flow.engineUpdate', {
        type: 'headless_ready',
        status: lastFlowStatus,
        engine: engineAfter,
        projects: Array.isArray(lastFlowStatus?.projects) ? lastFlowStatus.projects : [],
        accountKey: acctKey,
        draft: getDraftForAccount(acctKey),
        outputDir: resolveActiveOutputDir(),
      })
      return { woke: true, status: lastFlowStatus, engine: engineAfter }
    } catch (err) {
      const errCode = err?.code || ''
      if (errCode === 'NEED_VERIFICATION' || errCode === 'NEED_LOGIN') {
        lastFlowStatus = {
          connected: false,
          engine: 'headless',
          profileId: engineBefore.activeProfileId,
          mac: 'ready',
          needsVerification: errCode === 'NEED_VERIFICATION',
          needsLogin: errCode === 'NEED_LOGIN',
          errorCode: errCode,
          error: String(err?.message || err),
        }
        updateStatusBar()
        const engineAfter = await flowEngine.getEngineStatus().catch(() => engineBefore)
        orca.panels.post('craft-flow.engineUpdate', {
          type: errCode === 'NEED_VERIFICATION' ? 'login_verification' : 'engine_update',
          status: lastFlowStatus,
          engine: engineAfter,
          projects: [],
          message: String(err?.message || err),
        })
      }
      throw err
    }
  }

  async function queryStatus({ refresh = false } = {}) {
    await loadPersistedState()
    const engineBefore = await flowEngine.getEngineStatus()
    const engineChanged = Boolean(lastFlowStatus?.engine && lastFlowStatus.engine !== engineBefore.activeEngine)
    if (refresh || engineChanged || !lastFlowStatus || lastFlowStatus.mac === 'unknown') {
      try {
        if (engineBefore.activeEngine === 'headless' && engineBefore.activeProfile?.loggedIn) {
          await ensureHeadlessReady({
            requireProject: false,
            forceWake: refresh || engineChanged || !engineBefore.headlessRunning,
          })
        } else {
          lastFlowStatus = await flow.request({ action: 'status', projectId: DEFAULT_PROJECT_ID })
        }
      } catch (err) {
        const errCode = err?.code || err?.macCode || ''
        lastFlowStatus = {
          connected: false,
          engine: engineBefore.activeEngine,
          ...(engineBefore.activeEngine === 'headless' ? { profileId: engineBefore.activeProfileId } : {}),
          mac: err?.macCode === 'PERMISSION' ? 'permission' : 'error',
          needsVerification: errCode === 'NEED_VERIFICATION',
          needsLogin: errCode === 'NEED_LOGIN',
          errorCode: errCode || undefined,
          error: String(err?.message || err),
        }
      }
      if (!lastFlowStatus?.recovery && !lastFlowStatus?.canTrack) {
        lastTrackingView = null
      }
      updateStatusBar()
    }
    const engine = await flowEngine.getEngineStatus()
    const acctKey = activeAccountKey()
    const validQuote = getPublicPendingQuote(engine)
    const musicPending = music.peekPending ? music.peekPending(DEFAULT_PROJECT_ID) : null
    return {
      status: lastFlowStatus,
      engine,
      tracking: lastTrackingView,
      pendingQuote: validQuote,
      accountKey: acctKey,
      draft: getDraftForAccount(acctKey),
      outputDir: resolveActiveOutputDir(),
      outputPref,
      musicPending,
      uiState: { ...sharedUiState },
    }
  }

  async function listAccountsInfo({ live = false } = {}) {
    await loadPersistedState()
    const engine = await flowEngine.getEngineStatus()
    const headlessProfiles = (engine.profiles || []).map((p) => {
      const k = p.accountKey || `profile:${p.id}`
      const d = draftsByAccount[k]
      return {
        source: 'headless',
        profileId: p.id,
        label: p.label,
        maskedEmail: p.maskedEmail || '',
        email: p.maskedEmail || '',
        accountKey: k,
        loggedIn: Boolean(p.loggedIn),
        current: engine.activeEngine === 'headless' && p.id === engine.activeProfileId,
        activeProfile: p.id === engine.activeProfileId,
        lastProjectUrl: p.lastProjectUrl || '',
        lastProjectTitle: p.lastProjectTitle || '',
        updatedAt: p.updatedAt || 0,
        hasImageDraft: Boolean(d?.image?.trim()),
        hasVideoDraft: Boolean(d?.video?.trim()),
        imageDraftChars: d?.image?.length || 0,
        videoDraftChars: d?.video?.length || 0,
      }
    })

    const saved = book.list()
    if (live && engine.activeEngine === 'chrome' && lastFlowStatus?.connected && lastFlowStatus?.linkId) {
      const res = await flow.request({
        action: 'macAccounts',
        linkId: lastFlowStatus.linkId,
        projectId: DEFAULT_PROJECT_ID,
      })
      const enriched = (res.accounts || []).map((a) => {
        const k = a.accountKey || accountKey(a.email) || ''
        const d = k ? draftsByAccount[k] : null
        return {
          ...a,
          source: 'chrome',
          accountKey: k,
          hasImageDraft: Boolean(d?.image?.trim()),
          hasVideoDraft: Boolean(d?.video?.trim()),
          imageDraftChars: d?.image?.length || 0,
          videoDraftChars: d?.video?.length || 0,
        }
      })
      return {
        live: true,
        activeEngine: engine.activeEngine,
        profiles: headlessProfiles,
        accounts: enriched,
        incomplete: Boolean(res.incomplete),
      }
    }
    const currentKey = activeAccountKey()
    return {
      live: false,
      activeEngine: engine.activeEngine,
      profiles: headlessProfiles,
      accounts: saved.map((row) => {
        const d = draftsByAccount[row.key]
        return {
          source: 'chrome',
          accountKey: row.key,
          email: row.label,
          url: row.url,
          current: engine.activeEngine === 'chrome' && row.key === currentKey,
          remembered: true,
          hasImageDraft: Boolean(d?.image?.trim()),
          hasVideoDraft: Boolean(d?.video?.trim()),
          imageDraftChars: d?.image?.length || 0,
          videoDraftChars: d?.video?.length || 0,
        }
      }),
    }
  }

  async function checkQuote({ mode, prompt, sourceClientId = '' }) {
    return await withTimeout(
      (async () => {
        await loadPersistedState()
        const cleanMode = mode === 'video' ? 'video' : mode === 'image' ? 'image' : ''
        const cleanPrompt = typeof prompt === 'string' ? prompt.trim() : ''
        if (!cleanMode) throw new Error('生成类型仅支持 image 或 video。')
        if (!cleanPrompt || cleanPrompt.length > 5000) throw new Error('提示词长度需在 1–5000 字符之间。')

        const currentEngine = flowEngine.resolveActiveEngine()
        const currentProfileId = flowEngine.profileStore.getState().activeProfileId
        if (currentEngine === 'headless') {
          const activeProf = flowEngine.profileStore.getActiveProfile()
          if (activeProf?.loggedIn) {
            await ensureHeadlessReady({ requireProject: true })
          }
        }
        if (!lastFlowStatus?.connected || !lastFlowStatus?.linkId || lastFlowStatus?.engine !== currentEngine) {
          lastFlowStatus = await flow.request({ action: 'status', projectId: DEFAULT_PROJECT_ID })
        }
        if (!lastFlowStatus?.connected || !lastFlowStatus?.linkId) {
          throw new Error(
            currentEngine === 'headless'
              ? '后台静默账号尚未就绪，请先弹窗登录并选择一个 Google Flow 项目。'
              : '尚未连接 Chrome 中的 Google Flow 项目，请先在面板点击「连接当前项目」。',
          )
        }

        pendingQuote = null
        const quoted = await flow.request({
          action: 'quote',
          linkId: lastFlowStatus.linkId,
          projectId: DEFAULT_PROJECT_ID,
          mode: cleanMode,
          prompt: cleanPrompt,
        })
        lastFlowStatus = { ...lastFlowStatus, ...quoted }
        const quoteToken = `qt_${randomUUID()}`
        const expiresAt = quoted.expiresAt || now() + 120_000
        pendingQuote = {
          quoteToken,
          quoteId: quoted.quoteId,
          linkId: quoted.linkId || lastFlowStatus.linkId,
          engine: currentEngine,
          profileId: currentEngine === 'headless' ? currentProfileId : '',
          mode: cleanMode,
          prompt: cleanPrompt,
          credits: quoted.credits,
          details: quoted.details,
          accountEmail: quoted.account?.email || lastFlowStatus.account?.email || '',
          projectTitle: normalizeProjectTitle(quoted.title || lastFlowStatus.title || '', quoted.title || lastFlowStatus.title || ''),
          expiresAt,
        }
        sharedUiState = normalizeSharedUiState(sharedUiState, { mode: cleanMode }, sourceClientId, now())
        persistUiState()
        await setDraftForAccount(activeAccountKey(), { [cleanMode]: cleanPrompt })
        updateStatusBar()
        const latestEngine = await flowEngine.getEngineStatus()
        orca.panels.post('flow.stateChanged', { status: lastFlowStatus, engine: latestEngine, pendingQuote })
        void broadcastStateSync({ sourceClientId, reason: 'quote', engine: latestEngine })
        return {
          quoteToken,
          mode: cleanMode,
          engine: currentEngine,
          profileId: pendingQuote.profileId,
          credits: pendingQuote.credits,
          details: pendingQuote.details,
          accountEmail: pendingQuote.accountEmail,
          accountCredits: quoted.account?.credits ?? lastFlowStatus.account?.credits ?? null,
          projectTitle: pendingQuote.projectTitle,
          outputDir: resolveActiveOutputDir(),
          expiresAt,
          expiresInSec: Math.max(0, Math.round((expiresAt - now()) / 1000)),
          note: '已完成查价，尚未提交、尚未扣点。请核对账号、模型与积分后，在 2 分钟内确认生成。',
        }
      })(),
      quoteTimeoutMs,
      `查价超时（超过 ${Math.round(quoteTimeoutMs / 1000)} 秒），请点击「刷新」核对页面状态后重试。`,
    )
  }

  async function submitGeneration({ quoteToken, confirmed, trackInPanel = true }) {
    if (confirmed !== true) {
      throw Object.assign(
        new Error('安全拦截：必须明确确认（confirmed: true）才会提交 Google Flow 生成。请先查价并向用户确认。'),
        { code: 'CONFIRMATION_REQUIRED' },
      )
    }
    const token = typeof quoteToken === 'string' ? quoteToken.trim() : ''
    const q = pendingQuote
    if (!token || !q || q.quoteToken !== token) {
      throw Object.assign(
        new Error('安全拦截：报价令牌无效或已被使用。请重新查价并确认，绝不自动重试扣点。'),
        { code: 'INVALID_QUOTE_TOKEN' },
      )
    }
    if (now() >= q.expiresAt) {
      pendingQuote = null
      throw Object.assign(
        new Error('安全拦截：报价已超过 2 分钟有效期。请重新查价确认后再提交。'),
        { code: 'QUOTE_EXPIRED' },
      )
    }
    const activeEngine = flowEngine.resolveActiveEngine()
    const activeProfileId = flowEngine.profileStore.getState().activeProfileId
    if (q.engine !== activeEngine || (q.engine === 'headless' && q.profileId !== activeProfileId)) {
      pendingQuote = null
      throw Object.assign(
        new Error('安全拦截：当前引擎或账号 Profile 已切换，原报价令牌已自动作废，请重新查价确认后再提交。'),
        { code: 'ENGINE_OR_PROFILE_CHANGED' },
      )
    }
    // One-time token: consume immediately before submitting so it can never be replayed.
    pendingQuote = null

    const result = await flow.request(
      {
        action: 'generate',
        linkId: q.linkId,
        projectId: DEFAULT_PROJECT_ID,
        mode: q.mode,
        prompt: q.prompt,
        quoteId: q.quoteId,
        credits: q.credits,
        trackInPanel: trackInPanel !== false,
      },
      {
        save: saveFlowOriginal,
        progress: (done, total, label) => {
          orca.panels.post('flow.progress', { done, total, label })
        },
      },
    )
    if (result?.tracking) {
      lastTrackingView = result
    }
    updateStatusBar()
    orca.panels.post('flow.stateChanged', { status: lastFlowStatus, tracking: lastTrackingView, pendingQuote: null })
    void broadcastStateSync({ reason: 'submit' })
    if (result?.tracking && result.engine === 'headless' && trackInPanel !== false) {
      startHeadlessTrackPoller(result)
    }
    return result
  }

  function stopHeadlessTrackPoller() {
    headlessTrackSeq++
    if (headlessTrackTimer) {
      clearTimeout(headlessTrackTimer)
      headlessTrackTimer = null
    }
  }

  async function importTrackingItem() {
    if (importTrackingInFlight) return await importTrackingInFlight
    const promise = (async () => {
      if (!lastFlowStatus?.recovery) {
        lastFlowStatus = await flow.request({ action: 'status', projectId: DEFAULT_PROJECT_ID })
      }
      if (!lastFlowStatus?.recovery) throw new Error('当前没有待取回的排队任务。')
      const res = await flow.request(
        {
          action: 'macImport',
          linkId: lastFlowStatus.linkId,
          projectId: DEFAULT_PROJECT_ID,
          mode: lastFlowStatus.recovery.mode,
        },
        { save: saveFlowOriginal },
      )
      stopHeadlessTrackPoller()
      lastTrackingView = null
      lastFlowStatus = await flow.request({ action: 'status', projectId: DEFAULT_PROJECT_ID }).catch(() => lastFlowStatus)
      updateStatusBar()
      orca.panels.post('flow.stateChanged', { status: lastFlowStatus, tracking: null, pendingQuote: null })
      void broadcastStateSync({ reason: 'import_tracking', includeOutputs: true })
      return res
    })().finally(() => {
      if (importTrackingInFlight === promise) {
        importTrackingInFlight = null
      }
    })
    importTrackingInFlight = promise
    return await promise
  }

  function startHeadlessTrackPoller(initialView) {
    stopHeadlessTrackPoller()
    if (!(trackPollMs > 0) || !initialView?.tracking || flowEngine.resolveActiveEngine() !== 'headless') return
    const seq = headlessTrackSeq

    const scheduleNext = () => {
      if (seq !== headlessTrackSeq) return
      headlessTrackTimer = setTimeout(tick, trackPollMs)
      headlessTrackTimer.unref?.()
    }

    const tick = async () => {
      if (seq !== headlessTrackSeq) return
      if (headlessTrackInFlight) {
        scheduleNext()
        return
      }
      if (!lastTrackingView?.tracking || (lastTrackingView.expires && now() >= lastTrackingView.expires)) {
        stopHeadlessTrackPoller()
        return
      }
      if (flowEngine.resolveActiveEngine() !== 'headless') {
        stopHeadlessTrackPoller()
        return
      }
      headlessTrackInFlight = true
      try {
        const view = await flow.request({
          action: 'macTrack',
          linkId: lastFlowStatus?.linkId,
          projectId: DEFAULT_PROJECT_ID,
          mode: lastTrackingView.mode,
        })
        if (seq !== headlessTrackSeq) return
        if (!view?.tracking) {
          stopHeadlessTrackPoller()
          lastTrackingView = null
          lastFlowStatus = await flow.request({ action: 'status', projectId: DEFAULT_PROJECT_ID }).catch(() => lastFlowStatus)
          updateStatusBar()
          orca.panels.post('flow.stateChanged', { status: lastFlowStatus, tracking: null, pendingQuote: null })
          return
        }
        lastTrackingView = view
        updateStatusBar()
        orca.panels.post('flow.stateChanged', { status: lastFlowStatus, tracking: lastTrackingView, pendingQuote: null })
        void broadcastStateSync({ reason: 'tracking_tick' })

        if (view.stage === 'ready') {
          stopHeadlessTrackPoller()
          orca.panels.post('flow.progress', { done: 95, total: 100, label: 'Google Flow · 作品已生成，正在自动下载原件…' })
          try {
            await importTrackingItem()
          } catch (dlErr) {
            orca.log?.(`craft-flow auto-download failed: ${dlErr?.message || dlErr}`)
            orca.panels.post('flow.stateChanged', { status: lastFlowStatus, tracking: lastTrackingView, pendingQuote: null })
          }
          return
        }
      } catch (err) {
        if (err?.code === 'CHANGED' || err?.code === 'NEED_LOGIN' || err?.code === 'NEED_VERIFICATION') {
          stopHeadlessTrackPoller()
          if (err?.code === 'CHANGED') {
            lastTrackingView = null
            updateStatusBar()
            orca.panels.post('flow.stateChanged', { status: lastFlowStatus, tracking: null, pendingQuote: null })
          }
          return
        }
        // Transient BUSY or poll hiccup: retry on next tick
      } finally {
        headlessTrackInFlight = false
        if (seq === headlessTrackSeq) {
          scheduleNext()
        }
      }
    }

    scheduleNext()
  }

  async function checkRecovery({ mode = 'auto' } = {}) {
    if (flowEngine.resolveActiveEngine() === 'headless' && flowEngine.profileStore.getActiveProfile()?.loggedIn) {
      await ensureHeadlessReady({ requireProject: false, forceWake: true })
    } else {
      lastFlowStatus = await flow.request({ action: 'status', projectId: DEFAULT_PROJECT_ID })
      updateStatusBar()
    }
    const engine = await flowEngine.getEngineStatus()
    if (!lastFlowStatus?.recovery) {
      return { hasRecovery: false, status: lastFlowStatus, engine, message: '当前没有排队中或待找回的 Google Flow 任务。' }
    }
    const recMode = lastFlowStatus.recovery.mode
    const linkId = lastFlowStatus.linkId
    const wantTrack = mode === 'track' || (mode === 'auto' && lastFlowStatus.canTrack)
    if (wantTrack && lastFlowStatus.canTrack) {
      const view = await flow.request({
        action: 'macTrack',
        linkId,
        projectId: DEFAULT_PROJECT_ID,
        mode: recMode,
      })
      lastTrackingView = view
      updateStatusBar()
      return { hasRecovery: true, kind: 'tracking', tracking: view, status: lastFlowStatus, engine: await flowEngine.getEngineStatus() }
    }
    const rev = await flow.request({
      action: 'macReview',
      linkId,
      projectId: DEFAULT_PROJECT_ID,
      mode: recMode,
    })
    return {
      hasRecovery: true,
      kind: 'review',
      linkId,
      mode: recMode,
      review: rev.review,
      reviewUntil: lastFlowStatus.reviewUntil,
      status: lastFlowStatus,
      engine: await flowEngine.getEngineStatus(),
    }
  }

  async function collectItem({ source = 'recovery', taskId = '', mediaTitle = '', mediaIndex = 0, mode } = {}) {
    if (flowEngine.resolveActiveEngine() === 'headless' && flowEngine.profileStore.getActiveProfile()?.loggedIn) {
      await ensureHeadlessReady({ requireProject: source === 'latest' })
    }
    if (source === 'tracking') {
      return await importTrackingItem()
    }
    if (source === 'latest') {
      if (!lastFlowStatus?.connected || !lastFlowStatus?.linkId) {
        throw new Error(
          flowEngine.resolveActiveEngine() === 'headless'
            ? '后台静默账号尚未就绪，请先弹窗登录并选择一个 Google Flow 项目。'
            : '请先连接 Chrome 中的 Google Flow 项目。',
        )
      }
      const cleanMode = mode === 'video' ? 'video' : 'image'
      const title = mediaTitle || (cleanMode === 'video' ? lastFlowStatus.firstVideo : lastFlowStatus.firstImage)
      if (!title) throw new Error('当前项目没有可取回的作品。')
      return await flow.request(
        {
          action: 'latest',
          linkId: lastFlowStatus.linkId,
          projectId: DEFAULT_PROJECT_ID,
          mode: cleanMode,
          mediaTitle: title,
          mediaIndex: Number.isInteger(mediaIndex) ? mediaIndex : 0,
        },
        { save: saveFlowOriginal },
      )
    }
    // 7-day recovery collection
    if (!lastFlowStatus?.recovery) {
      lastFlowStatus = await flow.request({ action: 'status', projectId: DEFAULT_PROJECT_ID })
    }
    if (!lastFlowStatus?.recovery) throw new Error('当前没有 7 天内可找回的任务记录。')
    const res = await flow.request(
      {
        action: 'macCollect',
        linkId: lastFlowStatus.linkId,
        projectId: DEFAULT_PROJECT_ID,
        mode: lastFlowStatus.recovery.mode,
        taskId,
        mediaTitle,
        mediaIndex: Number.isInteger(mediaIndex) ? mediaIndex : 0,
      },
      { save: saveFlowOriginal },
    )
    lastFlowStatus = await flow.request({ action: 'status', projectId: DEFAULT_PROJECT_ID }).catch(() => lastFlowStatus)
    updateStatusBar()
    return res
  }

  async function listOutputsInfo({ kind = 'all', limit = 80, scope } = {}) {
    await loadPersistedState()
    const activeScope = scope === 'all' || scope === 'project' ? scope : (sharedUiState.outputsScope || 'project')
    const activeDir = resolveActiveOutputDir()
    const isDefaultMode = outputPref.mode === 'default'
    if (isDefaultMode) {
      await pruneEmptyDriftedDirs(outputBaseDir).catch(() => {})
    }
    const scanRoot = activeScope === 'all' && isDefaultMode ? outputBaseDir : activeDir
    const includeSubdirs = activeScope === 'all' && isDefaultMode
    const all = await listOutputFiles(scanRoot, { includeSubdirs, limit })
    const filtered = kind === 'all' ? all : all.filter((item) => item.kind === kind)
    let allTotal = filtered.length
    if (activeScope === 'project' && isDefaultMode) {
      const allAcrossBase = await listOutputFiles(outputBaseDir, { includeSubdirs: true, limit: 300 })
      const allFiltered = kind === 'all' ? allAcrossBase : allAcrossBase.filter((item) => item.kind === kind)
      allTotal = allFiltered.length
    }
    return {
      outputDir: activeDir,
      scanRoot,
      scope: activeScope,
      total: filtered.length,
      allTotal,
      items: filtered,
    }
  }

  async function musicStatusInfo({ inspect = false } = {}) {
    if (inspect) {
      const res = await music({ action: 'inspect', projectId: DEFAULT_PROJECT_ID })
      return { connected: true, ...res }
    }
    return await music({ action: 'peek', projectId: DEFAULT_PROJECT_ID })
  }

  // --- Studio Creative Suite Core Services (v0.3.0) ---

  function enrichProjectView(proj) {
    const svgInfo = proj?.svg?.xml ? inspectSvgTextNodes(proj.svg.xml) : { xml: '', width: 1200, height: 720, nodes: [] }
    return {
      ...proj,
      svg: {
        ...proj.svg,
        xml: svgInfo.xml,
        width: svgInfo.width,
        height: svgInfo.height,
        nodes: svgInfo.nodes,
      },
      ffmpeg: getFfmpegStatus(),
      projectsList: studioStore.listProjects(),
    }
  }

  async function studioGetProject({ projectId = '' } = {}) {
    const proj = studioStore.getProject(projectId || undefined)
    return enrichProjectView(proj)
  }

  async function studioManageLayers(input = {}) {
    await loadPersistedState()
    const action = String(input.action || '').trim()
    const projectId = input.projectId || undefined

    if (action === 'add') {
      const { realPath, kind } = await assertAllowedMediaPath(input.path, allowedMediaRoots())
      if (kind !== 'image') throw new Error('RGBA 图层仅支持图片文件（PNG/JPG/WebP）。')
      const pngInfo = inspectImageFile(realPath)
      const proj = studioStore.mutateProject(projectId, (p) => {
        if (p.layers.length >= MAX_RGBA_LAYERS) {
          throw new Error(`最多支持 ${MAX_RGBA_LAYERS} 层 RGBA 画布（背景 / 中景 / 主体 / 前景），请先移除不需要的图层。`)
        }
        const idx = p.layers.length
        const slot = LAYER_SLOTS.includes(input.slot) ? input.slot : LAYER_SLOTS[idx]
        const layer = normalizeLayer(
          {
            slot,
            name: input.name || undefined,
            path: realPath,
            visible: input.visible !== false,
            opacity: input.opacity ?? 1,
            scale: input.scale ?? 1,
            x: input.x ?? 0,
            y: input.y ?? 0,
            depth: input.depth ?? idx,
            pngInfo,
          },
          idx,
        )
        p.layers.push(layer)
        return p
      })
      const view = enrichProjectView(proj)
      orca.panels.post('studio.projectChanged', { project: view })
      void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'layers_add', studioProject: view })
      return view
    }

    if (action === 'update') {
      const layerId = String(input.layerId || '')
      const proj = studioStore.mutateProject(projectId, (p) => {
        const idx = p.layers.findIndex((l) => l.id === layerId)
        if (idx < 0) throw new Error(`找不到图层：${layerId}`)
        p.layers[idx] = normalizeLayer({ ...p.layers[idx], ...input, id: p.layers[idx].id, path: p.layers[idx].path }, idx)
        return p
      })
      const view = enrichProjectView(proj)
      orca.panels.post('studio.projectChanged', { project: view })
      void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'layers_update', studioProject: view })
      return view
    }

    if (action === 'reorder') {
      const layerId = String(input.layerId || '')
      const proj = studioStore.mutateProject(projectId, (p) => {
        const fromIdx = p.layers.findIndex((l) => l.id === layerId)
        if (fromIdx < 0) throw new Error(`找不到图层：${layerId}`)
        const toIdx = Math.max(0, Math.min(p.layers.length - 1, Math.floor(Number(input.toIndex))))
        const [moved] = p.layers.splice(fromIdx, 1)
        p.layers.splice(toIdx, 0, moved)
        p.layers = p.layers.map((l, i) => ({ ...l, depth: i }))
        return p
      })
      const view = enrichProjectView(proj)
      orca.panels.post('studio.projectChanged', { project: view })
      void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'layers_reorder', studioProject: view })
      return view
    }

    if (action === 'remove') {
      const layerId = String(input.layerId || '')
      const proj = studioStore.mutateProject(projectId, (p) => {
        p.layers = p.layers.filter((l) => l.id !== layerId)
        return p
      })
      const view = enrichProjectView(proj)
      orca.panels.post('studio.projectChanged', { project: view })
      void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'layers_remove', studioProject: view })
      return view
    }

    if (action === 'clear') {
      const proj = studioStore.mutateProject(projectId, (p) => {
        p.layers = []
        return p
      })
      const view = enrichProjectView(proj)
      orca.panels.post('studio.projectChanged', { project: view })
      void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'layers_clear', studioProject: view })
      return view
    }

    if (action === 'view3d') {
      const v = input.view3d && typeof input.view3d === 'object' ? input.view3d : input
      const proj = studioStore.mutateProject(projectId, (p) => {
        p.view3d = {
          enabled: v.enabled !== undefined ? Boolean(v.enabled) : p.view3d.enabled,
          rotateX: Number.isFinite(Number(v.rotateX)) ? Number(v.rotateX) : p.view3d.rotateX,
          rotateY: Number.isFinite(Number(v.rotateY)) ? Number(v.rotateY) : p.view3d.rotateY,
          layerSpacing: Number.isFinite(Number(v.layerSpacing)) ? Number(v.layerSpacing) : p.view3d.layerSpacing,
        }
        return p
      })
      sharedUiState = normalizeSharedUiState(
        sharedUiState,
        {
          stage3d: {
            exploded: proj.view3d.enabled,
            rotX: proj.view3d.rotateX,
            rotY: proj.view3d.rotateY,
            gap: proj.view3d.layerSpacing,
          },
        },
        input.sourceClientId || '',
        now(),
      )
      persistUiState()
      const view = enrichProjectView(proj)
      orca.panels.post('studio.projectChanged', { project: view })
      void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'layers_view3d', studioProject: view })
      return view
    }

    throw new Error(`不支持的图层操作：${action}`)
  }

  async function studioExtractLayers(input = {}) {
    await loadPersistedState()
    const rawPath = String(input.filePath || input.path || input.imagePath || '').trim()
    if (!rawPath) throw new Error('请先选择一张成品图片进行 4 层 RGBA 自动拆层。')
    const { realPath, kind } = await assertAllowedMediaPath(rawPath, allowedMediaRoots())
    if (kind !== 'image') throw new Error('自动图层分离仅支持图片文件（PNG/JPG/WebP）。')

    const reqEngine = ['auto', 'local', 'api'].includes(input.engine) ? input.engine : 'auto'
    const layerCount = Math.max(2, Math.min(6, Math.floor(Number(input.layerCount) || 4)))
    const prompt = typeof input.prompt === 'string' ? input.prompt.trim() : ''
    const projectId = input.projectId || undefined
    const outputDir = resolveActiveOutputDir()

    let useApi = false
    if (reqEngine === 'api') {
      useApi = true
    } else if (reqEngine === 'auto') {
      const localStat = getLocalLayerExtractStatus()
      if (!localStat.available) {
        const apiStat = await geminiApi.getStatus().catch(() => ({ configured: false }))
        if (apiStat?.configured) useApi = true
      } else if (prompt) {
        const apiStat = await geminiApi.getStatus().catch(() => ({ configured: false }))
        if (apiStat?.configured) useApi = true
      }
    }

    let extracted
    if (useApi) {
      extracted = await geminiApi.runImageExtract({
        imagePath: realPath,
        prompt,
        layerCount,
        model: input.model || undefined,
        outputDir,
      })
    } else {
      extracted = await layerExtractLocalFn({
        filePath: realPath,
        outputDir,
        cacheDir: join(configDir, 'bin'),
        now,
      })
    }

    const applyToStudio = input.applyToStudio !== false
    let view = null
    if (applyToStudio && Array.isArray(extracted?.layers) && extracted.layers.length) {
      const proj = studioStore.mutateProject(projectId, (p) => {
        p.layers = extracted.layers.slice(0, MAX_RGBA_LAYERS).map((item, idx) =>
          normalizeLayer(
            {
              slot: LAYER_SLOTS.includes(item.slot) ? item.slot : LAYER_SLOTS[Math.min(idx, LAYER_SLOTS.length - 1)],
              name: item.name || item.fileName || `图层 ${idx + 1}`,
              path: item.path,
              visible: true,
              opacity: 1,
              scale: 1,
              x: 0,
              y: 0,
              depth: Number.isFinite(Number(item.depth)) ? Number(item.depth) : idx,
              pngInfo: item.pngInfo || inspectImageFile(item.path),
            },
            idx,
          ),
        )
        p.view3d = {
          ...p.view3d,
          enabled: true,
        }
        if (Number(extracted.width) > 0 && Number(extracted.height) > 0) {
          p.canvas = {
            ...p.canvas,
            width: Math.min(4096, Math.max(256, Math.round(Number(extracted.width)))),
            height: Math.min(4096, Math.max(256, Math.round(Number(extracted.height)))),
          }
        }
        return p
      })
      sharedUiState = normalizeSharedUiState(
        sharedUiState,
        {
          stageMode: '3d',
          studioProjectId: proj.id,
          stage3d: {
            exploded: true,
            rotX: proj.view3d.rotateX,
            rotY: proj.view3d.rotateY,
            gap: proj.view3d.layerSpacing,
          },
        },
        input.sourceClientId || '',
        now(),
      )
      persistUiState()
      view = enrichProjectView(proj)
      orca.panels.post('studio.projectChanged', { project: view })
      void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'layers_extract', studioProject: view })
    }

    return {
      ...extracted,
      appliedToStudio: applyToStudio,
      ...(view ? { project: view } : {}),
    }
  }

  async function studioEditSvgText(input = {}) {
    await loadPersistedState()
    const action = String(input.action || '').trim()
    const projectId = input.projectId || undefined

    if (action === 'load_template') {
      const tpl = getSvgTemplate(input.templateId || 'x-cover-5x2')
      const inspected = inspectSvgTextNodes(tpl.xml)
      const proj = studioStore.mutateProject(projectId, (p) => {
        p.svg = {
          name: input.name || tpl.name,
          templateId: tpl.id,
          xml: inspected.xml,
          path: p.svg?.path || '',
          updatedAt: now(),
        }
        return p
      })
      const view = enrichProjectView(proj)
      orca.panels.post('studio.projectChanged', { project: view })
      void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'svg_load_template', studioProject: view })
      return { ...view, updated: true }
    }

    if (action === 'load_xml') {
      const safe = sanitizeSvgXml(input.xml || '')
      const inspected = inspectSvgTextNodes(safe)
      const proj = studioStore.mutateProject(projectId, (p) => {
        p.svg = {
          name: input.name || p.svg?.name || '自定义活字海报',
          templateId: '',
          xml: inspected.xml,
          path: p.svg?.path || '',
          updatedAt: now(),
        }
        return p
      })
      const view = enrichProjectView(proj)
      orca.panels.post('studio.projectChanged', { project: view })
      void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'svg_load_xml', studioProject: view })
      return { ...view, updated: true }
    }

    if (action === 'edit_node') {
      const curProj = studioStore.getProject(projectId)
      const baseXml = curProj.svg?.xml || getSvgTemplate('x-cover-5x2').xml
      const patched = updateSvgTextNode(baseXml, {
        nodeId: input.nodeId,
        id: input.id,
        index: Number.isInteger(input.index) ? input.index : undefined,
        text: input.text,
        fontSize: input.fontSize,
        fill: input.fill,
        fontWeight: input.fontWeight,
        x: input.x,
        y: input.y,
      })
      const proj = studioStore.mutateProject(projectId, (p) => {
        p.svg = {
          name: p.svg?.name || '活字 SVG 海报',
          templateId: p.svg?.templateId || '',
          xml: patched.xml,
          path: p.svg?.path || '',
          updatedAt: now(),
        }
        return p
      })
      const view = enrichProjectView(proj)
      orca.panels.post('studio.projectChanged', { project: view })
      void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'svg_edit_node', studioProject: view })
      return { ...view, updatedNode: patched.updatedNode }
    }

    if (action === 'save_svg') {
      const curProj = studioStore.getProject(projectId)
      if (!curProj.svg?.xml) throw new Error('当前工程尚未载入活字 SVG。')
      const cleanSvg = stripInternalSvgAttrs(sanitizeSvgXml(curProj.svg.xml))
      const projDir = studioStore.projectDir(curProj.id)
      await mkdir(projDir, { recursive: true, mode: 0o700 })
      const svgOutPath = join(projDir, `${curProj.id}_poster.svg`)
      await writeFile(svgOutPath, cleanSvg + '\n', 'utf8')
      const proj = studioStore.mutateProject(curProj.id, (p) => {
        p.svg.path = svgOutPath
        p.svg.updatedAt = now()
        return p
      })
      return { ok: true, svgPath: svgOutPath, project: enrichProjectView(proj) }
    }

    if (action === 'export_png') {
      const curProj = studioStore.getProject(projectId)
      if (!curProj.svg?.xml) throw new Error('请先加载或创建一份活字 SVG 海报。')
      const tmpOut = join(tmpdir(), `cf_svg_export_${Date.now()}_${randomUUID().slice(0, 6)}.png`)
      try {
        const rendered = await rasterizeSvgToPng(curProj.svg.xml, tmpOut, {
          width: input.width,
          height: input.height,
          execFileFn: svgExecFile,
        })
        const saved = await saveOriginalFile(tmpOut, {
          outputDir: resolveActiveOutputDir(),
          mode: 'image',
          titleHint: input.name || curProj.svg.name || 'svg_poster',
          now: now(),
        })
        const proj = studioStore.mutateProject(curProj.id, (p) => {
          p.exports.unshift({
            id: saved.id,
            kind: 'image',
            label: curProj.svg.name || 'SVG 导出海报',
            path: saved.path,
            createdAt: now(),
            width: rendered.width,
            height: rendered.height,
          })
          return p
        })
        sharedUiState = normalizeSharedUiState(sharedUiState, { selectedOutputPath: saved.path }, input.sourceClientId || '', now())
        persistUiState()
        const view = enrichProjectView(proj)
        orca.panels.post('flow.outputSaved', { item: saved })
        void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'svg_export_png', includeOutputs: true, studioProject: view })
        return { ok: true, output: saved, renderer: rendered.renderer, project: view }
      } finally {
        await rm(tmpOut, { force: true }).catch(() => {})
      }
    }

    throw new Error(`不支持的 SVG 操作：${action}`)
  }

  async function studioTimelineEdit(input = {}) {
    await loadPersistedState()
    const action = String(input.action || '').trim()
    const projectId = input.projectId || undefined

    if (action === 'add_clip') {
      const { realPath, kind } = await assertAllowedMediaPath(input.path, allowedMediaRoots())
      if (kind !== 'image' && kind !== 'video') {
        throw new Error('时间轴片段仅支持图片（PNG/JPG/WebP）或视频（MP4/MOV/WebM）。')
      }
      let probedDur = null
      if (kind === 'video') {
        const info = await probeMediaInfo(realPath, { execFileFn: timelineExecFile })
        probedDur = info.durationSec
      }
      const proj = studioStore.mutateProject(projectId, (p) => {
        if (p.timeline.clips.length >= MAX_TIMELINE_CLIPS) {
          throw new Error(`时间轴最多支持 ${MAX_TIMELINE_CLIPS} 个片段。`)
        }
        const clip = normalizeClip(
          {
            kind,
            label: input.label || undefined,
            path: realPath,
            durationSec: input.durationSec ?? (probedDur ? Number(probedDur.toFixed(2)) : kind === 'image' ? 3.5 : 5),
            trimStart: input.trimStart ?? 0,
            trimEnd: input.trimEnd ?? null,
            volume: input.volume ?? 1,
            muteAudio: input.muteAudio === true,
            motion: input.motion || 'zoom-in',
          },
          p.timeline.clips.length,
        )
        p.timeline.clips.push(clip)
        return p
      })
      const view = enrichProjectView(proj)
      orca.panels.post('studio.projectChanged', { project: view })
      void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'timeline_add_clip', studioProject: view })
      return view
    }

    if (action === 'update_clip') {
      const clipId = String(input.clipId || '')
      const proj = studioStore.mutateProject(projectId, (p) => {
        const idx = p.timeline.clips.findIndex((c) => c.id === clipId)
        if (idx < 0) throw new Error(`找不到时间轴片段：${clipId}`)
        p.timeline.clips[idx] = normalizeClip(
          { ...p.timeline.clips[idx], ...input, id: p.timeline.clips[idx].id, path: p.timeline.clips[idx].path },
          idx,
        )
        return p
      })
      const view = enrichProjectView(proj)
      orca.panels.post('studio.projectChanged', { project: view })
      void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'timeline_update_clip', studioProject: view })
      return view
    }

    if (action === 'reorder_clip') {
      const clipId = String(input.clipId || '')
      const proj = studioStore.mutateProject(projectId, (p) => {
        const fromIdx = p.timeline.clips.findIndex((c) => c.id === clipId)
        if (fromIdx < 0) throw new Error(`找不到时间轴片段：${clipId}`)
        const toIdx = Math.max(0, Math.min(p.timeline.clips.length - 1, Math.floor(Number(input.toIndex))))
        const [moved] = p.timeline.clips.splice(fromIdx, 1)
        p.timeline.clips.splice(toIdx, 0, moved)
        return p
      })
      const view = enrichProjectView(proj)
      orca.panels.post('studio.projectChanged', { project: view })
      void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'timeline_reorder_clip', studioProject: view })
      return view
    }

    if (action === 'remove_clip') {
      const clipId = String(input.clipId || '')
      const proj = studioStore.mutateProject(projectId, (p) => {
        p.timeline.clips = p.timeline.clips.filter((c) => c.id !== clipId)
        return p
      })
      const view = enrichProjectView(proj)
      orca.panels.post('studio.projectChanged', { project: view })
      void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'timeline_remove_clip', studioProject: view })
      return view
    }

    if (action === 'clear_clips') {
      const proj = studioStore.mutateProject(projectId, (p) => {
        p.timeline.clips = []
        return p
      })
      const view = enrichProjectView(proj)
      orca.panels.post('studio.projectChanged', { project: view })
      void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'timeline_clear_clips', studioProject: view })
      return view
    }

    if (action === 'set_bgm') {
      let realBgm = ''
      let bgmName = ''
      if (input.bgmPath && String(input.bgmPath).trim()) {
        const checked = await assertAllowedMediaPath(input.bgmPath, allowedMediaRoots())
        if (checked.kind !== 'audio') throw new Error('BGM 音轨仅支持 MP3 / WAV 音频文件。')
        realBgm = checked.realPath
        bgmName = checked.realPath.split('/').pop() || ''
      }
      const proj = studioStore.mutateProject(projectId, (p) => {
        p.timeline.bgmPath = realBgm
        p.timeline.bgmName = bgmName
        if (input.bgmVolume !== undefined) p.timeline.bgmVolume = Number(input.bgmVolume)
        if (input.bgmStartSec !== undefined) p.timeline.bgmStartSec = Number(input.bgmStartSec)
        if (input.bgmFadeSec !== undefined) p.timeline.bgmFadeSec = Number(input.bgmFadeSec)
        if (!realBgm) {
          p.timeline.bgmStartSec = 0
          p.timeline.bgmFadeSec = 0
        }
        return p
      })
      const view = enrichProjectView(proj)
      orca.panels.post('studio.projectChanged', { project: view })
      void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'timeline_set_bgm', studioProject: view })
      return view
    }

    if (action === 'set_settings') {
      const proj = studioStore.mutateProject(projectId, (p) => {
        if (input.resolution === '1080p' || input.resolution === '720p') {
          p.timeline.resolution = input.resolution
          p.timeline.width = input.resolution === '1080p' ? 1920 : 1280
          p.timeline.height = input.resolution === '1080p' ? 1080 : 720
        }
        if (input.crossfadeSec !== undefined) p.timeline.crossfadeSec = Number(input.crossfadeSec)
        if (input.preserveClipAudio !== undefined) p.timeline.preserveClipAudio = Boolean(input.preserveClipAudio)
        if (input.fps !== undefined) p.timeline.fps = Number(input.fps)
        return p
      })
      const view = enrichProjectView(proj)
      orca.panels.post('studio.projectChanged', { project: view })
      void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'timeline_set_settings', studioProject: view })
      return view
    }

    throw new Error(`不支持的时间轴操作：${action}`)
  }

  async function studioTimelineExport(input = {}) {
    await loadPersistedState()
    const proj = studioStore.getProject(input.projectId || undefined)
    if (!proj.timeline.clips.length) {
      throw new Error('时间轴目前为空，请先从成品库添加至少 1 个图片或视频片段。')
    }
    const resolution = input.resolution === '1080p' || input.resolution === '720p' ? input.resolution : proj.timeline.resolution
    const tmpOut = join(tmpdir(), `cf_timeline_export_${Date.now()}_${randomUUID().slice(0, 6)}.mp4`)
    try {
      const rendered = await renderTimelineVideo(proj.timeline, {
        outMp4Path: tmpOut,
        resolution,
        execFileFn: timelineExecFile,
        onProgress: (done, total, label) => {
          orca.panels.post('flow.progress', { done, total, label })
        },
      })
      const saved = await saveOriginalFile(tmpOut, {
        outputDir: resolveActiveOutputDir(),
        mode: 'video',
        titleHint: input.title || `${proj.name}_timeline`,
        now: now(),
      })
      const updatedProj = studioStore.mutateProject(proj.id, (p) => {
        p.exports.unshift({
          id: saved.id,
          kind: 'video',
          label: `${proj.name} · ${resolution} 合片`,
          path: saved.path,
          createdAt: now(),
          durationSec: rendered.durationSec,
          width: rendered.width,
          height: rendered.height,
        })
        return p
      })
      sharedUiState = normalizeSharedUiState(sharedUiState, { selectedOutputPath: saved.path }, input.sourceClientId || '', now())
      persistUiState()
      const view = enrichProjectView(updatedProj)
      orca.panels.post('flow.outputSaved', { item: saved })
      void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'timeline_export', includeOutputs: true, studioProject: view })
      void orca.host
        .call('notifications.show', {
          title: 'Scene Builder 合片导出成功',
          body: `${resolution} MP4（${rendered.durationSec}s）已存入 ${saved.name}`,
        })
        .catch(() => {})
      return {
        ok: true,
        output: saved,
        render: rendered,
        project: view,
      }
    } finally {
      await rm(tmpOut, { force: true }).catch(() => {})
    }
  }

  async function studioListWorkflows(input = {}) {
    const catalog = listPlazaAndWorkflows({
      srcRoot: workflowSrcRoot,
      stateDir,
      userWorkflowsDir,
    })
    const cat = String(input.category || 'all').trim()
    const filteredPacks = cat && cat !== 'all' ? catalog.packs.filter((p) => p.category === cat) : catalog.packs
    const inspect = input.inspectPackId
      ? inspectFlowPackAudit(input.inspectPackId, { srcRoot: workflowSrcRoot, stateDir, userWorkflowsDir })
      : null
    return {
      ...catalog,
      packs: filteredPacks,
      packCount: filteredPacks.length,
      totalPackCount: catalog.packs.length,
      ...(inspect ? { inspectedPack: inspect } : {}),
    }
  }

  async function studioRunWorkflow(input = {}) {
    await loadPersistedState()
    const proj = studioStore.getProject(input.projectId || undefined)
    try {
      const res = await runFlowPack({
        packId: input.packId,
        inputs: input.inputs || {},
        approvedSha256: input.approvedSha256 || '',
        project: proj,
        outputDir: resolveActiveOutputDir(),
        srcRoot: workflowSrcRoot,
        stateDir,
        userWorkflowsDir,
        execFileFn: workflowExecFile,
      })

      // If declarative pack produced a live SVG draft, persist it cleanly when applyToStudio !== false
      if (res.svgDraft && input.applyToStudio !== false) {
        const updatedProj = studioStore.mutateProject(proj.id, (p) => {
          p.svg = {
            name: res.svgDraft.name,
            templateId: res.svgDraft.templateId || '',
            xml: res.svgDraft.xml,
            path: p.svg?.path || '',
            updatedAt: now(),
          }
          return p
        })
        void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'workflow_svg', studioProject: enrichProjectView(updatedProj) })
      }

      // If script pack produced output files in outputDir, notify panel to refresh outputs
      if (res.runtime === 'script' && Array.isArray(res.outputs) && res.outputs.length) {
        orca.panels.post('flow.outputSaved', { item: res.outputs[0] })
        void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'workflow_output', includeOutputs: true })
      }
      return res
    } catch (err) {
      if (err?.code === 'AUDIT_REQUIRED' || err?.code === 'SHA256_MISMATCH' || err?.code === 'BINARY_PACK_BLOCKED') {
        return {
          ok: false,
          executed: false,
          blocked: true,
          code: err.code,
          message: String(err.message || err),
          packSha256: err.packSha256 || err.audit?.packSha256 || '',
          audit: err.audit || null,
        }
      }
      throw err
    }
  }

  // --- Bridge Dispatch (for MCP server) ---
  async function dispatchBridgeMethod(method, args = {}) {
    switch (method) {
      case 'flow_status':
        return queryStatus({ refresh: args.refresh === true })
      case 'flow_list_accounts':
        return listAccountsInfo({ live: args.live === true })
      case 'flow_check_quote':
        return checkQuote({ mode: args.mode, prompt: args.prompt })
      case 'flow_submit_generation':
        return submitGeneration({
          quoteToken: args.quoteToken,
          confirmed: args.confirmed,
          trackInPanel: args.trackInPanel !== false,
        })
      case 'flow_check_recovery':
        return checkRecovery({ mode: args.mode || 'auto' })
      case 'flow_collect_item':
        return collectItem(args)
      case 'flow_list_outputs':
        return listOutputsInfo({ kind: args.kind || 'all', limit: args.limit || 50, scope: args.scope })
      case 'flow_music_status':
        return musicStatusInfo({ inspect: args.inspect === true })
      case 'studio_get_project':
        return studioGetProject(args)
      case 'studio_manage_layers':
        return studioManageLayers(args)
      case 'studio_extract_layers':
        return studioExtractLayers(args)
      case 'studio_edit_svg_text':
        return studioEditSvgText(args)
      case 'studio_timeline_edit':
        return studioTimelineEdit(args)
      case 'studio_timeline_export':
        return studioTimelineExport(args)
      case 'studio_list_workflows':
        return studioListWorkflows(args)
      case 'studio_run_workflow':
        return studioRunWorkflow(args)
      case 'studio_api_status':
        return geminiApi.getStatus()
      default:
        throw new Error(`Unsupported bridge method: ${method}`)
    }
  }

  // Write MCP entry pointer for single-line node -e launcher
  if (writeMcpPointer) {
    void (async () => {
      try {
        const mcpPath = fileURLToPath(new URL('./mcp-server.mjs', import.meta.url))
        if (existsSync(mcpPath)) {
          await mkdir(configDir, { recursive: true, mode: 0o700 })
          await writeFile(join(configDir, 'mcp-entry.json'), JSON.stringify({ path: mcpPath }, null, 2) + '\n', 'utf8')
        }
      } catch {}
    })()
  }

  // Start mutual-auth HMAC loopback bridge
  let bridgeReady = Promise.resolve(null)
  if (enableBridge) {
    bridgeReady = startCraftFlowBridge({
      handleDir: configDir,
      dispatch: dispatchBridgeMethod,
      log: (m) => orca.log?.(m),
    })
      .then((srv) => {
        bridgeServer = srv
        return srv
      })
      .catch((err) => {
        orca.log?.(`craft-flow bridge failed: ${err?.message || err}`)
        return null
      })
  }

  // --- Commands ---
  orca.commands.register('craft-flow.openPanel', async () => {
    const pluginKey = await resolveSelfPluginKey()
    await orcaCli(['plugin', 'open', pluginKey, '--panel', 'craft-flow-panel', '--json'], 10_000)
    return { opened: true }
  })

  // --- Panel RPC Handlers ---

  orca.panels.handle('flow.bootstrap', async (input = {}) => {
    await loadPersistedState()
    const [state, outputs, musicState, studioProject, apiStatus, workflows] = await Promise.all([
      queryStatus({ refresh: input.refresh !== false }),
      listOutputsInfo({ kind: 'all', limit: 80, scope: sharedUiState.outputsScope || 'project' }),
      musicStatusInfo({ inspect: false }).catch(() => ({ connected: false })),
      studioGetProject({ projectId: sharedUiState.studioProjectId || '' }).catch(() => null),
      geminiApi.getStatus().catch(() => ({ configured: false })),
      studioListWorkflows().catch(() => ({ modules: [], packs: [] })),
    ])
    if (studioProject?.id && !sharedUiState.studioProjectId) {
      sharedUiState = normalizeSharedUiState(
        sharedUiState,
        {
          studioProjectId: studioProject.id,
          stage3d: studioProject.view3d
            ? {
                exploded: Boolean(studioProject.view3d.enabled),
                rotX: studioProject.view3d.rotateX,
                rotY: studioProject.view3d.rotateY,
                gap: studioProject.view3d.layerSpacing,
              }
            : undefined,
        },
        sharedUiState.sourceClientId || '',
        sharedUiState.updatedAt || now(),
      )
      persistUiState()
    }
    const selectedOutput = await resolveSelectedOutputMeta(sharedUiState.selectedOutputPath, outputs?.items || [])
    const savedAccounts = await listAccountsInfo({ live: false }).catch(() => ({ accounts: [] }))
    const studioProjects = studioStore.listProjects().projects || []
    return {
      ...state,
      uiState: { ...sharedUiState },
      selectedOutput,
      savedAccounts: savedAccounts.accounts || [],
      outputs,
      music: musicState,
      studioProject,
      studioProjects,
      svgTemplates: SVG_TEMPLATES.map((t) => ({ id: t.id, name: t.name, aspectRatio: t.aspectRatio, description: t.description })),
      apiStatus,
      localLayerExtract: getLocalLayerExtractStatus(),
      workflows,
      platform: process.platform,
    }
  })

  orca.panels.handle('ui.syncState', async (input = {}) => {
    await loadPersistedState()
    const sourceClientId = typeof input.sourceClientId === 'string' ? input.sourceClientId.slice(0, 128) : ''
    const prevProjectId = sharedUiState.studioProjectId
    const prevOutputsScope = sharedUiState.outputsScope
    sharedUiState = normalizeSharedUiState(sharedUiState, input, sourceClientId, now())
    persistUiState()

    let updatedProject = null
    if (sharedUiState.studioProjectId && sharedUiState.studioProjectId !== prevProjectId) {
      try {
        updatedProject = enrichProjectView(studioStore.selectProject(sharedUiState.studioProjectId))
      } catch {}
    }
    if (input.stage3d && typeof input.stage3d === 'object') {
      try {
        const proj = studioStore.mutateProject(sharedUiState.studioProjectId || undefined, (p) => {
          p.view3d = {
            enabled: sharedUiState.stage3d.exploded,
            rotateX: sharedUiState.stage3d.rotX,
            rotateY: sharedUiState.stage3d.rotY,
            layerSpacing: sharedUiState.stage3d.gap,
          }
          return p
        })
        updatedProject = enrichProjectView(proj)
      } catch {}
    }

    const scopeChanged = sharedUiState.outputsScope !== prevOutputsScope
    const outputsData =
      input.includeOutputs === true || scopeChanged
        ? await listOutputsInfo({ kind: 'all', limit: 80, scope: sharedUiState.outputsScope }).catch(() => null)
        : null
    await broadcastStateSync({
      sourceClientId,
      reason: input.reason || 'ui_sync',
      includeOutputs: Boolean(outputsData),
      outputsData,
      studioProject: updatedProject,
    })
    return {
      ok: true,
      uiState: { ...sharedUiState },
      ...(outputsData ? { outputs: outputsData } : {}),
      ...(updatedProject ? { studioProject: updatedProject } : {}),
    }
  })

  orca.panels.handle('flow.status', async (input = {}) => queryStatus({ refresh: input.refresh !== false }))

  // --- Dual-Engine & Headless Profile RPC Handlers ---

  orca.panels.handle('engine.status', async () => flowEngine.getEngineStatus())

  orca.panels.handle('engine.setMode', async (input = {}) => {
    stopHeadlessTrackPoller()
    pendingQuote = null
    await flowEngine.setEngineMode(input.mode)
    return await queryStatus({ refresh: true })
  })

  orca.panels.handle('engine.profiles', async () => {
    const engine = await flowEngine.getEngineStatus()
    return { activeProfileId: engine.activeProfileId, profiles: engine.profiles, engine }
  })

  orca.panels.handle('engine.createProfile', async (input = {}) => {
    pendingQuote = null
    const res = await flowEngine.createProfile({ label: input.label })
    const full = await queryStatus({ refresh: false })
    return { ...full, profile: res.profile }
  })

  orca.panels.handle('engine.selectProfile', async (input = {}) => {
    stopHeadlessTrackPoller()
    pendingQuote = null
    const res = await flowEngine.selectProfile(input.profileId)
    const full = await queryStatus({ refresh: true })
    return { ...full, profile: res.profile }
  })

  orca.panels.handle('engine.renameProfile', async (input = {}) => {
    return await flowEngine.renameProfile(input.profileId, input.label)
  })

  orca.panels.handle('engine.deleteProfile', async (input = {}) => {
    stopHeadlessTrackPoller()
    pendingQuote = null
    const res = await flowEngine.deleteProfile(input.profileId)
    const full = await queryStatus({ refresh: true })
    return { ...full, deleted: res.deleted }
  })

  orca.panels.handle('engine.startLogin', async (input = {}) => {
    pendingQuote = null
    const res = await flowEngine.startHeadlessLogin({ profileId: input.profileId, url: input.url })
    updateStatusBar()
    return res
  })

  orca.panels.handle('engine.finishLogin', async (input = {}) => {
    pendingQuote = null
    const res = await flowEngine.finishHeadlessLogin({ profileId: input.profileId })
    lastFlowStatus = res.status
    updateStatusBar()
    const acctKey = activeAccountKey()
    const projects = Array.isArray(res.projects)
      ? res.projects
      : Array.isArray(res.status?.projects)
        ? res.status.projects
        : []
    const payload = {
      type: 'login_succeeded',
      status: lastFlowStatus,
      engine: res.engine,
      projects,
      accountKey: acctKey,
      draft: getDraftForAccount(acctKey),
      outputDir: resolveActiveOutputDir(),
      message:
        lastFlowStatus?.title && !lastFlowStatus?.onHome
          ? `登录成功，已切入后台静默并打开项目「${lastFlowStatus.title}」！`
          : '登录成功，已切入后台静默并加载项目！',
    }
    orca.panels.post('craft-flow.engineUpdate', payload)
    return payload
  })

  orca.panels.handle('engine.reclaim', async (input = {}) => {
    pendingQuote = null
    const res = await flowEngine.reclaimHeadless({ profileId: input.profileId })
    if (lastFlowStatus?.engine === 'headless') {
      lastFlowStatus = { ...lastFlowStatus, connected: false }
    }
    updateStatusBar()
    return { ...res, status: lastFlowStatus }
  })

  orca.panels.handle('engine.listProjects', async (input = {}) => {
    const res = await flowEngine.listProjects({ profileId: input.profileId })
    return res
  })

  orca.panels.handle('engine.openProject', async (input = {}) => {
    pendingQuote = null
    lastFlowStatus = await flowEngine.openProject(input.url, { profileId: input.profileId })
    updateStatusBar()
    const acctKey = activeAccountKey()
    const engine = await flowEngine.getEngineStatus()
    void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'open_project', includeOutputs: true, engine })
    return {
      status: lastFlowStatus,
      engine,
      accountKey: acctKey,
      draft: getDraftForAccount(acctKey),
      outputDir: resolveActiveOutputDir(),
    }
  })

  orca.panels.handle('engine.createProject', async (input = {}) => {
    pendingQuote = null
    lastFlowStatus = await flowEngine.createProject({ profileId: input.profileId })
    updateStatusBar()
    const acctKey = activeAccountKey()
    const engine = await flowEngine.getEngineStatus()
    void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'create_project', includeOutputs: true, engine })
    return {
      status: lastFlowStatus,
      engine,
      accountKey: acctKey,
      draft: getDraftForAccount(acctKey),
      outputDir: resolveActiveOutputDir(),
    }
  })

  orca.panels.handle('engine.openFlowMusic', async (input = {}) => {
    return await flowEngine.openFlowMusicInHeadless({ profileId: input.profileId })
  })

  orca.panels.handle('flow.connect', async () => {
    pendingQuote = null
    if (flowEngine.resolveActiveEngine() === 'headless' && flowEngine.profileStore.getActiveProfile()?.loggedIn) {
      const woken = await ensureHeadlessReady({ requireProject: false, forceWake: true })
      const acctKey = activeAccountKey()
      return {
        status: woken.status || lastFlowStatus,
        engine: woken.engine,
        accountKey: acctKey,
        draft: getDraftForAccount(acctKey),
        outputDir: resolveActiveOutputDir(),
      }
    }
    lastFlowStatus = await flow.request({ action: 'macConnect', projectId: DEFAULT_PROJECT_ID })
    updateStatusBar()
    const acctKey = activeAccountKey()
    return {
      status: lastFlowStatus,
      accountKey: acctKey,
      draft: getDraftForAccount(acctKey),
      outputDir: resolveActiveOutputDir(),
    }
  })

  orca.panels.handle('flow.startOnboarding', async (input = {}) => {
    pendingQuote = null
    const action = input.useCurrent ? 'macUseWindow' : input.resume ? 'macResume' : 'macStart'
    return await flow.request({ action, projectId: DEFAULT_PROJECT_ID })
  })

  orca.panels.handle('flow.onboardingAction', async (input = {}) => {
    const allowed = new Set(['macPoll', 'macCreate', 'macShow', 'macSelect', 'macUseWindow', 'macContinue', 'macStop'])
    if (!allowed.has(input.action)) throw new Error('不支持的引导操作')
    const res = await flow.request({ action: input.action, taskId: input.taskId, projectId: DEFAULT_PROJECT_ID })
    if (res?.connected) {
      lastFlowStatus = res
      updateStatusBar()
    }
    return res
  })

  orca.panels.handle('flow.disconnect', async () => {
    pendingQuote = null
    if (lastFlowStatus?.connected && lastFlowStatus?.linkId) {
      lastFlowStatus = await flow.request({ action: 'disconnect', linkId: lastFlowStatus.linkId, projectId: DEFAULT_PROJECT_ID })
    } else {
      lastFlowStatus = await flow.request({ action: 'macForget', projectId: DEFAULT_PROJECT_ID })
    }
    updateStatusBar()
    return { status: lastFlowStatus }
  })

  orca.panels.handle('flow.openChrome', async () => {
    await flow.request({ action: 'macOpen', projectId: DEFAULT_PROJECT_ID })
    return { opened: true }
  })

  orca.panels.handle('flow.openAccessibility', async () => {
    await flow.request({ action: 'macPermission', projectId: DEFAULT_PROJECT_ID })
    return { opened: true }
  })

  async function handleSaveDraft(input = {}) {
    const res = await setDraftForAccount(input.accountKey || activeAccountKey(), {
      image: input.image,
      video: input.video,
      music: input.music,
    })
    void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'draft_save' })
    return res
  }

  orca.panels.handle('flow.saveDraft', handleSaveDraft)
  orca.panels.handle('draft.save', handleSaveDraft)

  orca.panels.handle('flow.listAccounts', async (input = {}) => listAccountsInfo({ live: input.live !== false }))

  orca.panels.handle('flow.switchAccount', async (input = {}) => {
    if (!lastFlowStatus?.linkId) throw new Error('请先连接一个 Google Flow 项目再切换账号。')
    pendingQuote = null
    const res = await flow.request({
      action: 'macSwitch',
      linkId: lastFlowStatus.linkId,
      accountId: input.accountId,
      projectId: DEFAULT_PROJECT_ID,
    })
    if (res?.connected) {
      lastFlowStatus = res
      updateStatusBar()
      const acctKey = activeAccountKey()
      return { ...res, accountKey: acctKey, draft: getDraftForAccount(acctKey), outputDir: resolveActiveOutputDir() }
    }
    return res
  })

  orca.panels.handle('flow.forgetAccount', async (input = {}) => {
    if (lastFlowStatus?.connected && lastFlowStatus?.linkId && input.accountId) {
      return await flow.request({
        action: 'macForgetAccount',
        linkId: lastFlowStatus.linkId,
        accountId: input.accountId,
        projectId: DEFAULT_PROJECT_ID,
      })
    }
    if (input.accountKey) {
      book.forget(input.accountKey)
      return listAccountsInfo({ live: false })
    }
    throw new Error('缺少要移除的账号标识。')
  })

  orca.panels.handle('flow.addAccount', async () => {
    if (!lastFlowStatus?.linkId) throw new Error('请先连接当前项目后再添加新账号。')
    pendingQuote = null
    return await flow.request({ action: 'macAddAccount', linkId: lastFlowStatus.linkId, projectId: DEFAULT_PROJECT_ID })
  })

  orca.panels.handle('flow.checkQuote', async (input = {}) => {
    const quoted = await checkQuote({ mode: input.mode, prompt: input.prompt, sourceClientId: input.sourceClientId || '' })
    return {
      ...quoted,
      status: lastFlowStatus,
      engineState: await flowEngine.getEngineStatus(),
    }
  })

  orca.panels.handle('flow.cancelQuote', async (input = {}) => {
    pendingQuote = null
    void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'cancel_quote' })
    return { cancelled: true }
  })

  orca.panels.handle('flow.confirmGenerate', async (input = {}) =>
    submitGeneration({
      quoteToken: input.quoteToken,
      confirmed: input.confirmed === true,
      trackInPanel: input.trackInPanel !== false,
    }),
  )

  orca.panels.handle('flow.checkRecovery', async (input = {}) => checkRecovery({ mode: input.mode || 'auto' }))

  orca.panels.handle('flow.openOriginal', async () => {
    if (!lastFlowStatus?.recovery) {
      lastFlowStatus = await flow.request({ action: 'status', projectId: DEFAULT_PROJECT_ID })
    }
    if (!lastFlowStatus?.recovery) throw new Error('当前没有待找回的原项目记录。')
    return await flow.request({
      action: 'macOpenOriginal',
      linkId: lastFlowStatus.linkId,
      projectId: DEFAULT_PROJECT_ID,
      mode: lastFlowStatus.recovery.mode,
    })
  })

  orca.panels.handle('flow.collectItem', async (input = {}) => collectItem(input))

  orca.panels.handle('flow.endRecovery', async () => {
    stopHeadlessTrackPoller()
    if (!lastFlowStatus?.recovery) {
      lastFlowStatus = await flow.request({ action: 'status', projectId: DEFAULT_PROJECT_ID })
    }
    const res = await flow.request({
      action: 'macEndRecovery',
      linkId: lastFlowStatus?.linkId,
      projectId: DEFAULT_PROJECT_ID,
    })
    lastTrackingView = null
    lastFlowStatus = await flow.request({ action: 'status', projectId: DEFAULT_PROJECT_ID }).catch(() => ({ connected: false, mac: 'ready' }))
    updateStatusBar()
    orca.panels.post('flow.stateChanged', { status: lastFlowStatus, tracking: null, pendingQuote: null })
    return { ...res, status: lastFlowStatus }
  })

  // --- Flow Music / Lyria 4 Preview Handlers ---

  orca.panels.handle('music.openSite', async () => openFlowMusic())
  orca.panels.handle('music.status', async (input = {}) => musicStatusInfo({ inspect: input.inspect === true }))
  orca.panels.handle('music.draft', async (input = {}) => {
    const res = await music({
      action: 'draft',
      projectId: DEFAULT_PROJECT_ID,
      connectionId: input.connectionId,
      prompt: input.prompt,
    })
    await setDraftForAccount(activeAccountKey(), { music: String(input.prompt || '') })
    return res
  })
  orca.panels.handle('music.confirmSend', async (input = {}) => {
    if (input.acceptUnpriced !== true) {
      throw new Error('请先勾选用积分确认后再提交 Flow Music 生成。')
    }
    return await music({
      action: 'confirmSend',
      projectId: DEFAULT_PROJECT_ID,
      approvalId: input.approvalId,
      prompt: input.prompt,
      acceptUnpriced: true,
    })
  })
  orca.panels.handle('music.collect', async (input = {}) =>
    music({
      action: 'collect',
      projectId: DEFAULT_PROJECT_ID,
      pendingId: input.pendingId,
    }),
  )
  orca.panels.handle('music.forget', async (input = {}) =>
    music({
      action: 'forget',
      projectId: DEFAULT_PROJECT_ID,
      pendingId: input.pendingId,
    }),
  )

  // --- Local Outputs, Chunked Preview, Manual Import & Orca Dispatch ---

  orca.panels.handle('outputs.list', async (input = {}) =>
    listOutputsInfo({ kind: input.kind || 'all', limit: input.limit || 80, scope: input.scope }),
  )

  orca.panels.handle('outputs.setDir', async (input = {}) => {
    await loadPersistedState()
    const mode = ['default', 'workspace', 'custom'].includes(input.mode) ? input.mode : 'default'
    if (mode === 'custom') {
      const dir = String(input.customDir || '').trim()
      if (!dir) throw new Error('请输入有效的自定义绝对目录路径。')
      outputPref = { mode: 'custom', customDir: resolve(dir), workspacePath: '', workspaceName: '' }
    } else if (mode === 'workspace') {
      const wsPath = String(input.workspacePath || '').trim()
      if (!wsPath) throw new Error('未选择 Orca 工作区目录。')
      outputPref = {
        mode: 'workspace',
        customDir: '',
        workspacePath: resolve(wsPath),
        workspaceName: String(input.workspaceName || ''),
      }
    } else {
      outputPref = { mode: 'default', customDir: '', workspacePath: '', workspaceName: '' }
    }
    await persistOutputPref()
    const outputs = await listOutputsInfo({ kind: 'all', limit: 80, scope: sharedUiState.outputsScope })
    void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'outputs_set_dir', includeOutputs: true, outputsData: outputs })
    return { outputPref, outputDir: resolveActiveOutputDir(), outputs }
  })

  orca.panels.handle('outputs.preparePreview', async (input = {}) => {
    await loadPersistedState()
    return await prepareMediaPreview(input.filePath, {
      allowedRoots: allowedMediaRoots(),
      cacheDir: previewCacheDir,
      chunkBytes: input.chunkBytes || DEFAULT_CHUNK_BYTES,
    })
  })

  orca.panels.handle('outputs.readChunk', async (input = {}) => {
    await loadPersistedState()
    return await readMediaChunk(input.filePath, {
      chunkIndex: input.chunkIndex || 0,
      chunkBytes: input.chunkBytes || DEFAULT_CHUNK_BYTES,
      allowedRoots: allowedMediaRoots(),
      cacheDir: previewCacheDir,
      useProxy: input.useProxy !== false,
      prepareIfMissing: input.prepareIfMissing !== false,
    })
  })

  orca.panels.handle('outputs.openSystem', async (input = {}) => {
    await loadPersistedState()
    const { realPath } = await assertAllowedMediaPath(input.filePath, allowedMediaRoots())
    await systemOpen([realPath])
    return { ok: true, path: realPath }
  })

  orca.panels.handle('outputs.revealFinder', async (input = {}) => {
    await loadPersistedState()
    const { realPath } = await assertAllowedMediaPath(input.filePath, allowedMediaRoots())
    await systemOpen(['-R', realPath])
    return { ok: true, path: realPath }
  })

  orca.panels.handle('outputs.importManualChunk', async (input = {}) => {
    const { action, transferId, offset, total, chunk, name } = input
    if (action === 'cancel' && transferId) {
      const entry = manualUploads.get(transferId)
      if (entry) {
        clearTimeout(entry.timer)
        manualUploads.delete(transferId)
      }
      return { cancelled: true }
    }
    if (!Number.isSafeInteger(total) || total < 12 || total > MAX_UPLOAD_BYTES || !Number.isSafeInteger(offset) || offset < 0 || typeof chunk !== 'string' || !chunk) {
      throw new Error('无效的手动导入数据（支持 PNG/JPG/WebP/MP4/MP3/WAV，最大 128 MB）。')
    }
    const bytes = Buffer.from(chunk, 'base64')
    if (!bytes.length || offset + bytes.length > total) throw new Error('导入分片不完整，请重试。')

    let id = transferId
    if (offset === 0 && !id) {
      if (manualUploads.size >= 3) throw new Error('当前有其他文件正在导入，请稍候。')
      id = randomUUID()
      manualUploads.set(id, { chunks: [], size: 0, total, name: String(name || 'manual_import'), timer: null })
    }
    const item = manualUploads.get(id)
    if (!item || item.size !== offset || item.total !== total) {
      throw new Error('导入进度已失效，请重新选择文件。')
    }
    item.chunks.push(bytes)
    item.size += bytes.length
    clearTimeout(item.timer)

    if (item.size < item.total) {
      item.timer = setTimeout(() => manualUploads.delete(id), 120_000)
      item.timer.unref?.()
      return { transferId: id, offset: item.size, done: false }
    }

    manualUploads.delete(id)
    const merged = Buffer.concat(item.chunks, item.total)
    const saved = await saveMediaBuffer(merged, {
      outputDir: resolveActiveOutputDir(),
      fileNameHint: item.name,
      now: now(),
    })
    sharedUiState = normalizeSharedUiState(sharedUiState, { selectedOutputPath: saved.path }, '', now())
    persistUiState()
    orca.panels.post('flow.outputSaved', { item: saved })
    void broadcastStateSync({ reason: 'manual_import', includeOutputs: true })
    return { done: true, output: saved }
  })

  orca.panels.handle('outputs.targets', async () => {
    const [bots, focused, wsRes] = await Promise.all([
      listOrcaBots(orcaCli),
      orca.host.call('workspace.readContext').catch(() => null),
      orca.host.call('workspace.list').catch(() => null),
    ])
    cachedBotServerMap = new Map()
    for (const b of bots) {
      if (b.server) cachedBotServerMap.set(b.name, b.server)
    }
    const workspaces = Array.isArray(wsRes?.workspaces)
      ? wsRes.workspaces.map((w) => ({ id: String(w.id), name: String(w.name || w.id), path: String(w.path || '') }))
      : []
    const currentWs = focused?.workspaceId ? workspaces.find((w) => w.id === focused.workspaceId) : null
    return {
      bots,
      workspaces,
      currentWorkspace: currentWs || null,
    }
  })

  orca.panels.handle('outputs.dispatch', async (input = {}) => {
    await loadPersistedState()
    const { realPath, kind } = await assertAllowedMediaPath(input.filePath, allowedMediaRoots())
    const targetBot = String(input.targetBot || '').trim()
    const note = String(input.note || '').trim()
    const kindLabel = kind === 'video' ? '视频 (MP4)' : kind === 'audio' ? '配乐 (音频)' : '图片'
    const lines = [
      note || `请查看我刚用 Google Flow 生成的${kindLabel}作品并继续处理：`,
      '',
      `- 文件路径：${realPath}`,
      `- 类型：${kindLabel}`,
      `- 来源项目：${currentProjectName()}`,
    ]
    const server = input.server || cachedBotServerMap.get(targetBot)
    return await deliverToOrcaBot(orcaCli, { targetBot, text: lines.join('\n'), server })
  })

  orca.panels.handle('flow.openWorkbench', async () => {
    await mkdir(configDir, { recursive: true, mode: 0o700 })
    const wbPath = join(configDir, 'workbench.gflow')
    if (!existsSync(wbPath)) {
      await writeFile(wbPath, JSON.stringify({ type: 'craft-flow-workbench', version: 1 }, null, 2) + '\n', 'utf8')
    }
    const pluginKey = await resolveSelfPluginKey()
    const res = await orcaCli(['plugin', 'open', pluginKey, '--editor', wbPath, '--json'], 12_000)
    return { ok: res.ok, path: wbPath }
  })

  // --- Studio v0.3.0 Panel RPC Handlers ---

  orca.panels.handle('studio.getProject', async (input = {}) => studioGetProject(input))
  orca.panels.handle('studio.listProjects', async () => studioStore.listProjects())
  orca.panels.handle('studio.createProject', async (input = {}) => {
    const view = enrichProjectView(studioStore.createProject({ name: input.name }))
    sharedUiState = normalizeSharedUiState(sharedUiState, { studioProjectId: view.id }, input.sourceClientId || '', now())
    persistUiState()
    void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'studio_create_project', studioProject: view })
    return view
  })
  orca.panels.handle('studio.selectProject', async (input = {}) => {
    const view = enrichProjectView(studioStore.selectProject(input.projectId))
    sharedUiState = normalizeSharedUiState(
      sharedUiState,
      {
        studioProjectId: view.id,
        stage3d: view.view3d
          ? {
              exploded: Boolean(view.view3d.enabled),
              rotX: view.view3d.rotateX,
              rotY: view.view3d.rotateY,
              gap: view.view3d.layerSpacing,
            }
          : undefined,
      },
      input.sourceClientId || '',
      now(),
    )
    persistUiState()
    void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'studio_select_project', studioProject: view })
    return view
  })
  orca.panels.handle('studio.renameProject', async (input = {}) => {
    const view = enrichProjectView(studioStore.renameProject(input.projectId, input.name))
    void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'studio_rename_project', studioProject: view })
    return view
  })
  orca.panels.handle('studio.deleteProject', async (input = {}) => {
    const res = studioStore.deleteProject(input.projectId)
    const view = enrichProjectView(res.project)
    sharedUiState = normalizeSharedUiState(sharedUiState, { studioProjectId: view.id }, input.sourceClientId || '', now())
    persistUiState()
    void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'studio_delete_project', studioProject: view })
    return { deleted: res.deleted, project: view }
  })

  orca.panels.handle('studio.manageLayers', async (input = {}) => studioManageLayers(input))
  orca.panels.handle('studio.extractLayers', async (input = {}) => studioExtractLayers(input))
  orca.panels.handle('studio.inspectPng', async (input = {}) => {
    await loadPersistedState()
    const { realPath } = await assertAllowedMediaPath(input.filePath, allowedMediaRoots())
    return inspectImageFile(realPath)
  })

  orca.panels.handle('studio.svgTemplates', async () =>
    SVG_TEMPLATES.map((t) => ({ id: t.id, name: t.name, aspectRatio: t.aspectRatio, width: t.width, height: t.height, description: t.description })),
  )
  orca.panels.handle('studio.editSvgText', async (input = {}) => studioEditSvgText(input))

  orca.panels.handle('studio.timelineEdit', async (input = {}) => studioTimelineEdit(input))
  orca.panels.handle('studio.timelineExport', async (input = {}) => studioTimelineExport(input))
  orca.panels.handle('studio.timelinePlan', async (input = {}) => {
    const proj = studioStore.getProject(input.projectId || undefined)
    return buildTimelineRenderPlan(proj.timeline, { resolution: input.resolution })
  })
  orca.panels.handle('studio.ffmpegStatus', async () => getFfmpegStatus())

  orca.panels.handle('studio.listWorkflows', async (input = {}) => studioListWorkflows(input))
  orca.panels.handle('studio.inspectWorkflow', async (input = {}) =>
    inspectFlowPackAudit(input.packId, { srcRoot: workflowSrcRoot, stateDir, userWorkflowsDir }),
  )
  orca.panels.handle('studio.runWorkflow', async (input = {}) => studioRunWorkflow(input))

  // --- Optional Gemini / Vertex API (secrets:own) Panel RPC Handlers ---

  orca.panels.handle('studio.apiStatus', async () => geminiApi.getStatus())
  orca.panels.handle('studio.apiSaveSecrets', async (input = {}) => geminiApi.saveCredentials(input))
  orca.panels.handle('studio.apiClearSecrets', async () => geminiApi.clearCredentials())
  orca.panels.handle('studio.apiGenerateSvg', async (input = {}) => {
    const curProj = studioStore.getProject(input.projectId || undefined)
    const res = await geminiApi.generateOrRewriteSvg({
      prompt: input.prompt,
      existingSvg: input.rewriteCurrent ? curProj.svg?.xml || '' : '',
      aspectRatio: input.aspectRatio || '16:9',
      model: input.model || undefined,
    })
    const updatedProj = studioStore.mutateProject(curProj.id, (p) => {
      p.svg = {
        name: input.name || 'AI 活字 SVG 海报',
        templateId: '',
        xml: res.xml,
        path: p.svg?.path || '',
        updatedAt: now(),
      }
      return p
    })
    const view = enrichProjectView(updatedProj)
    orca.panels.post('studio.projectChanged', { project: view })
    void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'api_generate_svg', studioProject: view })
    return { ...res, project: view }
  })
  orca.panels.handle('studio.apiImageTool', async (input = {}) => {
    await loadPersistedState()
    const { realPath } = await assertAllowedMediaPath(input.imagePath, allowedMediaRoots())
    const op = String(input.operation || 'layer_suggestions')
    if (op === 'image_extract') {
      return await studioExtractLayers({
        filePath: realPath,
        engine: 'api',
        layerCount: input.layerCount || 4,
        prompt: input.prompt || '',
        model: input.model || undefined,
        projectId: input.projectId || '',
        sourceClientId: input.sourceClientId || '',
      })
    }
    if (op === 'svg_layering') {
      const curProj = studioStore.getProject(input.projectId || undefined)
      const res = await geminiApi.runSvgLayering({
        imagePath: realPath,
        prompt: input.prompt || '',
        aspectRatio: input.aspectRatio || '',
        model: input.model || undefined,
      })
      const updatedProj = studioStore.mutateProject(curProj.id, (p) => {
        p.svg = {
          name: input.name || 'AI 分层活字 SVG',
          templateId: '',
          xml: res.xml,
          path: p.svg?.path || '',
          updatedAt: now(),
        }
        return p
      })
      const view = enrichProjectView(updatedProj)
      orca.panels.post('studio.projectChanged', { project: view })
      void broadcastStateSync({ sourceClientId: input.sourceClientId || '', reason: 'api_svg_layering', studioProject: view })
      return { ...res, project: view }
    }
    const res = await geminiApi.runImageTool({
      imagePath: realPath,
      operation: op,
      prompt: input.prompt || '',
      model: input.model || undefined,
      outputDir: resolveActiveOutputDir(),
    })
    if (res.output) {
      orca.panels.post('flow.outputSaved', { item: res.output })
    }
    return res
  })
  orca.panels.handle('studio.apiGenerateMusic', async (input = {}) => {
    await loadPersistedState()
    const res = await geminiApi.generateLyriaMusic({
      prompt: input.prompt,
      model: input.model || 'lyria-3.5',
      mood: input.mood || '',
      bpm: input.bpm || 100,
      outputDir: resolveActiveOutputDir(),
    })
    if (res.output) {
      orca.panels.post('flow.outputSaved', { item: res.output })
    }
    return res
  })

  async function stop() {
    stopHeadlessTrackPoller()
    for (const entry of manualUploads.values()) clearTimeout(entry.timer)
    manualUploads.clear()
    await flowEngine.stop().catch(() => {})
    if (bridgeServer) {
      const srv = bridgeServer
      bridgeServer = null
      await srv.close().catch(() => {})
    }
  }

  return {
    stop,
    bridgeReady,
    dispatchBridgeMethod,
    resolveActiveOutputDir,
    getDraftForAccount,
    setDraftForAccount,
    getSharedUiState: () => ({ ...sharedUiState }),
    flowEngine,
    studioStore,
    geminiApi,
  }
}

let activeStop = null

export default function activate(orca) {
  const handle = registerWorkerHandlers(orca)
  activeStop = handle.stop
}

export async function deactivate() {
  if (activeStop) {
    const fn = activeStop
    activeStop = null
    await fn()
  }
}
