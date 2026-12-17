// Pure Node 22 native RSA-SHA256 JWT signer & OAuth2 token exchanger for Google Vertex AI.
// Zero external dependencies (no jose / google-auth-library).
// Adapted from ZSeven-W/craft-flow (MIT License).
import crypto from 'node:crypto'

export const DEFAULT_VERTEX_LOCATION = 'global'
export const GOOGLE_OAUTH_TOKEN_URL = 'https://oauth2.googleapis.com/token'
export const CLOUD_PLATFORM_SCOPE = 'https://www.googleapis.com/auth/cloud-platform'

const VALID_PROJECT_RE = /^[a-z][a-z0-9-]{4,62}$|^\d{5,20}$/i
const VALID_LOCATION_RE = /^(?:global|[a-z]+-[a-z0-9-]+)$/i

// In-memory short-lived access token cache ONLY — NEVER persisted to disk.
let tokenCache = {
  cacheKey: '',
  accessToken: '',
  expiresAtMs: 0,
}

export function clearVertexTokenCache() {
  tokenCache = { cacheKey: '', accessToken: '', expiresAtMs: 0 }
}

export function maskSecretValue(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  if (s.length <= 8) return '****'
  return `${s.slice(0, 4)}****${s.slice(-4)}`
}

export function maskEmail(raw) {
  const s = String(raw || '').trim()
  const at = s.indexOf('@')
  if (at <= 0) return s ? '****' : ''
  const local = s.slice(0, at)
  const domain = s.slice(at + 1)
  const head = local.length <= 2 ? local[0] : local.slice(0, 2)
  return `${head}***@${domain}`
}

export function normalizeVertexLocation(raw, fallback = DEFAULT_VERTEX_LOCATION) {
  const s = String(raw || '').trim().toLowerCase()
  if (!s) return fallback
  if (!VALID_LOCATION_RE.test(s)) {
    throw new Error(`无效的 Vertex AI 区域标识：${raw}（示例：global、us-central1）。`)
  }
  return s
}

export function validateVertexProjectId(raw) {
  const s = String(raw || '').trim()
  if (!s) return ''
  if (!VALID_PROJECT_RE.test(s)) {
    throw new Error(`无效的 Google Cloud Project ID：${raw}`)
  }
  return s
}

export function parseServiceAccountJson(rawInput) {
  let obj
  if (typeof rawInput === 'string') {
    const trimmed = rawInput.trim()
    if (!trimmed) throw new Error('Service Account JSON 不能为空。')
    try {
      obj = JSON.parse(trimmed)
    } catch {
      throw new Error('Service Account JSON 格式无效，请粘贴完整的 JSON 密钥内容。')
    }
  } else if (rawInput && typeof rawInput === 'object' && !Array.isArray(rawInput)) {
    obj = rawInput
  } else {
    throw new Error('Service Account JSON 必须为 JSON 对象。')
  }

  if (obj.type !== 'service_account') {
    throw new Error('无效的 Service Account JSON：type 必须为 "service_account"。')
  }
  const clientEmail = String(obj.client_email || '').trim()
  const privateKey = String(obj.private_key || '').trim()
  if (!clientEmail || !clientEmail.includes('@')) {
    throw new Error('Service Account JSON 缺少有效的 client_email。')
  }
  if (!privateKey.includes('BEGIN') || !privateKey.includes('PRIVATE KEY')) {
    throw new Error('Service Account JSON 缺少有效的 PEM private_key。')
  }
  const tokenUri = String(obj.token_uri || GOOGLE_OAUTH_TOKEN_URL).trim()
  let parsedUri
  try {
    parsedUri = new URL(tokenUri)
  } catch {
    throw new Error('Service Account JSON 中的 token_uri 不是有效的 URL。')
  }
  const isLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsedUri.hostname.toLowerCase())
  if (parsedUri.protocol !== 'https:' && !(parsedUri.protocol === 'http:' && isLoopback)) {
    throw new Error(`安全拦截：token_uri 仅允许 HTTPS（已拒绝 ${parsedUri.protocol}）。`)
  }

  return {
    type: 'service_account',
    project_id: String(obj.project_id || '').trim(),
    private_key_id: String(obj.private_key_id || '').trim(),
    client_email: clientEmail,
    private_key: privateKey,
    token_uri: tokenUri,
  }
}

function base64UrlJson(obj) {
  return Buffer.from(JSON.stringify(obj), 'utf8').toString('base64url')
}

/**
 * Signs a Google OAuth2 Service Account JWT assertion using Node 22 native `crypto.createSign('RSA-SHA256')`.
 */
export function signVertexServiceAccountJwt(
  serviceAccount,
  { nowSec = Math.floor(Date.now() / 1000), scope = CLOUD_PLATFORM_SCOPE, ttlSec = 3600 } = {},
) {
  const sa = parseServiceAccountJson(serviceAccount)
  const iat = Math.floor(Number(nowSec) || Math.floor(Date.now() / 1000))
  const exp = iat + Math.max(60, Math.min(3600, Math.floor(Number(ttlSec) || 3600)))

  const header = {
    alg: 'RS256',
    typ: 'JWT',
    ...(sa.private_key_id ? { kid: sa.private_key_id } : {}),
  }
  const payload = {
    iss: sa.client_email,
    sub: sa.client_email,
    scope,
    aud: sa.token_uri || GOOGLE_OAUTH_TOKEN_URL,
    iat,
    exp,
  }

  const signingInput = `${base64UrlJson(header)}.${base64UrlJson(payload)}`
  const signer = crypto.createSign('RSA-SHA256')
  signer.update(signingInput)
  signer.end()
  const signature = signer.sign(sa.private_key).toString('base64url')
  return `${signingInput}.${signature}`
}

/**
 * Exchanges a Service Account JSON credential for a short-lived Google OAuth2 Bearer access token.
 */
export async function exchangeVertexAccessToken(
  serviceAccount,
  { fetchFn = globalThis.fetch, tokenUrlOverride = '', nowMs = Date.now, signal = null } = {},
) {
  const sa = parseServiceAccountJson(serviceAccount)
  const keyFingerprint = crypto
    .createHash('sha256')
    .update(`${sa.client_email}\0${sa.private_key_id}\0${sa.private_key.length}\0${tokenUrlOverride || ''}`)
    .digest('hex')
    .slice(0, 24)

  const currentMs = nowMs()
  if (tokenCache.cacheKey === keyFingerprint && tokenCache.accessToken && currentMs < tokenCache.expiresAtMs - 120_000) {
    return { accessToken: tokenCache.accessToken, expiresAtMs: tokenCache.expiresAtMs, cached: true }
  }

  let tokenUrl = sa.token_uri || GOOGLE_OAUTH_TOKEN_URL
  if (tokenUrlOverride) {
    const parsed = new URL(tokenUrlOverride)
    const isLoopback = ['127.0.0.1', 'localhost', '::1', '[::1]'].includes(parsed.hostname.toLowerCase())
    if (parsed.protocol === 'https:' || (parsed.protocol === 'http:' && isLoopback)) {
      tokenUrl = parsed.toString()
    }
  }

  const assertion = signVertexServiceAccountJwt(sa, { nowSec: Math.floor(currentMs / 1000) })
  const body = new URLSearchParams({
    grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
    assertion,
  }).toString()

  const res = await fetchFn(tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body,
    signal: signal || undefined,
  })
  const text = await res.text()
  let parsed = null
  try {
    parsed = JSON.parse(text)
  } catch {}
  if (!res.ok || !parsed?.access_token) {
    const msg = parsed?.error_description || parsed?.error || text.slice(0, 200)
    throw new Error(`Vertex AI Service Account 获取 OAuth 令牌失败（HTTP ${res.status}: ${msg}）。`)
  }
  const expiresInSec = Math.max(60, Number(parsed.expires_in) || 3600)
  const expiresAtMs = currentMs + expiresInSec * 1000
  tokenCache = {
    cacheKey: keyFingerprint,
    accessToken: String(parsed.access_token),
    expiresAtMs,
  }
  return { accessToken: tokenCache.accessToken, expiresAtMs, cached: false }
}

export function buildVertexHost(location = DEFAULT_VERTEX_LOCATION, customBaseUrl = '') {
  if (customBaseUrl && String(customBaseUrl).trim()) {
    return String(customBaseUrl).trim().replace(/\/+$/, '')
  }
  const loc = normalizeVertexLocation(location)
  return loc === 'global' ? 'https://aiplatform.googleapis.com' : `https://${loc}-aiplatform.googleapis.com`
}

export function buildVertexModelUrl({
  projectId,
  location = DEFAULT_VERTEX_LOCATION,
  model,
  method = 'generateContent',
  apiVersion = 'v1',
  customBaseUrl = '',
}) {
  const safeProj = validateVertexProjectId(projectId)
  if (!safeProj) {
    throw new Error('Vertex AI 缺少 Google Cloud Project ID，请在设置中填写或检查 Service Account JSON。')
  }
  const safeLoc = normalizeVertexLocation(location)
  const host = buildVertexHost(safeLoc, customBaseUrl)
  return `${host}/${apiVersion}/projects/${encodeURIComponent(safeProj)}/locations/${encodeURIComponent(safeLoc)}/publishers/google/models/${encodeURIComponent(model)}:${method}`
}
