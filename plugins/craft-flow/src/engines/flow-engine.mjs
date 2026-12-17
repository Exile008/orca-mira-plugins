// Dual-Engine Router for Craft Flow:
//   - Primary engine: `headless` (native Chrome CDP + isolated multi-Gmail profiles + 10-min idle reclaim)
//   - Fallback engine: `chrome` (existing macOS JXA daily Chrome driver, untouched v0.1.2 fixes)
//   - Modes:
//       * `auto` (default): uses `headless` if active Profile is logged in; otherwise zero-overhead fallback to `chrome`
//       * `headless`: always uses `headless`
//       * `chrome`: always uses `chrome`
import path from 'node:path'
import { atomicWriteJson } from '../lib/fs-store.mjs'
import { createCdpFlow } from './flow-cdp.mjs'
import { createCdpBrowserManager, FLOW_HOME_URL } from './flow-cdp-browser.mjs'
import { createMacFlow, openMac } from './flow-mac.mjs'
import { createProfileStore } from './flow-profile-store.mjs'
import { macReceipt } from './flow-receipt.mjs'

export function createFlowEngine({
  configDir,
  stateDir,
  profileStore: injectedProfileStore,
  browser: injectedBrowser,
  headlessFlow: injectedHeadlessFlow,
  chromeFlow: injectedChromeFlow,
  // Passthrough options for default chromeFlow / headlessFlow creation:
  flowRun,
  flowOpen = openMac,
  flowWatch,
  bookmark,
  receipt,
  book,
  resolveOutputDir,
  now = Date.now,
  sleep,
  log = () => {},
  idleReapMs,
  loginPollMs = 2000,
  loginWatchTimeoutMs = 5 * 60 * 1000,
  onLoginEvent = null,
} = {}) {
  const profileStore = injectedProfileStore || createProfileStore(configDir, { now })

  const browser =
    injectedBrowser ||
    createCdpBrowserManager({
      profileStore,
      idleReapMs,
      log,
      now,
    })

  const profileReceiptCache = new Map()
  function receiptFactory(profileId) {
    if (!stateDir) return receipt || null
    if (!profileReceiptCache.has(profileId)) {
      const dir = path.join(stateDir, 'profiles', profileId)
      profileReceiptCache.set(profileId, macReceipt(dir, atomicWriteJson))
    }
    return profileReceiptCache.get(profileId)
  }

  const headlessFlow =
    injectedHeadlessFlow ||
    createCdpFlow({
      browser,
      profileStore,
      receiptFactory,
      resolveOutputDir,
      now,
      ...(sleep ? { sleep } : {}),
    })

  let loginWatch = null // { seq, profileId, timer, startedAt, tickInFlight, notifiedVerification }
  let loginWatchSeq = 0
  let finishLoginInFlight = null // { profileId, promise }
  let loginEventListener = typeof onLoginEvent === 'function' ? onLoginEvent : null

  function setLoginEventListener(fn) {
    loginEventListener = typeof fn === 'function' ? fn : null
  }

  function emitLoginEvent(ev) {
    if (!loginEventListener) return
    try {
      const ret = loginEventListener(ev)
      if (ret && typeof ret.catch === 'function') ret.catch(() => {})
    } catch {}
  }

  function stopLoginWatcher() {
    loginWatchSeq++
    if (loginWatch?.timer) {
      clearTimeout(loginWatch.timer)
    }
    loginWatch = null
  }

  function isWatchingLogin(profileId = null) {
    if (!loginWatch) return false
    return profileId ? loginWatch.profileId === profileId : true
  }

  function startLoginWatcher(profileId) {
    stopLoginWatcher()
    if (typeof headlessFlow.probeVisibleLogin !== 'function' || !(loginPollMs > 0)) return
    const watch = {
      seq: ++loginWatchSeq,
      profileId,
      timer: null,
      startedAt: now(),
      tickInFlight: false,
      notifiedVerification: false,
    }
    loginWatch = watch

    const scheduleNext = () => {
      if (!loginWatch || loginWatch.seq !== watch.seq) return
      watch.timer = setTimeout(tick, loginPollMs)
      watch.timer.unref?.()
    }

    const tick = async () => {
      if (!loginWatch || loginWatch.seq !== watch.seq) return
      if (watch.tickInFlight) {
        scheduleNext()
        return
      }
      if (now() - watch.startedAt >= loginWatchTimeoutMs) {
        stopLoginWatcher()
        const engine = await getEngineStatus().catch(() => null)
        emitLoginEvent({
          type: 'login_timeout',
          profileId,
          engine,
          projects: [],
          message: '自动检测登录已超过 5 分钟。如已在浏览器完成登录，请点击「立即切入后台」。',
        })
        return
      }

      watch.tickInFlight = true
      try {
        const probed = await headlessFlow.probeVisibleLogin(profileId)
        if (!loginWatch || loginWatch.seq !== watch.seq) return

        if (probed.state === 'not_login_mode') {
          stopLoginWatcher()
          return
        }

        if (probed.state === 'verification') {
          if (!watch.notifiedVerification) {
            watch.notifiedVerification = true
            const engine = await getEngineStatus().catch(() => null)
            emitLoginEvent({
              type: 'login_verification',
              profileId,
              engine,
              projects: [],
              message: '检测到 Google 安全验证，请在弹窗中亲自完成验证，完成后将自动关窗切入后台。',
            })
          }
          return
        }

        if (probed.state === 'ready' || probed.state === 'closed') {
          stopLoginWatcher()
          try {
            const finished = await finishHeadlessLogin({ profileId })
            const projects = Array.isArray(finished.projects) ? finished.projects : []
            const projLabel =
              finished.status?.title && !finished.status?.onHome
                ? `并打开项目「${finished.status.title}」`
                : projects.length > 0
                  ? `并加载 ${projects.length} 个项目`
                  : ''
            emitLoginEvent({
              type: 'login_succeeded',
              profileId,
              status: finished.status,
              engine: finished.engine,
              projects,
              message: `登录成功，已自动切入后台静默${projLabel}！`,
            })
          } catch (err) {
            const engine = await getEngineStatus().catch(() => null)
            const isVerify = err?.code === 'NEED_VERIFICATION'
            if (probed.state === 'closed' && !isVerify) {
              emitLoginEvent({
                type: 'login_cancelled',
                profileId,
                engine,
                projects: [],
                error: err?.message || String(err),
                message: '登录窗口已关闭，未检测到已登录状态。',
              })
            } else {
              emitLoginEvent({
                type: isVerify ? 'login_verification' : 'login_error',
                profileId,
                engine,
                projects: [],
                error: err?.message || String(err),
                message: err?.message || '自动切入后台失败，请手动点「立即切入后台」重试。',
              })
            }
          }
          return
        }
      } catch (err) {
        log(`自动检测登录状态轮询异常 (${profileId}): ${err?.message || err}`)
      } finally {
        watch.tickInFlight = false
        if (loginWatch && loginWatch.seq === watch.seq) {
          scheduleNext()
        }
      }
    }

    scheduleNext()
  }

  const chromeFlow =
    injectedChromeFlow ||
    createMacFlow({
      run: flowRun,
      open: flowOpen,
      watch: flowWatch,
      now,
      sleep,
      bookmark,
      receipt,
      book,
    })

  function resolveActiveEngine() {
    const { engineMode } = profileStore.getState()
    if (engineMode === 'chrome') return 'chrome'
    if (engineMode === 'headless') return 'headless'
    const activeProfile = profileStore.getActiveProfile()
    return activeProfile?.loggedIn ? 'headless' : 'chrome'
  }

  async function getEngineStatus() {
    const st = profileStore.getState()
    const activeProfile = profileStore.getActiveProfile()
    const activeEngine = resolveActiveEngine()
    const runningInfo = await browser
      .getRunningStatus(st.activeProfileId)
      .catch(() => ({ running: false, mode: 'stopped', port: null, profileId: st.activeProfileId }))
    return {
      mode: st.engineMode,
      activeEngine,
      headlessRunning: Boolean(runningInfo.running),
      headlessMode: runningInfo.mode || 'stopped',
      loginWatching: isWatchingLogin(st.activeProfileId),
      activeProfileId: st.activeProfileId,
      activeProfile,
      profiles: st.profiles,
    }
  }

  async function setEngineMode(mode) {
    if (mode === 'chrome') stopLoginWatcher()
    profileStore.setEngineMode(mode)
    headlessFlow.invalidateQuote?.()
    return await getEngineStatus()
  }

  async function createProfile({ label, id } = {}) {
    const created = profileStore.createProfile({ label, id })
    headlessFlow.invalidateQuote?.()
    return { profile: created, engine: await getEngineStatus() }
  }

  async function selectProfile(profileId) {
    stopLoginWatcher()
    const prevId = profileStore.getState().activeProfileId
    const selected = profileStore.selectProfile(profileId)
    headlessFlow.invalidateQuote?.()
    if (prevId && prevId !== selected.id) {
      await browser.stopProfileEngine(prevId).catch(() => {})
    }
    return { profile: selected, engine: await getEngineStatus() }
  }

  async function renameProfile(profileId, label) {
    const updated = profileStore.renameProfile(profileId, label)
    return { profile: updated, engine: await getEngineStatus() }
  }

  async function deleteProfile(profileId) {
    stopLoginWatcher()
    await browser.stopProfileEngine(profileId).catch(() => {})
    headlessFlow.invalidateQuote?.()
    const res = profileStore.deleteProfile(profileId)
    return { deleted: res.deleted, engine: await getEngineStatus() }
  }

  async function startHeadlessLogin({ profileId, url = FLOW_HOME_URL } = {}) {
    stopLoginWatcher()
    const id = profileId || profileStore.getState().activeProfileId
    if (id !== profileStore.getState().activeProfileId) {
      profileStore.selectProfile(id)
    }
    headlessFlow.invalidateQuote?.()
    const started = await browser.startVisibleLogin(id, { url })
    startLoginWatcher(id)
    return { ...started, loginWatching: isWatchingLogin(id), engine: await getEngineStatus() }
  }

  async function finishHeadlessLogin({ profileId } = {}) {
    const id = profileId || profileStore.getState().activeProfileId
    stopLoginWatcher()
    if (finishLoginInFlight && finishLoginInFlight.profileId === id) {
      return await finishLoginInFlight.promise
    }
    const promise = (async () => {
      const status = await headlessFlow.finishVisibleLogin(id)
      if (profileStore.getState().engineMode === 'chrome') {
        profileStore.setEngineMode('auto')
      }
      const engine = await getEngineStatus()
      const projects = Array.isArray(status?.projects) ? status.projects : headlessFlow.getCachedProjects?.() || []
      return { status, engine, projects }
    })().finally(() => {
      if (finishLoginInFlight?.promise === promise) {
        finishLoginInFlight = null
      }
    })
    finishLoginInFlight = { profileId: id, promise }
    return await promise
  }

  async function reclaimHeadless({ profileId } = {}) {
    stopLoginWatcher()
    const id = profileId || profileStore.getState().activeProfileId
    headlessFlow.invalidateQuote?.()
    const stopRes = await browser.stopProfileEngine(id)
    return { ...stopRes, engine: await getEngineStatus() }
  }

  async function listProjects({ profileId } = {}) {
    const id = profileId || profileStore.getState().activeProfileId
    return await headlessFlow.listProjects(id)
  }

  async function openProject(url, { profileId } = {}) {
    const id = profileId || profileStore.getState().activeProfileId
    headlessFlow.invalidateQuote?.()
    return await headlessFlow.openProject(url, id)
  }

  async function createProject({ profileId } = {}) {
    const id = profileId || profileStore.getState().activeProfileId
    headlessFlow.invalidateQuote?.()
    return await headlessFlow.createProject(id)
  }

  async function openFlowMusicInHeadless({ profileId } = {}) {
    const id = profileId || profileStore.getState().activeProfileId
    return await headlessFlow.openFlowMusic(id)
  }

  /**
   * Ensures the active headless Profile is woken up, connected to its remembered project
   * (or the first discovered project if lastProjectUrl is empty), and has fresh account/credits state.
   */
  async function ensureHeadlessReady({ profileId, projectId, requireProject = true } = {}) {
    const id = profileId || profileStore.getState().activeProfileId
    const prof = profileStore.getProfile(id)
    if (!prof?.loggedIn) {
      throw Object.assign(
        new Error('当前后台 Profile 尚未登录 Google Flow，请先点击「弹窗登录 Google Flow」。'),
        { code: 'NEED_LOGIN', profileId: id },
      )
    }

    let status = null
    if (typeof headlessFlow.ensureReady === 'function') {
      status = await headlessFlow.ensureReady({ profileId: id, projectId, requireProject })
    } else {
      // Fallback for mocked/minimal headlessFlow implementations in tests:
      if (prof.lastProjectUrl && typeof headlessFlow.openProject === 'function') {
        status = await headlessFlow.openProject(prof.lastProjectUrl, id)
      } else if (typeof headlessFlow.listProjects === 'function' && typeof headlessFlow.openProject === 'function') {
        const listed = await headlessFlow.listProjects(id)
        const firstUrl = listed?.projects?.[0]?.url
        if (firstUrl) {
          status = await headlessFlow.openProject(firstUrl, id)
        } else if (requireProject) {
          throw Object.assign(
            new Error('当前 Google Flow 账号下还没有项目，请先点击「+ 新建项目」创建一个空白项目后再操作。'),
            { code: 'NO_PROJECT', profileId: id },
          )
        }
      }
      if (!status && typeof headlessFlow.request === 'function') {
        status = await headlessFlow.request({ action: 'status', projectId })
      }
    }

    const normalizedStatus =
      status && typeof status === 'object' && !Array.isArray(status)
        ? { ...status, engine: 'headless', profileId: id }
        : status
    const engine = await getEngineStatus()
    return { status: normalizedStatus, engine }
  }

  // Unified request router used by worker.mjs (compatible with createMacFlow.request)
  async function request(args, opts = {}) {
    const engine = args.forceEngine || resolveActiveEngine()
    const target = engine === 'headless' ? headlessFlow : chromeFlow
    const res = await target.request(args, opts)
    if (res && typeof res === 'object' && !Array.isArray(res)) {
      return {
        ...res,
        engine,
        ...(engine === 'headless' ? { profileId: profileStore.getState().activeProfileId } : {}),
      }
    }
    return res
  }

  async function stop() {
    stopLoginWatcher()
    headlessFlow.invalidateQuote?.()
    await browser.stopAllEngines().catch(() => {})
  }

  return {
    request,
    resolveActiveEngine,
    getEngineStatus,
    setEngineMode,
    createProfile,
    selectProfile,
    renameProfile,
    deleteProfile,
    startHeadlessLogin,
    finishHeadlessLogin,
    reclaimHeadless,
    listProjects,
    openProject,
    createProject,
    openFlowMusicInHeadless,
    ensureHeadlessReady,
    stopLoginWatcher,
    isWatchingLogin,
    setLoginEventListener,
    stop,
    profileStore,
    browser,
    headlessFlow,
    chromeFlow,
  }
}
