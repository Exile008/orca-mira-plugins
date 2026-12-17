// Studio project persistence under ~/.config/orca-craft-flow/projects/<projectId>/project.json
// Supports multi-project switching, 4-layer RGBA canvas + 3D view state, live-text SVG state,
// Scene Builder timeline clips/BGM, and export history. Zero external dependencies.
import { randomBytes } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { atomicWriteJson, ensurePrivateDirSync } from '../lib/fs-store.mjs'

export const DEFAULT_STUDIO_PROJECT_ID = 'default'
export const LAYER_SLOTS = Object.freeze(['background', 'midground', 'subject', 'foreground'])
export const MAX_RGBA_LAYERS = 4
export const MAX_STUDIO_PROJECTS = 30
export const MAX_TIMELINE_CLIPS = 80
export const MAX_EXPORTS_HISTORY = 40

const SAFE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,48}$/

export function sanitizeProjectId(raw) {
  const s = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return SAFE_ID_RE.test(s) ? s : ''
}

function clamp(n, min, max, fallback) {
  const v = Number(n)
  if (!Number.isFinite(v)) return fallback
  return Math.max(min, Math.min(max, v))
}

export function createEmptyProject(id, name = '默认创作工程', nowMs = Date.now()) {
  return {
    schemaVersion: 1,
    id,
    name: String(name || '未命名工程').trim().slice(0, 80) || '未命名工程',
    createdAt: nowMs,
    updatedAt: nowMs,
    canvas: {
      width: 1280,
      height: 720,
      bg: '#111318',
    },
    layers: [],
    view3d: {
      enabled: false,
      rotateX: 16,
      rotateY: -22,
      layerSpacing: 44,
    },
    svg: {
      name: '',
      templateId: '',
      xml: '',
      path: '',
      updatedAt: 0,
    },
    timeline: {
      resolution: '720p',
      width: 1280,
      height: 720,
      fps: 30,
      crossfadeSec: 0.4,
      preserveClipAudio: true,
      bgmPath: '',
      bgmName: '',
      bgmVolume: 0.28,
      bgmStartSec: 0,
      bgmFadeSec: 0.6,
      clips: [],
    },
    exports: [],
  }
}

export function normalizeLayer(raw, index = 0) {
  const slot = LAYER_SLOTS.includes(raw?.slot) ? raw.slot : LAYER_SLOTS[Math.min(index, LAYER_SLOTS.length - 1)]
  return {
    id: String(raw?.id || `layer_${randomBytes(4).toString('hex')}`),
    slot,
    name: String(raw?.name || path.basename(String(raw?.path || '')) || `图层 ${index + 1}`).slice(0, 80),
    path: String(raw?.path || ''),
    visible: raw?.visible !== false,
    opacity: clamp(raw?.opacity, 0, 1, 1),
    scale: clamp(raw?.scale, 0.1, 4, 1),
    x: clamp(raw?.x, -2000, 2000, 0),
    y: clamp(raw?.y, -2000, 2000, 0),
    depth: clamp(raw?.depth, 0, 4, index),
    pngInfo: raw?.pngInfo && typeof raw.pngInfo === 'object' ? { ...raw.pngInfo } : null,
  }
}

export function normalizeClip(raw, index = 0) {
  const clipPath = String(raw?.path || '')
  const ext = path.extname(clipPath).toLowerCase()
  const inferredKind = ['.png', '.jpg', '.jpeg', '.webp'].includes(ext) ? 'image' : 'video'
  const kind = raw?.kind === 'image' || raw?.kind === 'video' ? raw.kind : inferredKind
  const trimStart = clamp(raw?.trimStart, 0, 3600, 0)
  const rawTrimEnd = raw?.trimEnd === null || raw?.trimEnd === undefined || raw?.trimEnd === '' ? null : Number(raw.trimEnd)
  const trimEnd = Number.isFinite(rawTrimEnd) && rawTrimEnd > trimStart ? Math.min(3600, rawTrimEnd) : null
  return {
    id: String(raw?.id || `clip_${randomBytes(4).toString('hex')}`),
    kind,
    label: String(raw?.label || path.basename(clipPath) || `镜头 ${index + 1}`).slice(0, 80),
    path: clipPath,
    durationSec: clamp(raw?.durationSec, 0.5, 120, kind === 'image' ? 3.5 : 5),
    trimStart,
    trimEnd,
    volume: clamp(raw?.volume, 0, 2, 1),
    muteAudio: raw?.muteAudio === true,
    motion: ['none', 'zoom-in', 'zoom-out', 'pan-horizontal'].includes(raw?.motion) ? raw.motion : 'zoom-in',
  }
}

export function normalizeProject(raw, fallbackId = DEFAULT_STUDIO_PROJECT_ID, nowMs = Date.now()) {
  const id = sanitizeProjectId(raw?.id) || fallbackId
  const base = createEmptyProject(id, raw?.name || '默认创作工程', nowMs)
  const res = raw?.timeline?.resolution === '1080p' ? '1080p' : '720p'
  const defaultW = res === '1080p' ? 1920 : 1280
  const defaultH = res === '1080p' ? 1080 : 720
  return {
    ...base,
    name: String(raw?.name || base.name).trim().slice(0, 80) || base.name,
    createdAt: Number.isFinite(raw?.createdAt) ? raw.createdAt : base.createdAt,
    updatedAt: Number.isFinite(raw?.updatedAt) ? raw.updatedAt : nowMs,
    canvas: {
      width: clamp(raw?.canvas?.width, 256, 4096, 1280),
      height: clamp(raw?.canvas?.height, 256, 4096, 720),
      bg: typeof raw?.canvas?.bg === 'string' && raw.canvas.bg.length <= 32 ? raw.canvas.bg : '#111318',
    },
    layers: Array.isArray(raw?.layers) ? raw.layers.slice(0, MAX_RGBA_LAYERS).map(normalizeLayer) : [],
    view3d: {
      enabled: raw?.view3d?.enabled === true,
      rotateX: clamp(raw?.view3d?.rotateX, -65, 65, 16),
      rotateY: clamp(raw?.view3d?.rotateY, -75, 75, -22),
      layerSpacing: clamp(raw?.view3d?.layerSpacing, 0, 140, 44),
    },
    svg: {
      name: typeof raw?.svg?.name === 'string' ? raw.svg.name.slice(0, 120) : '',
      templateId: typeof raw?.svg?.templateId === 'string' ? raw.svg.templateId.slice(0, 64) : '',
      xml: typeof raw?.svg?.xml === 'string' ? raw.svg.xml.slice(0, 512_000) : '',
      path: typeof raw?.svg?.path === 'string' ? raw.svg.path.slice(0, 512) : '',
      updatedAt: Number.isFinite(raw?.svg?.updatedAt) ? raw.svg.updatedAt : 0,
    },
    timeline: {
      resolution: res,
      width: clamp(raw?.timeline?.width, 320, 3840, defaultW),
      height: clamp(raw?.timeline?.height, 240, 2160, defaultH),
      fps: clamp(raw?.timeline?.fps, 15, 60, 30),
      crossfadeSec: clamp(raw?.timeline?.crossfadeSec, 0, 2, 0.4),
      preserveClipAudio: raw?.timeline?.preserveClipAudio !== false,
      bgmPath: typeof raw?.timeline?.bgmPath === 'string' ? raw.timeline.bgmPath : '',
      bgmName: typeof raw?.timeline?.bgmName === 'string' ? raw.timeline.bgmName.slice(0, 120) : '',
      bgmVolume: clamp(raw?.timeline?.bgmVolume, 0, 2, 0.28),
      bgmStartSec: clamp(raw?.timeline?.bgmStartSec, 0, 3600, 0),
      bgmFadeSec: clamp(raw?.timeline?.bgmFadeSec, 0, 10, 0.6),
      clips: Array.isArray(raw?.timeline?.clips) ? raw.timeline.clips.slice(0, MAX_TIMELINE_CLIPS).map(normalizeClip) : [],
    },
    exports: Array.isArray(raw?.exports) ? raw.exports.slice(0, MAX_EXPORTS_HISTORY) : [],
  }
}

export function createStudioProjectStore({
  configDir = path.join(os.homedir(), '.config', 'orca-craft-flow'),
  now = Date.now,
} = {}) {
  const projectsRoot = path.join(configDir, 'projects')
  const indexPath = path.join(projectsRoot, 'projects-index.json')

  function ensureRoot() {
    ensurePrivateDirSync(projectsRoot)
  }

  function projectDir(projectId) {
    const id = sanitizeProjectId(projectId)
    if (!id) throw new Error('无效的工程 ID。')
    const dir = path.join(projectsRoot, id)
    if (!dir.startsWith(projectsRoot + path.sep)) throw new Error('工程目录越界。')
    return dir
  }

  function projectFilePath(projectId) {
    return path.join(projectDir(projectId), 'project.json')
  }

  function loadIndex() {
    ensureRoot()
    let idx = { activeProjectId: DEFAULT_STUDIO_PROJECT_ID, order: [DEFAULT_STUDIO_PROJECT_ID] }
    if (fs.existsSync(indexPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(indexPath, 'utf8'))
        const order = Array.isArray(parsed?.order)
          ? parsed.order.map(sanitizeProjectId).filter(Boolean)
          : []
        const active = sanitizeProjectId(parsed?.activeProjectId) || order[0] || DEFAULT_STUDIO_PROJECT_ID
        idx = {
          activeProjectId: active,
          order: order.length ? Array.from(new Set(order)) : [active],
        }
      } catch {}
    }
    if (!idx.order.includes(idx.activeProjectId)) {
      idx.order.unshift(idx.activeProjectId)
    }
    return idx
  }

  function saveIndex(idx) {
    ensureRoot()
    atomicWriteJson(indexPath, idx, 0o600)
  }

  function readProjectFromDisk(projectId) {
    const file = projectFilePath(projectId)
    if (!fs.existsSync(file)) return null
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
      return normalizeProject(parsed, projectId, now())
    } catch {
      return null
    }
  }

  function saveProject(project) {
    const normalized = normalizeProject(project, project?.id || DEFAULT_STUDIO_PROJECT_ID, now())
    normalized.updatedAt = now()
    const dir = projectDir(normalized.id)
    ensurePrivateDirSync(dir)
    atomicWriteJson(projectFilePath(normalized.id), normalized, 0o600)
    const idx = loadIndex()
    if (!idx.order.includes(normalized.id)) {
      idx.order.unshift(normalized.id)
      saveIndex(idx)
    }
    return normalized
  }

  function getProject(projectId) {
    const idx = loadIndex()
    const targetId = sanitizeProjectId(projectId) || idx.activeProjectId || DEFAULT_STUDIO_PROJECT_ID
    let proj = readProjectFromDisk(targetId)
    if (!proj) {
      proj = createEmptyProject(targetId, targetId === DEFAULT_STUDIO_PROJECT_ID ? '默认创作工程' : targetId, now())
      saveProject(proj)
    }
    return proj
  }

  function listProjects() {
    const idx = loadIndex()
    // Ensure active exists
    getProject(idx.activeProjectId)
    const items = []
    for (const id of idx.order) {
      const p = readProjectFromDisk(id)
      if (!p) continue
      items.push({
        id: p.id,
        name: p.name,
        createdAt: p.createdAt,
        updatedAt: p.updatedAt,
        clipCount: p.timeline.clips.length,
        layerCount: p.layers.length,
        hasSvg: Boolean(p.svg?.xml),
        exportCount: p.exports.length,
        active: p.id === idx.activeProjectId,
      })
    }
    if (!items.length) {
      const def = getProject(DEFAULT_STUDIO_PROJECT_ID)
      items.push({
        id: def.id,
        name: def.name,
        createdAt: def.createdAt,
        updatedAt: def.updatedAt,
        clipCount: def.timeline.clips.length,
        layerCount: def.layers.length,
        hasSvg: Boolean(def.svg?.xml),
        exportCount: def.exports.length,
        active: true,
      })
    }
    return {
      activeProjectId: idx.activeProjectId,
      projects: items,
    }
  }

  function createProject({ name = '' } = {}) {
    const idx = loadIndex()
    if (idx.order.length >= MAX_STUDIO_PROJECTS) {
      throw new Error(`最多支持创建 ${MAX_STUDIO_PROJECTS} 个 Studio 工程，请先删除不需要的旧工程。`)
    }
    const id = `proj_${randomBytes(4).toString('hex')}`
    const cleanName = String(name || '').trim().slice(0, 80) || `创作工程 ${idx.order.length + 1}`
    const proj = createEmptyProject(id, cleanName, now())
    idx.order.unshift(id)
    idx.activeProjectId = id
    saveIndex(idx)
    saveProject(proj)
    return proj
  }

  function selectProject(projectId) {
    const id = sanitizeProjectId(projectId)
    if (!id) throw new Error('工程 ID 无效。')
    const proj = readProjectFromDisk(id)
    if (!proj) throw new Error(`找不到工程：${id}`)
    const idx = loadIndex()
    idx.activeProjectId = id
    if (!idx.order.includes(id)) idx.order.unshift(id)
    saveIndex(idx)
    return proj
  }

  function renameProject(projectId, name) {
    const cleanName = String(name || '').trim().slice(0, 80)
    if (!cleanName) throw new Error('工程名称不能为空。')
    const proj = getProject(projectId)
    proj.name = cleanName
    return saveProject(proj)
  }

  function deleteProject(projectId) {
    const idx = loadIndex()
    const id = sanitizeProjectId(projectId)
    if (!id || !idx.order.includes(id)) throw new Error('找不到要删除的工程。')
    if (idx.order.length <= 1) throw new Error('至少需要保留 1 个 Studio 工程。')
    idx.order = idx.order.filter((x) => x !== id)
    if (idx.activeProjectId === id) {
      idx.activeProjectId = idx.order[0]
    }
    saveIndex(idx)
    try {
      fs.rmSync(projectDir(id), { recursive: true, force: true })
    } catch {}
    return { deleted: id, activeProjectId: idx.activeProjectId, project: getProject(idx.activeProjectId) }
  }

  function mutateProject(projectId, mutator) {
    const proj = getProject(projectId)
    const updated = mutator(proj) || proj
    return saveProject(updated)
  }

  return {
    projectsRoot,
    projectDir,
    projectFilePath,
    listProjects,
    getProject,
    saveProject,
    createProject,
    selectProject,
    renameProject,
    deleteProject,
    mutateProject,
  }
}
