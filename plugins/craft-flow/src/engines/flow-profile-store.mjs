// Multi-account isolated profile metadata & dual-engine mode persistence.
// Stores ONLY masked emails, SHA-256 account keys, and project summaries —
// NEVER stores passwords, tokens, or exported cookies.
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { atomicWriteJson, ensurePrivateDirSync } from '../lib/fs-store.mjs'
import { accountKey, maskEmail } from './flow-account-book.mjs'
import { canonicalProject } from './flow-mac-start.mjs'
import { isValidProfileId, profileDirFor, profilesRootDir } from './process-identity.mjs'

export const VALID_ENGINE_MODES = ['auto', 'headless', 'chrome']
export const DEFAULT_PROFILE_ID = 'default'
export const MAX_PROFILES = 12

function cleanLabel(raw, fallback = '默认账号') {
  const s = String(raw || '')
    .replace(/[\u0000-\u001f]/g, '')
    .trim()
    .slice(0, 40)
  return s || fallback
}

function normalizeMaskedEmail(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  // If caller accidentally passes a full email, mask it immediately so plaintext is never persisted.
  if (!s.includes('…') && s.includes('@')) {
    return maskEmail(s) || ''
  }
  return s.slice(0, 120)
}

function normalizeProfile(raw, fallbackNow) {
  if (!raw || typeof raw !== 'object') return null
  const id = String(raw.id || '').trim()
  if (!isValidProfileId(id)) return null
  const lastProjectUrl = canonicalProject(raw.lastProjectUrl || '') || ''
  return {
    id,
    label: cleanLabel(raw.label, id === DEFAULT_PROFILE_ID ? '默认账号' : `账号 ${id}`),
    maskedEmail: normalizeMaskedEmail(raw.maskedEmail),
    accountKey: typeof raw.accountKey === 'string' && /^[0-9a-f]{64}$/.test(raw.accountKey) ? raw.accountKey : '',
    loggedIn: Boolean(raw.loggedIn),
    lastProjectUrl,
    lastProjectTitle: String(raw.lastProjectTitle || '').trim().slice(0, 160),
    updatedAt: Number.isFinite(raw.updatedAt) ? raw.updatedAt : fallbackNow,
  }
}

export function createProfileStore(configDir, { now = Date.now, writeJson = atomicWriteJson } = {}) {
  const rootDir = path.resolve(String(configDir))
  const configFile = path.join(rootDir, 'engine-config.json')
  const profilesDir = profilesRootDir(rootDir)
  const runtimeDir = path.join(rootDir, 'runtime')
  const cacheRootDir = path.join(rootDir, 'cache')

  ensurePrivateDirSync(rootDir)
  ensurePrivateDirSync(profilesDir)
  ensurePrivateDirSync(runtimeDir)

  function defaultState() {
    return {
      engineMode: 'auto',
      activeProfileId: DEFAULT_PROFILE_ID,
      profiles: [
        {
          id: DEFAULT_PROFILE_ID,
          label: '默认账号',
          maskedEmail: '',
          accountKey: '',
          loggedIn: false,
          lastProjectUrl: '',
          lastProjectTitle: '',
          updatedAt: now(),
        },
      ],
    }
  }

  function loadFromDisk() {
    try {
      const raw = JSON.parse(fs.readFileSync(configFile, 'utf8'))
      if (!raw || typeof raw !== 'object') return defaultState()
      const engineMode = VALID_ENGINE_MODES.includes(raw.engineMode) ? raw.engineMode : 'auto'
      const seen = new Set()
      const profiles = []
      if (Array.isArray(raw.profiles)) {
        for (const item of raw.profiles) {
          const norm = normalizeProfile(item, now())
          if (norm && !seen.has(norm.id)) {
            seen.add(norm.id)
            profiles.push(norm)
          }
        }
      }
      if (!profiles.length) {
        return { ...defaultState(), engineMode }
      }
      const activeProfileId = profiles.some((p) => p.id === raw.activeProfileId)
        ? raw.activeProfileId
        : profiles[0].id
      return { engineMode, activeProfileId, profiles }
    } catch {
      return defaultState()
    }
  }

  let state = loadFromDisk()

  function save() {
    ensurePrivateDirSync(rootDir)
    writeJson(configFile, state, 0o600)
  }

  function cloneProfile(p) {
    return { ...p }
  }

  function getState() {
    return {
      engineMode: state.engineMode,
      activeProfileId: state.activeProfileId,
      profiles: state.profiles.map(cloneProfile),
    }
  }

  function getProfile(profileId = state.activeProfileId) {
    const found = state.profiles.find((p) => p.id === profileId)
    return found ? cloneProfile(found) : null
  }

  function getActiveProfile() {
    return getProfile(state.activeProfileId) || cloneProfile(state.profiles[0])
  }

  function setEngineMode(mode) {
    if (!VALID_ENGINE_MODES.includes(mode)) {
      throw new Error(`不支持的引擎模式: ${String(mode)}（仅支持 auto / headless / chrome）`)
    }
    state.engineMode = mode
    save()
    return getState()
  }

  function createProfile({ label, id } = {}) {
    if (state.profiles.length >= MAX_PROFILES) {
      throw new Error(`最多支持创建 ${MAX_PROFILES} 个独立账号 Profile，请先删除不再使用的账号。`)
    }
    const profileId = id && isValidProfileId(id) ? id : `p_${randomBytes(4).toString('hex')}`
    if (state.profiles.some((p) => p.id === profileId)) {
      throw new Error(`账号 Profile ID 已存在: ${profileId}`)
    }
    const dir = profileDirFor(rootDir, profileId)
    ensurePrivateDirSync(dir)
    const entry = {
      id: profileId,
      label: cleanLabel(label, `账号 ${state.profiles.length + 1}`),
      maskedEmail: '',
      accountKey: '',
      loggedIn: false,
      lastProjectUrl: '',
      lastProjectTitle: '',
      updatedAt: now(),
    }
    state.profiles.push(entry)
    state.activeProfileId = profileId
    save()
    return cloneProfile(entry)
  }

  function selectProfile(profileId) {
    const target = state.profiles.find((p) => p.id === profileId)
    if (!target) throw new Error(`未找到账号 Profile: ${String(profileId || '')}`)
    state.activeProfileId = target.id
    save()
    return cloneProfile(target)
  }

  function renameProfile(profileId, label) {
    const target = state.profiles.find((p) => p.id === profileId)
    if (!target) throw new Error(`未找到账号 Profile: ${String(profileId || '')}`)
    target.label = cleanLabel(label, target.label)
    target.updatedAt = now()
    save()
    return cloneProfile(target)
  }

  function updateProfile(profileId, patch = {}) {
    const target = state.profiles.find((p) => p.id === profileId)
    if (!target) throw new Error(`未找到账号 Profile: ${String(profileId || '')}`)
    if (typeof patch.label === 'string' && patch.label.trim()) {
      target.label = cleanLabel(patch.label, target.label)
    }
    if (typeof patch.email === 'string' && patch.email.trim()) {
      const masked = maskEmail(patch.email)
      const key = accountKey(patch.email)
      if (masked) target.maskedEmail = masked
      if (key) target.accountKey = key
    }
    if (typeof patch.maskedEmail === 'string') {
      target.maskedEmail = normalizeMaskedEmail(patch.maskedEmail)
    }
    if (typeof patch.accountKey === 'string' && (/^[0-9a-f]{64}$/.test(patch.accountKey) || patch.accountKey === '')) {
      target.accountKey = patch.accountKey
    }
    if (typeof patch.loggedIn === 'boolean') {
      target.loggedIn = patch.loggedIn
    }
    if (typeof patch.lastProjectUrl === 'string') {
      target.lastProjectUrl = patch.lastProjectUrl ? canonicalProject(patch.lastProjectUrl) || target.lastProjectUrl : ''
    }
    if (typeof patch.lastProjectTitle === 'string') {
      target.lastProjectTitle = patch.lastProjectTitle.trim().slice(0, 160)
    }
    target.updatedAt = now()
    save()
    return cloneProfile(target)
  }

  function deleteProfile(profileId) {
    const idx = state.profiles.findIndex((p) => p.id === profileId)
    if (idx === -1) throw new Error(`未找到账号 Profile: ${String(profileId || '')}`)
    const removed = state.profiles[idx]
    state.profiles.splice(idx, 1)

    // Remove isolated Chrome profile data, cache, and runtime state file.
    const dir = profileDirFor(rootDir, removed.id)
    fs.rmSync(dir, { recursive: true, force: true })
    fs.rmSync(path.join(cacheRootDir, removed.id), { recursive: true, force: true })
    fs.rmSync(path.join(runtimeDir, `${removed.id}.json`), { force: true })

    if (!state.profiles.length) {
      state.profiles.push({
        id: DEFAULT_PROFILE_ID,
        label: '默认账号',
        maskedEmail: '',
        accountKey: '',
        loggedIn: false,
        lastProjectUrl: '',
        lastProjectTitle: '',
        updatedAt: now(),
      })
    }
    if (state.activeProfileId === removed.id || !state.profiles.some((p) => p.id === state.activeProfileId)) {
      state.activeProfileId = state.profiles[0].id
    }
    save()
    return { deleted: cloneProfile(removed), state: getState() }
  }

  function getProfileDir(profileId = state.activeProfileId) {
    const dir = profileDirFor(rootDir, profileId)
    ensurePrivateDirSync(dir)
    return dir
  }

  function getRuntimeStateFile(profileId = state.activeProfileId) {
    if (!isValidProfileId(profileId)) throw new Error(`无效的 Profile ID: ${profileId}`)
    ensurePrivateDirSync(runtimeDir)
    return path.join(runtimeDir, `${profileId}.json`)
  }

  function getCacheDir(profileId = state.activeProfileId) {
    if (!isValidProfileId(profileId)) throw new Error(`无效的 Profile ID: ${profileId}`)
    const dir = path.join(cacheRootDir, profileId)
    ensurePrivateDirSync(dir)
    return dir
  }

  function allKnownProfileDirs() {
    const dirs = new Set(state.profiles.map((p) => profileDirFor(rootDir, p.id)))
    try {
      for (const ent of fs.readdirSync(profilesDir, { withFileTypes: true })) {
        if (ent.isDirectory() && isValidProfileId(ent.name)) {
          dirs.add(path.join(profilesDir, ent.name))
        }
      }
    } catch {}
    return Array.from(dirs)
  }

  return {
    getState,
    getProfile,
    getActiveProfile,
    setEngineMode,
    createProfile,
    selectProfile,
    renameProfile,
    updateProfile,
    deleteProfile,
    getProfileDir,
    getRuntimeStateFile,
    getCacheDir,
    allKnownProfileDirs,
    paths: {
      configDir: rootDir,
      configFile,
      profilesDir,
      runtimeDir,
      cacheRootDir,
    },
  }
}
