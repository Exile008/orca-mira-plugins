// Zero-dependency Flow Pack loader, SHA-256 whole-directory tree audit gate,
// tamper detection, declarative prompt/SVG compiler, and sandboxed script runner.
// Adapted from ZSeven-W/craft-flow (MIT License).
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { atomicWriteJson } from '../lib/fs-store.mjs'
import { getSvgTemplate, inspectSvgTextNodes, updateSvgTextNode } from './svg-live.mjs'
import { findFfmpegBin } from './timeline-compositor.mjs'

const execFileAsync = promisify(execFile)

export const TRUST_POLICY_VERSION = 2
export const MAX_AUDIT_PREVIEW_BYTES = 64_000
const MAX_PACK_FILES = 60
const MAX_PACK_TOTAL_BYTES = 12 * 1024 * 1024
const SKIP_METADATA_NAMES = new Set(['.DS_Store', 'Thumbs.db'])
const SCRIPT_EXTS = new Set(['.py', '.sh', '.bash', '.zsh', '.js', '.mjs', '.cjs', '.rb', '.pl'])
const BINARY_PACK_EXTS = new Set([
  '.pyc', '.pyo', '.so', '.dylib', '.dll', '.node', '.exe', '.wasm', '.bin',
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.mp4', '.mp3', '.wav', '.zip', '.gz', '.tar', '.pdf',
])
const STRICT_UTF8_DECODER = new TextDecoder('utf-8', { fatal: true })

export function getPluginSrcRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
}

function isBinaryOrNonUtf8Buffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false
  if (buf.includes(0)) return true
  try {
    STRICT_UTF8_DECODER.decode(buf)
  } catch {
    return true
  }
  let ctrlCount = 0
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i]
    if (b < 9 || (b > 13 && b < 32)) ctrlCount++
  }
  return ctrlCount / buf.length > 0.05
}

export function sha256Equal(a, b) {
  const sa = String(a || '').trim().toLowerCase()
  const sb = String(b || '').trim().toLowerCase()
  if (!/^[a-f0-9]{64}$/.test(sa) || !/^[a-f0-9]{64}$/.test(sb)) return false
  return crypto.timingSafeEqual(Buffer.from(sa, 'utf8'), Buffer.from(sb, 'utf8'))
}

/**
 * Computes deterministic whole-directory SHA-256 tree digest over EVERY file in a Flow Pack.
 * Rejects symbolic links, __pycache__, oversized packs, and path escapes.
 */
export function computePackTreeDigest(packDir, { includeBuffers = false } = {}) {
  if (!packDir || !fs.existsSync(packDir)) {
    throw new Error('工作流目录不存在。')
  }
  const rootLstat = fs.lstatSync(packDir)
  if (rootLstat.isSymbolicLink() || !rootLstat.isDirectory()) {
    throw new Error('工作流根目录不可为符号链接或非目录。')
  }
  const realRoot = fs.realpathSync(packDir)
  const relFiles = []
  let totalBytes = 0

  function walk(currDir, relPrefix) {
    const entries = fs.readdirSync(currDir, { withFileTypes: true })
    for (const ent of entries) {
      if (SKIP_METADATA_NAMES.has(ent.name)) continue
      const full = path.join(currDir, ent.name)
      const st = fs.lstatSync(full)
      if (st.isSymbolicLink()) {
        throw new Error(`安全拦截：工作流目录包含符号链接（${relPrefix ? `${relPrefix}/` : ''}${ent.name}）。`)
      }
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name
      if (st.isDirectory()) {
        if (ent.name === '__pycache__') {
          throw new Error(`安全拦截：工作流目录包含未源码化的缓存目录（${rel}），请清理后重试。`)
        }
        if (ent.name === '.git' || ent.name === 'node_modules') continue
        walk(full, rel)
      } else if (st.isFile()) {
        if (relFiles.length >= MAX_PACK_FILES) {
          throw new Error(`工作流文件数超过安全上限（>${MAX_PACK_FILES}）。`)
        }
        totalBytes += st.size
        if (totalBytes > MAX_PACK_TOTAL_BYTES) {
          throw new Error(`工作流总体积超过安全上限（>${Math.round(MAX_PACK_TOTAL_BYTES / 1024 / 1024)} MB）。`)
        }
        const realFull = fs.realpathSync(full)
        if (!realFull.startsWith(realRoot + path.sep)) {
          throw new Error(`工作流文件越界：${rel}`)
        }
        relFiles.push({ relPath: rel, fullPath: full, sizeBytes: st.size })
      }
    }
  }

  walk(packDir, '')
  relFiles.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0))

  const treeHash = crypto.createHash('sha256')
  const files = []
  let hasExternalScript = false

  for (const f of relFiles) {
    const buf = fs.readFileSync(f.fullPath)
    const fileSha = crypto.createHash('sha256').update(buf).digest('hex')
    treeHash.update(`${f.relPath}\0${buf.length}\0`)
    treeHash.update(buf)
    treeHash.update('\n')
    const ext = path.extname(f.relPath).toLowerCase()
    const isBinary = BINARY_PACK_EXTS.has(ext) || isBinaryOrNonUtf8Buffer(buf)
    const isScript = SCRIPT_EXTS.has(ext)
    if (isScript) hasExternalScript = true
    files.push({
      relPath: f.relPath,
      fullPath: f.fullPath,
      sizeBytes: buf.length,
      sha256: fileSha,
      isBinary,
      isScript,
      ...(includeBuffers ? { buffer: buf } : {}),
    })
  }

  return {
    digest: treeHash.digest('hex'),
    files,
    totalBytes,
    hasExternalScript,
  }
}

export function loadWorkflowState(stateDir) {
  if (!stateDir) return { trustedScripts: {}, baselineDigests: {} }
  const file = path.join(stateDir, 'workflows-state.json')
  if (!fs.existsSync(file)) return { trustedScripts: {}, baselineDigests: {} }
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'))
    return {
      trustedScripts:
        parsed?.trustedScripts && typeof parsed.trustedScripts === 'object' && !Array.isArray(parsed.trustedScripts)
          ? parsed.trustedScripts
          : {},
      baselineDigests:
        parsed?.baselineDigests && typeof parsed.baselineDigests === 'object' && !Array.isArray(parsed.baselineDigests)
          ? parsed.baselineDigests
          : {},
    }
  } catch {
    return { trustedScripts: {}, baselineDigests: {} }
  }
}

export function saveWorkflowState(stateDir, state) {
  if (!stateDir) return state
  atomicWriteJson(path.join(stateDir, 'workflows-state.json'), state, 0o600)
  return state
}

export function isTrustedScriptEntry(wfState, packId, digest) {
  const entry = wfState?.trustedScripts?.[packId]
  return Boolean(
    entry &&
      typeof entry === 'object' &&
      entry.policyVersion === TRUST_POLICY_VERSION &&
      sha256Equal(entry.sha, digest),
  )
}

export function recordTrustedScript(stateDir, packId, digest) {
  const wfState = loadWorkflowState(stateDir)
  wfState.trustedScripts[packId] = {
    sha: digest,
    policyVersion: TRUST_POLICY_VERSION,
    trustedAt: new Date().toISOString(),
  }
  wfState.baselineDigests[packId] = digest
  saveWorkflowState(stateDir, wfState)
  return wfState
}

/**
 * Discovers all bundled packs (5 in src/plaza/packs + 3 in src/workflows = 8 preset packs)
 * plus optional user packs, computing live SHA-256 digests and tamper flags.
 */
export function discoverFlowPacks({ srcRoot = getPluginSrcRoot(), stateDir = '', userWorkflowsDir = '' } = {}) {
  const wfState = loadWorkflowState(stateDir)
  const packs = new Map()

  const roots = [
    { dir: path.join(srcRoot, 'workflows'), source: 'builtin' },
    { dir: path.join(srcRoot, 'plaza', 'packs'), source: 'plaza' },
  ]
  if (userWorkflowsDir && fs.existsSync(userWorkflowsDir)) {
    roots.push({ dir: userWorkflowsDir, source: 'user' })
  }

  for (const { dir, source } of roots) {
    if (!fs.existsSync(dir)) continue
    let entries
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const ent of entries) {
      if (!ent.isDirectory() || ent.name.startsWith('.')) continue
      const packDir = path.join(dir, ent.name)
      const manifestPath = path.join(packDir, 'flow.json')
      if (!fs.existsSync(manifestPath)) continue

      try {
        const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
        const id = String(manifest.id || ent.name)
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9_-]+/g, '-')
        if (!id) continue
        const tree = computePackTreeDigest(packDir)
        const runtime = manifest.runtime === 'script' || tree.hasExternalScript ? 'script' : 'declarative'
        const hasBinaryFiles = tree.files.some((f) => f.isBinary)
        const prevTrusted = wfState.trustedScripts?.[id]
        const prevBaseline = wfState.baselineDigests?.[id]
        const tampered = Boolean(
          (prevTrusted?.sha && !sha256Equal(prevTrusted.sha, tree.digest)) ||
            (prevBaseline && !sha256Equal(prevBaseline, tree.digest)),
        )
        const audited = runtime === 'script' ? isTrustedScriptEntry(wfState, id, tree.digest) && !hasBinaryFiles : true

        packs.set(id, {
          id,
          name: String(manifest.name || id),
          zhName: String(manifest.zhName || manifest.name || id),
          badge: String(manifest.badge || 'FLOW'),
          category: String(manifest.category || 'effects'),
          author: String(manifest.author || 'Craft Flow Official'),
          version: String(manifest.version || '1.0.0'),
          description: String(manifest.description || ''),
          runtime,
          hasExternalScript: runtime === 'script' || tree.hasExternalScript,
          entry: manifest.entry ? String(manifest.entry) : '',
          inputs: Array.isArray(manifest.inputs) ? manifest.inputs : [],
          steps: Array.isArray(manifest.steps) ? manifest.steps : [],
          preSteps: Array.isArray(manifest.preSteps) ? manifest.preSteps : [],
          nextModule: String(manifest.nextModule || ''),
          source,
          dir: packDir,
          packSha256: tree.digest,
          fileCount: tree.files.length,
          files: tree.files.map((f) => ({
            relPath: f.relPath,
            sizeBytes: f.sizeBytes,
            sha256: f.sha256,
            isBinary: f.isBinary,
            isScript: f.isScript,
          })),
          hasBinaryFiles,
          requiresAudit: runtime === 'script' || tree.hasExternalScript,
          audited,
          tampered,
          lastTrustedSha256: prevTrusted?.sha || null,
        })
      } catch (err) {
        packs.set(ent.name, {
          id: ent.name,
          name: ent.name,
          zhName: ent.name,
          runtime: 'script',
          source,
          dir: packDir,
          valid: false,
          error: String(err?.message || err),
          packSha256: null,
          requiresAudit: true,
          audited: false,
          tampered: true,
        })
      }
    }
  }

  return Array.from(packs.values())
}

/**
 * Returns full source code and per-file + tree SHA-256 digests for the Source Audit dialog.
 */
export function inspectFlowPackAudit(packId, { srcRoot = getPluginSrcRoot(), stateDir = '', userWorkflowsDir = '' } = {}) {
  const all = discoverFlowPacks({ srcRoot, stateDir, userWorkflowsDir })
  const pack = all.find((p) => p.id === packId)
  if (!pack || !pack.dir) {
    throw new Error(`找不到工作流包：${packId}`)
  }
  const tree = computePackTreeDigest(pack.dir, { includeBuffers: true })
  const wfState = loadWorkflowState(stateDir)
  const files = tree.files.map((f) => ({
    relPath: f.relPath,
    sizeBytes: f.sizeBytes,
    sha256: f.sha256,
    isBinary: f.isBinary,
    isScript: f.isScript,
    content: f.isBinary ? '[二进制文件 — 无法按文本源码审计]' : f.buffer.toString('utf8'),
  }))
  const prevTrusted = wfState.trustedScripts?.[pack.id]
  return {
    id: pack.id,
    name: pack.name,
    zhName: pack.zhName,
    version: pack.version,
    author: pack.author,
    source: pack.source,
    runtime: pack.runtime,
    hasExternalScript: pack.hasExternalScript,
    entry: pack.entry,
    packSha256: tree.digest,
    requiresAudit: pack.requiresAudit,
    audited: pack.requiresAudit ? isTrustedScriptEntry(wfState, pack.id, tree.digest) : true,
    tampered: Boolean(prevTrusted?.sha && !sha256Equal(prevTrusted.sha, tree.digest)),
    lastTrustedSha256: prevTrusted?.sha || null,
    inputs: pack.inputs,
    files,
  }
}

export function interpolateTemplate(value, context) {
  if (typeof value === 'string') {
    return value.replace(/\{\{\s*([^}]+?)\s*\}\}/g, (_, expr) => {
      const parts = expr.split('.').map((s) => s.trim())
      let cur = context
      for (const p of parts) {
        if (cur === null || cur === undefined) return ''
        cur = cur[p]
      }
      if (cur === null || cur === undefined) return ''
      return String(cur)
    })
  }
  if (Array.isArray(value)) return value.map((v) => interpolateTemplate(v, context))
  if (value && typeof value === 'object') {
    const out = {}
    for (const [k, v] of Object.entries(value)) {
      out[k] = interpolateTemplate(v, context)
    }
    return out
  }
  return value
}

function buildResolvedInputs(pack, rawInputs = {}) {
  const resolved = {}
  for (const field of pack.inputs || []) {
    const val = rawInputs[field.id]
    if (val !== undefined && val !== null && val !== '') {
      resolved[field.id] = val
    } else if (field.default !== undefined) {
      resolved[field.id] = field.default
    } else {
      resolved[field.id] = field.type === 'boolean' ? false : ''
    }
  }
  return { ...rawInputs, ...resolved }
}

function buildSvgFromDeclarativePack(packId, inputs) {
  if (packId === 'xhs-vertical-cover') {
    const tpl = getSvgTemplate('xhs-poster-3x4')
    let xml = tpl.xml
    const title = String(inputs.title || 'AI 创意工坊实测').trim()
    const half = Math.ceil(title.length / 2)
    const t1 = title.length > 7 ? title.slice(0, half) : title
    const t2 = title.length > 7 ? title.slice(half) : String(inputs.tag || '保姆级干货')
    xml = updateSvgTextNode(xml, { id: 'tag', text: String(inputs.tag || '实测干货') }).xml
    xml = updateSvgTextNode(xml, { id: 'title1', text: t1 }).xml
    xml = updateSvgTextNode(xml, { id: 'title2', text: t2 }).xml
    if (inputs.subject) {
      xml = updateSvgTextNode(xml, { id: 'cardCaption', text: String(inputs.subject).slice(0, 34) }).xml
    }
    return { name: `小红书封面 · ${title}`, templateId: tpl.id, ...inspectSvgTextNodes(xml) }
  }
  if (packId === 'x-article-cover') {
    const tpl = getSvgTemplate('x-cover-5x2')
    let xml = tpl.xml
    const headline = String(inputs.headline || 'CRAFT FLOW').trim()
    const subtitle = String(inputs.subtitle || 'OPEN WORKFLOW ECOSYSTEM').trim()
    xml = updateSvgTextNode(xml, { id: 'headline', text: headline }).xml
    xml = updateSvgTextNode(xml, { id: 'subtitle', text: subtitle }).xml
    return { name: `X 封面 · ${headline}`, templateId: tpl.id, ...inspectSvgTextNodes(xml) }
  }
  return null
}

function findPythonCandidates({ fileExists = fs.existsSync, env = process.env } = {}) {
  const raw = [
    env.CRAFT_FLOW_PYTHON,
    '/opt/homebrew/bin/python3',
    '/usr/local/bin/python3',
    '/usr/bin/python3',
    ...String(env.PATH || '')
      .split(path.delimiter)
      .filter(Boolean)
      .map((d) => path.join(d, process.platform === 'win32' ? 'python.exe' : 'python3')),
  ].filter(Boolean)
  const seen = new Set()
  const out = []
  for (const c of raw) {
    if (seen.has(c)) continue
    seen.add(c)
    try {
      if (fileExists(c)) out.push(c)
    } catch {}
  }
  return out
}

/**
 * Executes a Flow Pack.
 * - For script packs (like `naked-eye-3d/run.py`): HARD SECURITY GATE — MUST supply `approvedSha256`
 *   matching the live recomputed SHA-256 tree digest! Otherwise rejects with `AUDIT_REQUIRED` / `SHA256_MISMATCH`
 *   and attaches full audit source payload.
 * - For declarative packs: compiles parameters into structured steps, ready-to-quote Google Flow prompt,
 *   and optional editable SVG draft for cover packs.
 */
export async function runFlowPack({
  packId,
  inputs = {},
  approvedSha256 = '',
  project = null,
  outputDir = '',
  srcRoot = getPluginSrcRoot(),
  stateDir = '',
  userWorkflowsDir = '',
  execFileFn = execFileAsync,
  fileExists = fs.existsSync,
  env = process.env,
} = {}) {
  const audit = inspectFlowPackAudit(packId, { srcRoot, stateDir, userWorkflowsDir })
  const all = discoverFlowPacks({ srcRoot, stateDir, userWorkflowsDir })
  const pack = all.find((p) => p.id === packId)
  if (!pack) throw new Error(`找不到工作流：${packId}`)

  const resolvedInputs = buildResolvedInputs(pack, inputs)

  // HARD SECURITY GATE for any script-bearing Flow Pack (NEVER bypassed!)
  if (pack.hasExternalScript || pack.runtime === 'script') {
    const liveTree = computePackTreeDigest(pack.dir)
    if (liveTree.files.some((f) => f.isBinary)) {
      throw Object.assign(
        new Error('安全拦截：该脚本工作流包含无法按文本审计的二进制文件，已拒绝执行。'),
        { code: 'BINARY_PACK_BLOCKED', audit },
      )
    }
    const cleanApproved = String(approvedSha256 || '').trim().toLowerCase()
    if (!cleanApproved) {
      throw Object.assign(
        new Error(
          `安全拦截：工作流「${pack.zhName}」包含可执行脚本（${pack.entry || 'script'}）。必须先阅读完整源码并确认 SHA-256（${liveTree.digest.slice(0, 16)}…），传入匹配的 approvedSha256 后才允许运行。`,
        ),
        { code: 'AUDIT_REQUIRED', packSha256: liveTree.digest, audit },
      )
    }
    if (!sha256Equal(cleanApproved, liveTree.digest)) {
      throw Object.assign(
        new Error(
          `安全拦截：源码 SHA-256 校验不匹配（期望 ${liveTree.digest.slice(0, 16)}…，传入 ${cleanApproved.slice(0, 16)}…），工作流文件可能已被修改！请重新审计完整源码后再确认。`,
        ),
        { code: 'SHA256_MISMATCH', packSha256: liveTree.digest, audit },
      )
    }

    // Record audited approval
    if (stateDir) {
      recordTrustedScript(stateDir, pack.id, liveTree.digest)
    }

    // Resolve safe script entry path strictly inside packDir
    const entryRel = String(pack.entry || '').replace(/\\/g, '/').replace(/^\.\//, '')
    if (!entryRel || entryRel.includes('..')) {
      throw new Error(`工作流入口脚本路径非法：${pack.entry}`)
    }
    const entryAbs = path.resolve(pack.dir, entryRel)
    const realRoot = fs.realpathSync(pack.dir)
    const realEntry = fs.realpathSync(entryAbs)
    if (!realEntry.startsWith(realRoot + path.sep)) {
      throw new Error('安全拦截：脚本入口越出工作流目录。')
    }

    const pythonCandidates = findPythonCandidates({ fileExists, env })
    if (!pythonCandidates.length) {
      throw new Error('未检测到本机 python3，无法运行脚本工作流。请先安装 Python 3 与 Pillow（pip3 install pillow）。')
    }

    const runOutDir = outputDir || path.join(os.tmpdir(), `cf-wf-out-${Date.now()}`)
    fs.mkdirSync(runOutDir, { recursive: true })
    const tmpCtxDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-wf-ctx-'))
    const ctxPath = path.join(tmpCtxDir, 'context.json')
    const resultPath = path.join(tmpCtxDir, 'result.json')

    const layers = Array.isArray(project?.layers) ? project.layers : []
    const ctxPayload = {
      packId: pack.id,
      inputs: resolvedInputs,
      project: {
        id: project?.id || 'default',
        name: project?.name || 'Default',
        layers: layers.map((l) => ({
          id: l.id,
          slot: l.slot,
          name: l.name,
          path: l.path,
          visible: l.visible !== false,
        })),
      },
      outputDir: runOutDir,
      resultPath,
    }
    fs.writeFileSync(ctxPath, JSON.stringify(ctxPayload, null, 2), 'utf8')

    // Minimal sanitized env — NEVER pass API keys or secrets to external scripts!
    const ffmpegPath = findFfmpegBin({ fileExists, env }) || ''
    const safeEnv = {
      PATH: env.PATH || '/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin',
      HOME: os.homedir(),
      LANG: env.LANG || 'en_US.UTF-8',
      TMPDIR: os.tmpdir(),
      PYTHONDONTWRITEBYTECODE: '1',
      ...(ffmpegPath ? { CRAFT_FLOW_FFMPEG: ffmpegPath } : {}),
    }

    try {
      let lastErr = null
      let succeeded = false
      for (let i = 0; i < pythonCandidates.length; i++) {
        const pythonBin = pythonCandidates[i]
        try {
          await execFileFn(pythonBin, ['-B', realEntry, '--context', ctxPath], {
            cwd: tmpCtxDir,
            env: safeEnv,
            timeout: 180_000,
          })
          succeeded = true
          break
        } catch (err) {
          lastErr = err
          const stderr = String(err?.stderr || err?.message || err)
          // If this python lacks Pillow (e.g. Homebrew PEP-668 python3) and another python3 exists, try the next one!
          if (/No module named ['"]PIL['"]/i.test(stderr) && i + 1 < pythonCandidates.length) {
            continue
          }
          throw err
        }
      }
      if (!succeeded && lastErr) throw lastErr
      if (!fs.existsSync(resultPath)) {
        throw new Error('脚本执行完成，但未生成结果文件 result.json。')
      }
      const scriptResult = JSON.parse(fs.readFileSync(resultPath, 'utf8'))
      return {
        ok: true,
        packId: pack.id,
        zhName: pack.zhName,
        runtime: 'script',
        packSha256: liveTree.digest,
        audited: true,
        ...scriptResult,
      }
    } catch (err) {
      const stderr = String(err?.stderr || err?.message || err)
      if (/No module named ['"]PIL['"]/i.test(stderr)) {
        throw new Error('运行破框裸眼 3D 脚本需要 Python Pillow 库。请在终端执行：pip3 install pillow 后重试。')
      }
      throw new Error(`工作流脚本执行失败：${stderr.trim().slice(0, 360)}`)
    } finally {
      try {
        fs.rmSync(tmpCtxDir, { recursive: true, force: true })
      } catch {}
    }
  }

  // Declarative Flow Pack: compile steps + ready-to-send Google Flow prompt + optional live SVG
  const ctx = { inputs: resolvedInputs, steps: {} }
  const compiledSteps = []
  let primaryFlowPrompt = ''
  let primaryFlowMode = 'image'
  let musicPrompt = ''

  for (const step of pack.steps || []) {
    if (step.when) {
      const cond = interpolateTemplate(step.when, ctx)
      if (!cond || cond === 'false' || cond === '0') continue
    }
    const args = interpolateTemplate(step.args || {}, ctx)
    compiledSteps.push({ id: step.id, action: step.action, args })
    if (!primaryFlowPrompt && typeof args.prompt === 'string' && args.prompt.trim() && step.action !== 'audio.music') {
      primaryFlowPrompt = args.prompt.trim()
      primaryFlowMode = step.action === 'video.generate' ? 'video' : 'image'
    }
    if (step.action === 'nb3.formfill' && !primaryFlowPrompt) {
      primaryFlowPrompt = `3D sculpted typography spelling "${args.text || ''}" made of ${args.material || 'amber glass'}, studio dark lighting, 16:9 composition, ultra detailed`
      primaryFlowMode = 'image'
    }
    if (step.action === 'audio.music' && typeof args.prompt === 'string') {
      musicPrompt = args.prompt.trim()
    }
  }

  const svgDraft = buildSvgFromDeclarativePack(pack.id, resolvedInputs)

  return {
    ok: true,
    packId: pack.id,
    zhName: pack.zhName,
    runtime: 'declarative',
    packSha256: pack.packSha256,
    audited: true,
    inputs: resolvedInputs,
    compiledSteps,
    compiledPrompt: primaryFlowPrompt,
    flowReady: primaryFlowPrompt ? { mode: primaryFlowMode, prompt: primaryFlowPrompt } : null,
    musicPrompt: musicPrompt || null,
    svgDraft,
    nextModule: pack.nextModule || (svgDraft ? 'svg' : 'generate'),
    summary: `已生成「${pack.zhName}」${compiledSteps.length} 步工作流方案，可一键送入 Google Flow 查价${svgDraft ? '或直接载入活字 SVG 画布编辑' : ''}。`,
  }
}
