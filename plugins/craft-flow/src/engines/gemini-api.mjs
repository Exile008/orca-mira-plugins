// Optional Gemini API Key & Vertex AI Service Account advanced tools backed EXCLUSIVELY
// by Orca's encrypted `secrets:own` OS keyring. Plaintext secrets are NEVER written to disk
// or returned over RPC/MCP. Zero external dependencies.
import crypto from 'node:crypto'
import fs from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { sanitizeFileStem, saveMediaBuffer } from '../lib/outputs.mjs'
import { getMimeByPath, inspectImageFile } from './png-inspect.mjs'
import { inspectSvgTextNodes, sanitizeSvgXml } from './svg-live.mjs'
import { LAYER_SLOTS } from './studio-project.mjs'
import {
  buildVertexModelUrl,
  clearVertexTokenCache,
  DEFAULT_VERTEX_LOCATION,
  exchangeVertexAccessToken,
  maskEmail,
  maskSecretValue,
  normalizeVertexLocation,
  parseServiceAccountJson,
  validateVertexProjectId,
} from './vertex-auth.mjs'

export const API_SECRETS_KEY = 'craftFlowApiCredentials'
export const DEFAULT_GEMINI_BASE_URL = 'https://generativelanguage.googleapis.com'
export const DEFAULT_TEXT_SVG_MODEL = 'gemini-2.5-flash'
export const DEFAULT_IMAGE_MODEL = 'gemini-2.5-flash-image'
export const DEFAULT_EXTRACT_MODEL = 'gemini-nano-banana-3'
export const BILLING_NOTICE = '另行计费 · 不扣 Google Flow 积分'

export function validateApiBaseUrl(rawUrl) {
  const s = String(rawUrl || '').trim()
  if (!s) return DEFAULT_GEMINI_BASE_URL
  let parsed
  try {
    parsed = new URL(s)
  } catch {
    throw new Error(`无效的 Gemini API Base URL：${s}`)
  }
  const host = parsed.hostname.toLowerCase()
  const isLoopback = host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
  if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
    throw new Error(`安全拦截：非本机 API Base URL 仅支持 HTTPS（已拒绝 ${parsed.protocol}）。`)
  }
  return `${parsed.origin}${parsed.pathname.replace(/\/+$/, '')}`
}

export function createGeminiApiService({
  orca,
  fetchFn = globalThis.fetch,
  now = Date.now,
} = {}) {
  async function readSecretsRaw() {
    try {
      const res = await orca.host.call('secrets.get', { key: API_SECRETS_KEY })
      if (typeof res?.value === 'string' && res.value.trim()) {
        const parsed = JSON.parse(res.value)
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed
        }
      }
    } catch {}
    return {}
  }

  /**
   * Returns sanitized configuration status ONLY — NEVER exposes plaintext API keys or private keys!
   */
  async function getStatus() {
    const raw = await readSecretsRaw()
    const geminiKey = typeof raw.geminiApiKey === 'string' ? raw.geminiApiKey.trim() : ''
    const geminiBaseUrl = typeof raw.geminiBaseUrl === 'string' && raw.geminiBaseUrl.trim() ? raw.geminiBaseUrl.trim() : DEFAULT_GEMINI_BASE_URL
    let vertexSa = null
    if (raw.vertexServiceAccountJson) {
      try {
        vertexSa = parseServiceAccountJson(raw.vertexServiceAccountJson)
      } catch {}
    }
    const vertexProjectId = String(raw.vertexProjectId || vertexSa?.project_id || '').trim()
    const vertexLocation = String(raw.vertexLocation || DEFAULT_VERTEX_LOCATION).trim() || DEFAULT_VERTEX_LOCATION
    const preferredProvider = raw.preferredProvider === 'vertex' ? 'vertex' : raw.preferredProvider === 'gemini' ? 'gemini' : 'auto'

    const hasGeminiKey = Boolean(geminiKey)
    const hasVertexSa = Boolean(vertexSa && vertexProjectId)
    const configured = hasGeminiKey || hasVertexSa
    const activeProvider =
      preferredProvider === 'vertex' && hasVertexSa
        ? 'vertex'
        : preferredProvider === 'gemini' && hasGeminiKey
          ? 'gemini'
          : hasGeminiKey
            ? 'gemini'
            : hasVertexSa
              ? 'vertex'
              : 'none'

    return {
      configured,
      activeProvider,
      preferredProvider,
      hasGeminiKey,
      geminiKeyMasked: hasGeminiKey ? maskSecretValue(geminiKey) : '',
      geminiBaseUrl,
      hasVertexSa,
      vertexClientEmailMasked: vertexSa ? maskEmail(vertexSa.client_email) : '',
      vertexProjectId,
      vertexLocation,
      storage: 'orca.secrets:own',
      billingNotice: BILLING_NOTICE,
      capabilities: configured
        ? {
            aiSvg: true,
            aiSvgLayering: true,
            aiImageEdit: true,
            aiLayerExtract: true,
            aiLayerSuggestions: true,
            aiUpscale: true,
            lyriaMusicApi: true,
          }
        : {
            aiSvg: false,
            aiSvgLayering: false,
            aiImageEdit: false,
            aiLayerExtract: false,
            aiLayerSuggestions: false,
            aiUpscale: false,
            lyriaMusicApi: false,
          },
    }
  }

  /**
   * Saves or updates encrypted credentials in Orca `secrets:own`.
   * Omitted/empty secret fields keep existing stored values unless `clearGeminiKey`/`clearVertexSa` is true.
   */
  async function saveCredentials(input = {}) {
    const prev = await readSecretsRaw()
    const next = { ...prev }

    if (input.clearGeminiKey === true) {
      delete next.geminiApiKey
    } else if (typeof input.geminiApiKey === 'string' && input.geminiApiKey.trim()) {
      const k = input.geminiApiKey.trim()
      if (k.length < 10) throw new Error('Gemini API Key 长度无效，请检查后重试。')
      next.geminiApiKey = k
    }

    if (typeof input.geminiBaseUrl === 'string') {
      next.geminiBaseUrl = validateApiBaseUrl(input.geminiBaseUrl)
    }

    if (input.clearVertexSa === true) {
      delete next.vertexServiceAccountJson
      delete next.vertexProjectId
      clearVertexTokenCache()
    } else if (typeof input.vertexServiceAccountJson === 'string' && input.vertexServiceAccountJson.trim()) {
      const sa = parseServiceAccountJson(input.vertexServiceAccountJson)
      next.vertexServiceAccountJson = JSON.stringify(sa)
      if (!input.vertexProjectId && sa.project_id) {
        next.vertexProjectId = validateVertexProjectId(sa.project_id)
      }
      clearVertexTokenCache()
    }

    if (typeof input.vertexProjectId === 'string' && input.vertexProjectId.trim()) {
      next.vertexProjectId = validateVertexProjectId(input.vertexProjectId)
    }
    if (typeof input.vertexLocation === 'string' && input.vertexLocation.trim()) {
      next.vertexLocation = normalizeVertexLocation(input.vertexLocation)
    }
    if (['auto', 'gemini', 'vertex'].includes(input.preferredProvider)) {
      next.preferredProvider = input.preferredProvider
    }

    await orca.host.call('secrets.set', { key: API_SECRETS_KEY, value: JSON.stringify(next) })
    return getStatus()
  }

  async function clearCredentials() {
    clearVertexTokenCache()
    await orca.host.call('secrets.delete', { key: API_SECRETS_KEY }).catch(() => {})
    return getStatus()
  }

  async function resolveAuth({ model, method = 'generateContent', apiVersion = 'v1beta' } = {}) {
    const raw = await readSecretsRaw()
    const geminiKey = typeof raw.geminiApiKey === 'string' ? raw.geminiApiKey.trim() : ''
    let vertexSa = null
    if (raw.vertexServiceAccountJson) {
      try {
        vertexSa = parseServiceAccountJson(raw.vertexServiceAccountJson)
      } catch {}
    }
    const vertexProjectId = String(raw.vertexProjectId || vertexSa?.project_id || '').trim()
    const vertexLocation = String(raw.vertexLocation || DEFAULT_VERTEX_LOCATION).trim() || DEFAULT_VERTEX_LOCATION
    const pref = raw.preferredProvider || 'auto'

    const useVertex =
      (pref === 'vertex' && vertexSa && vertexProjectId) ||
      (!geminiKey && vertexSa && vertexProjectId)

    if (useVertex) {
      const tok = await exchangeVertexAccessToken(vertexSa, { fetchFn, nowMs: now })
      const url = buildVertexModelUrl({
        projectId: vertexProjectId,
        location: vertexLocation,
        model,
        method,
        apiVersion: 'v1',
      })
      return {
        provider: 'vertex',
        url,
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${tok.accessToken}`,
        },
      }
    }

    if (geminiKey) {
      const baseUrl = validateApiBaseUrl(raw.geminiBaseUrl || DEFAULT_GEMINI_BASE_URL)
      const url = `${baseUrl}/${apiVersion}/models/${encodeURIComponent(model)}:${method}`
      return {
        provider: 'gemini',
        url,
        headers: {
          'content-type': 'application/json',
          'x-goog-api-key': geminiKey,
        },
      }
    }

    throw Object.assign(
      new Error('尚未配置 Gemini API Key 或 Vertex AI Service Account。请在「成品 & 设置」中填入加密密钥后再使用付费 API 进阶工具。'),
      { code: 'API_NOT_CONFIGURED' },
    )
  }

  async function callGenerateContent({ model = DEFAULT_TEXT_SVG_MODEL, contents, generationConfig }) {
    const auth = await resolveAuth({ model, method: 'generateContent' })
    const res = await fetchFn(auth.url, {
      method: 'POST',
      headers: auth.headers,
      body: JSON.stringify({
        contents,
        ...(generationConfig ? { generationConfig } : {}),
      }),
    })
    const text = await res.text()
    let data = null
    try {
      data = JSON.parse(text)
    } catch {}
    if (!res.ok || !data) {
      const msg = data?.error?.message || text.slice(0, 240)
      throw new Error(`Gemini/Vertex API 请求失败（HTTP ${res.status}: ${msg}）。`)
    }
    const parts = data?.candidates?.[0]?.content?.parts || []
    return { provider: auth.provider, model, parts, raw: data }
  }

  /**
   * Generates or rewrites an editable Live-Text SVG poster via Gemini/Vertex API.
   */
  async function generateOrRewriteSvg({ prompt, existingSvg = '', aspectRatio = '16:9', model = DEFAULT_TEXT_SVG_MODEL } = {}) {
    const cleanPrompt = String(prompt || '').trim()
    if (!cleanPrompt) throw new Error('请输入 SVG 海报设计需求或改写指令。')
    const dims = aspectRatio === '3:4' ? '900x1200' : aspectRatio === '5:2' ? '1200x480' : '1280x720'
    const sysInstruction = [
      `Output ONLY a clean, self-contained valid SVG document (<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dims.replace('x', ' ')}">...</svg>).`,
      'Keep every title, subtitle, and badge as separate readable <text id="..."> elements with clear font-size and fill attributes so users can live-edit them.',
      'NEVER include <script>, <foreignObject>, external URLs, or on* event handlers.',
      existingSvg ? `Rewrite/improve this existing SVG:\n${existingSvg.slice(0, 24000)}` : '',
      `Design request: ${cleanPrompt}`,
    ]
      .filter(Boolean)
      .join('\n\n')

    const res = await callGenerateContent({
      model,
      contents: [{ role: 'user', parts: [{ text: sysInstruction }] }],
    })
    const textOut = res.parts
      .map((p) => (typeof p?.text === 'string' ? p.text : ''))
      .join('\n')
    const safeXml = sanitizeSvgXml(textOut)
    const inspected = inspectSvgTextNodes(safeXml)
    return {
      ok: true,
      provider: res.provider,
      model: res.model,
      billingNotice: BILLING_NOTICE,
      ...inspected,
    }
  }

  /**
   * AI Image Edit, Upscale, or Auto Layer-Extraction Suggestions via Gemini/Vertex API.
   */
  async function runImageTool({
    imagePath,
    operation = 'layer_suggestions',
    prompt = '',
    model,
    outputDir = '',
  } = {}) {
    if (!imagePath || !fs.existsSync(imagePath)) {
      throw new Error('请先选择一张本地图片作为输入。')
    }
    const buf = fs.readFileSync(imagePath)
    const mimeType = getMimeByPath(imagePath)
    const inlineData = { mimeType, data: buf.toString('base64') }

    if (operation === 'layer_suggestions') {
      const res = await callGenerateContent({
        model: model || DEFAULT_TEXT_SVG_MODEL,
        contents: [
          {
            role: 'user',
            parts: [
              {
                text:
                  'Analyze this image for a 4-layer RGBA depth composition (background, midground, subject, foreground). ' +
                  'Respond in concise Chinese JSON with keys: summary, recommendedDepths (array of {slot, element, tip}), editPrompts (array of 2-3 actionable prompts). ' +
                  (prompt ? `Extra goal: ${prompt}` : ''),
              },
              { inlineData },
            ],
          },
        ],
      })
      const textOut = res.parts.map((p) => p?.text || '').join('\n').trim()
      return {
        ok: true,
        operation,
        provider: res.provider,
        model: res.model,
        billingNotice: BILLING_NOTICE,
        suggestion: textOut,
      }
    }

    const editPrompt =
      operation === 'upscale'
        ? `Upscale and enhance this image to ultra-crisp 2K/4K studio clarity, preserving exact subject, composition, and text sharpness. ${prompt}`
        : String(prompt || '').trim() || 'Refine studio lighting, contrast, and clean edges while preserving the main subject.'

    const res = await callGenerateContent({
      model: model || DEFAULT_IMAGE_MODEL,
      contents: [{ role: 'user', parts: [{ text: editPrompt }, { inlineData }] }],
      generationConfig: { responseModalities: ['IMAGE', 'TEXT'] },
    })

    const imgPart = res.parts.find((p) => p?.inlineData?.data && String(p.inlineData.mimeType || '').startsWith('image/'))
    if (!imgPart) {
      const note = res.parts.map((p) => p?.text || '').join('\n').trim()
      throw new Error(`模型未返回图片数据${note ? `（模型说明：${note.slice(0, 160)}）` : ''}。`)
    }
    const outBuf = Buffer.from(imgPart.inlineData.data, 'base64')
    if (!outputDir) throw new Error('缺少输出目录。')
    const saved = await saveMediaBuffer(outBuf, {
      outputDir,
      fileNameHint: `${operation}_${path.basename(imagePath, path.extname(imagePath))}`,
      expectedKind: 'image',
      now: now(),
    })
    return {
      ok: true,
      operation,
      provider: res.provider,
      model: res.model,
      billingNotice: BILLING_NOTICE,
      output: saved,
    }
  }

  /**
   * Optional paid-API Lyria 3.5 / Lyria 4 music generation.
   */
  async function generateLyriaMusic({
    prompt,
    model = 'lyria-3.5',
    mood = '',
    bpm = 100,
    outputDir = '',
  } = {}) {
    const cleanPrompt = String(prompt || '').trim()
    if (!cleanPrompt) throw new Error('请输入配乐描述提示词。')
    if (!outputDir) throw new Error('缺少输出目录。')
    const modelId = model === 'lyria-4' ? 'lyria-4-001' : 'lyria-002'
    const fullPrompt = [cleanPrompt, mood ? `Mood: ${mood}` : '', Number.isFinite(Number(bpm)) ? `${bpm} BPM` : '']
      .filter(Boolean)
      .join(', ')

    const auth = await resolveAuth({ model: modelId, method: 'predict', apiVersion: 'v1beta' })
    const res = await fetchFn(auth.url, {
      method: 'POST',
      headers: auth.headers,
      body: JSON.stringify({
        instances: [{ prompt: fullPrompt }],
        parameters: { sample_count: 1 },
      }),
    })
    const text = await res.text()
    let data = null
    try {
      data = JSON.parse(text)
    } catch {}
    if (!res.ok || !data) {
      const msg = data?.error?.message || text.slice(0, 220)
      throw new Error(`Lyria API 配乐请求失败（HTTP ${res.status}: ${msg}）。`)
    }
    const b64 =
      data?.predictions?.[0]?.bytesBase64Encoded ||
      data?.predictions?.[0]?.audioContent ||
      data?.candidates?.[0]?.content?.parts?.find((p) => p?.inlineData?.data)?.inlineData?.data ||
      ''
    if (!b64) {
      throw new Error('Lyria API 未返回音频数据，请检查模型权限或稍后重试。')
    }
    const audioBuf = Buffer.from(b64, 'base64')
    const saved = await saveMediaBuffer(audioBuf, {
      outputDir,
      fileNameHint: `lyria_api_${model.replace(/[^a-z0-9]/gi, '_')}`,
      expectedKind: 'audio',
      now: now(),
    })
    return {
      ok: true,
      provider: auth.provider,
      model: modelId,
      billingNotice: BILLING_NOTICE,
      output: saved,
    }
  }

  /**
   * 1:1 port of upstream ZSeven-W/craft-flow `runImageExtract`:
   * Calls `gemini-nano-banana-3` (or configured model) to decompose an image into 2–6
   * pixel-aligned RGBA PNG layers, parses layer names from accompanying text, writes
   * them to `<outputDir>/layers/<stem>_<ts>/`, and inspects each PNG via `inspectImageFile()`.
   */
  async function runImageExtract({
    imagePath,
    prompt = '',
    layerCount = 4,
    model = DEFAULT_EXTRACT_MODEL,
    outputDir = '',
  } = {}) {
    if (!imagePath || !fs.existsSync(imagePath)) {
      throw new Error('请先选择一张本地图片作为拆层输入。')
    }
    if (!outputDir) throw new Error('缺少图层输出目录。')
    const count = Math.max(2, Math.min(6, Math.floor(Number(layerCount) || 4)))
    const buf = fs.readFileSync(imagePath)
    const mimeType = getMimeByPath(imagePath)
    const inlineData = { mimeType, data: buf.toString('base64') }

    const extractPrompt = [
      `Decompose this image into exactly ${count} pixel-aligned PNG layer assets of the exact same canvas dimensions, ordered from back to front:`,
      '1. Clean background layer with foreground subjects cleanly inpainted.',
      '2. Midground / atmospheric depth layer on a transparent RGBA background.',
      '3. Primary foreground subject cutout on a transparent RGBA background (alpha=0 outside subject).',
      count >= 4 ? '4. Foreground accent / rim-light / overlay elements on a transparent RGBA background.' : '',
      count > 4 ? `5-${count}. Additional separated depth props/highlights on transparent RGBA backgrounds.` : '',
      'Return each separated layer as an inline PNG image part in back-to-front order, and also return a short JSON array of Chinese/English layer names like ["背景层","中景层","主体层","前景层"].',
      prompt ? `Extra instruction: ${String(prompt).trim()}` : '',
    ]
      .filter(Boolean)
      .join('\n')

    const startedAt = Date.now()
    const res = await callGenerateContent({
      model: model || DEFAULT_EXTRACT_MODEL,
      contents: [{ role: 'user', parts: [{ text: extractPrompt }, { inlineData }] }],
      generationConfig: { responseModalities: ['IMAGE', 'TEXT'] },
    })

    const imageParts = res.parts.filter(
      (p) => p?.inlineData?.data && String(p.inlineData.mimeType || '').startsWith('image/'),
    )
    if (!imageParts.length) {
      const note = res.parts.map((p) => p?.text || '').join('\n').trim()
      throw new Error(`模型未返回拆层图片数据${note ? `（模型说明：${note.slice(0, 180)}）` : ''}。`)
    }

    // Parse layer names from returned text parts (JSON array or numbered lines)
    const rawText = res.parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n').trim()
    let parsedNames = []
    if (rawText) {
      const jsonMatch = rawText.match(/\[[\s\S]*?\]/)
      if (jsonMatch) {
        try {
          const arr = JSON.parse(jsonMatch[0])
          if (Array.isArray(arr)) {
            parsedNames = arr
              .map((item) => (typeof item === 'string' ? item.trim() : typeof item?.name === 'string' ? item.name.trim() : ''))
              .filter(Boolean)
          }
        } catch {}
      }
      if (!parsedNames.length) {
        parsedNames = rawText
          .split(/\r?\n/)
          .map((line) => line.replace(/^\s*(?:\d+[\.\)、]|[-*•])\s*/, '').trim())
          .filter((line) => line.length > 0 && line.length <= 48 && !/^[\{\[\}\]]$/.test(line))
      }
    }

    const d = new Date(now())
    const pad = (n) => String(n).padStart(2, '0')
    const ts = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
    const stem = sanitizeFileStem(path.basename(imagePath, path.extname(imagePath)), 'image')
    const layersDir = path.join(outputDir, 'layers', `${stem}_api_${ts}_${crypto.randomBytes(2).toString('hex')}`)
    await mkdir(layersDir, { recursive: true })

    const defaultFileNames = [
      'layer_01_background.png',
      'layer_02_midground_atmosphere.png',
      'layer_03_subject_rgba.png',
      'layer_04_foreground_rim.png',
    ]
    const defaultLabels = ['背景层 (API)', '中景层 (API)', '主体层 (API RGBA)', '前景层 (API)']

    const layers = []
    for (let i = 0; i < Math.min(imageParts.length, 6); i++) {
      const part = imageParts[i]
      const outBuf = Buffer.from(part.inlineData.data, 'base64')
      const slot = LAYER_SLOTS[Math.min(i, LAYER_SLOTS.length - 1)]
      const fileName = defaultFileNames[i] || `layer_${String(i + 1).padStart(2, '0')}_${slot}.png`
      const outPath = path.join(layersDir, fileName)
      await writeFile(outPath, outBuf)
      const pngInfo = inspectImageFile(outPath)
      layers.push({
        slot,
        name: (parsedNames[i] || defaultLabels[i] || `图层 ${i + 1}`).slice(0, 64),
        fileName,
        path: outPath,
        depth: Math.min(i, 4),
        size: outBuf.length,
        width: pngInfo.width || null,
        height: pngInfo.height || null,
        hasAlpha: Boolean(pngInfo.hasAlpha),
        transparentRatio: Number(pngInfo.transparentRatio || 0),
        pngInfo,
      })
    }

    return {
      ok: true,
      engine: 'api',
      method: `gemini-api:${res.model}`,
      provider: res.provider,
      model: res.model,
      billingNotice: BILLING_NOTICE,
      elapsedMs: Date.now() - startedAt,
      sourcePath: imagePath,
      layersDir,
      width: layers[0]?.width || null,
      height: layers[0]?.height || null,
      layers,
    }
  }

  /**
   * 1:1 port of upstream ZSeven-W/craft-flow `runSvgLayering`:
   * Converts an input image into a clean, editable layered SVG with semantic `<g>` groups
   * and live-editable `<text id="...">` nodes, strictly sanitized against XSS.
   */
  async function runSvgLayering({
    imagePath,
    prompt = '',
    aspectRatio = '',
    model = DEFAULT_TEXT_SVG_MODEL,
  } = {}) {
    if (!imagePath || !fs.existsSync(imagePath)) {
      throw new Error('请先选择一张本地图片再进行 SVG 分层矢量化。')
    }
    const buf = fs.readFileSync(imagePath)
    const mimeType = getMimeByPath(imagePath)
    const inlineData = { mimeType, data: buf.toString('base64') }
    const imgInfo = inspectImageFile(imagePath)
    const dims =
      imgInfo.width && imgInfo.height
        ? `${imgInfo.width} ${imgInfo.height}`
        : aspectRatio === '3:4'
          ? '900 1200'
          : aspectRatio === '5:2'
            ? '1200 480'
            : '1280 720'

    const layeringPrompt = [
      `Convert this image into a clean, self-contained layered SVG document (<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${dims}">...</svg>).`,
      'Organize vector artwork into semantic <g id="layer-background">, <g id="layer-midground">, <g id="layer-subject">, and <g id="layer-foreground"> groups.',
      'Preserve every visible title, label, or caption as separate editable <text id="..."> elements with explicit x, y, font-size, font-weight, and fill attributes.',
      'NEVER include <script>, <foreignObject>, external URLs, or on* event handlers. Output ONLY the SVG XML.',
      prompt ? `Extra instruction: ${String(prompt).trim()}` : '',
    ]
      .filter(Boolean)
      .join('\n')

    const res = await callGenerateContent({
      model: model || DEFAULT_TEXT_SVG_MODEL,
      contents: [{ role: 'user', parts: [{ text: layeringPrompt }, { inlineData }] }],
    })
    const textOut = res.parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n')
    const safeXml = sanitizeSvgXml(textOut)
    const inspected = inspectSvgTextNodes(safeXml)
    return {
      ok: true,
      operation: 'svg_layering',
      provider: res.provider,
      model: res.model,
      billingNotice: BILLING_NOTICE,
      ...inspected,
    }
  }

  return {
    getStatus,
    saveCredentials,
    clearCredentials,
    generateOrRewriteSvg,
    runImageTool,
    runImageExtract,
    runSvgLayering,
    generateLyriaMusic,
  }
}
