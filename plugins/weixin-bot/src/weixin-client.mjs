// Zero-dependency Node 22 ESM client for Tencent's MIT-licensed Weixin iLink Bot HTTP API.
// Unofficial community implementation (not affiliated with Tencent Weixin).

import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename, extname } from 'node:path'

export const DEFAULT_BASE_URL = 'https://ilinkai.weixin.qq.com'
export const DEFAULT_CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c'
export const DEFAULT_BOT_TYPE = '3'
export const ILINK_APP_ID = 'bot'
const CLIENT_VERSION_UINT32 = (2 << 16) | (4 << 8) | 3 // 2.4.3

export const MessageItemType = {
  TEXT: 1,
  IMAGE: 2,
  VOICE: 3,
  FILE: 4,
  VIDEO: 5,
}

export const UploadMediaType = {
  IMAGE: 1,
  VIDEO: 2,
  FILE: 3,
}

function ensureTrailingSlash(url) {
  return url.endsWith('/') ? url : `${url}/`
}

function randomWechatUin() {
  const uint32 = randomBytes(4).readUInt32BE(0)
  return Buffer.from(String(uint32), 'utf8').toString('base64')
}

function buildBaseInfo() {
  return {
    channel_version: '0.1.0',
    bot_agent: 'OrcaWeixinBot/0.1.0',
  }
}

function buildCommonHeaders() {
  return {
    'iLink-App-Id': ILINK_APP_ID,
    'iLink-App-ClientVersion': String(CLIENT_VERSION_UINT32),
  }
}

function buildPostHeaders(token) {
  const headers = {
    'Content-Type': 'application/json',
    AuthorizationType: 'ilink_bot_token',
    'X-WECHAT-UIN': randomWechatUin(),
    ...buildCommonHeaders(),
  }
  if (token && String(token).trim()) {
    headers.Authorization = `Bearer ${String(token).trim()}`
  }
  return headers
}

export function encryptAesEcb(plaintext, key) {
  const cipher = createCipheriv('aes-128-ecb', key, null)
  return Buffer.concat([cipher.update(plaintext), cipher.final()])
}

export function decryptAesEcb(ciphertext, key) {
  const decipher = createDecipheriv('aes-128-ecb', key, null)
  return Buffer.concat([decipher.update(ciphertext), decipher.final()])
}

export function aesEcbPaddedSize(plaintextSize) {
  return Math.ceil((plaintextSize + 1) / 16) * 16
}

export function parseAesKey(aesKeyBase64) {
  const decoded = Buffer.from(String(aesKeyBase64 || ''), 'base64')
  if (decoded.length === 16) return decoded
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString('ascii'))) {
    return Buffer.from(decoded.toString('ascii'), 'hex')
  }
  throw new Error(`Invalid Weixin CDN aes_key length: ${decoded.length}`)
}

async function apiGetJson(baseUrl, endpoint, timeoutMs = 35000, fetchImpl = fetch) {
  const url = new URL(endpoint, ensureTrailingSlash(baseUrl))
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url.toString(), {
      method: 'GET',
      headers: buildCommonHeaders(),
      signal: ctrl.signal,
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`)
    return JSON.parse(text)
  } finally {
    clearTimeout(timer)
  }
}

async function apiPostJson(baseUrl, endpoint, payload, token, timeoutMs = 15000, fetchImpl = fetch, signal) {
  const url = new URL(endpoint, ensureTrailingSlash(baseUrl))
  const ctrl = new AbortController()
  const timer = setTimeout(() => ctrl.abort(), timeoutMs)
  try {
    const res = await fetchImpl(url.toString(), {
      method: 'POST',
      headers: buildPostHeaders(token),
      body: JSON.stringify(payload),
      signal: signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal,
    })
    const text = await res.text()
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${text.slice(0, 200)}`)
    return text.trim() ? JSON.parse(text) : {}
  } finally {
    clearTimeout(timer)
  }
}

export async function fetchQrCode({
  baseUrl = DEFAULT_BASE_URL,
  botType = DEFAULT_BOT_TYPE,
  localTokenList = [],
  fetchImpl = fetch,
} = {}) {
  const data = await apiPostJson(
    baseUrl,
    `ilink/bot/get_bot_qrcode?bot_type=${encodeURIComponent(botType)}`,
    { local_token_list: localTokenList },
    undefined,
    15000,
    fetchImpl
  )
  if (!data?.qrcode || !data?.qrcode_img_content) {
    throw new Error('微信接口未返回有效二维码，请稍后重试')
  }
  return {
    qrcode: String(data.qrcode),
    qrcodeUrl: String(data.qrcode_img_content),
  }
}

export async function pollQrStatus({
  baseUrl = DEFAULT_BASE_URL,
  qrcode,
  verifyCode,
  timeoutMs = 35000,
  fetchImpl = fetch,
}) {
  let endpoint = `ilink/bot/get_qrcode_status?qrcode=${encodeURIComponent(qrcode)}`
  if (verifyCode) endpoint += `&verify_code=${encodeURIComponent(verifyCode)}`
  try {
    return await apiGetJson(baseUrl, endpoint, timeoutMs, fetchImpl)
  } catch (err) {
    if (err?.name === 'AbortError') return { status: 'wait' }
    throw err
  }
}

export function createWeixinClient(creds, { fetchImpl = fetch, mediaTimeoutMs = 60000 } = {}) {
  const baseUrl = String(creds?.baseUrl || DEFAULT_BASE_URL)
  const token = String(creds?.botToken || '').trim()
  const cdnBaseUrl = String(creds?.cdnBaseUrl || DEFAULT_CDN_BASE_URL)
  if (!token) throw new Error('Missing Weixin botToken')

  return {
    baseUrl,
    cdnBaseUrl,

    async getUpdates(getUpdatesBuf = '', timeoutMs = 35000, signal) {
      try {
        return await apiPostJson(
          baseUrl,
          'ilink/bot/getupdates',
          { get_updates_buf: getUpdatesBuf || '', base_info: buildBaseInfo() },
          token,
          timeoutMs,
          fetchImpl,
          signal
        )
      } catch (err) {
        if (!signal?.aborted && err?.name === 'AbortError') {
          return { ret: 0, msgs: [], get_updates_buf: getUpdatesBuf }
        }
        throw err
      }
    },

    async sendText({ toUserId, text, contextToken }) {
      const clientId = `orca-wx-${randomUUID()}`
      await apiPostJson(
        baseUrl,
        'ilink/bot/sendmessage',
        {
          msg: {
            from_user_id: '',
            to_user_id: String(toUserId),
            client_id: clientId,
            message_type: 2,
            message_state: 2,
            item_list: [{ type: MessageItemType.TEXT, text_item: { text: String(text) } }],
            ...(contextToken ? { context_token: String(contextToken) } : {}),
          },
          base_info: buildBaseInfo(),
        },
        token,
        15000,
        fetchImpl
      )
      return { messageId: clientId }
    },

    async sendFile({ toUserId, filePath, caption, contextToken }) {
      const plaintext = await readFile(filePath)
      const fileName = basename(filePath)
      const ext = extname(fileName).toLowerCase()
      const isImage = ['.png', '.jpg', '.jpeg', '.webp', '.gif'].includes(ext)
      const isVideo = ['.mp4', '.mov', '.m4v'].includes(ext)
      const mediaType = isImage ? UploadMediaType.IMAGE : isVideo ? UploadMediaType.VIDEO : UploadMediaType.FILE

      const rawsize = plaintext.length
      const rawfilemd5 = createHash('md5').update(plaintext).digest('hex')
      const filesize = aesEcbPaddedSize(rawsize)
      const filekey = randomBytes(16).toString('hex')
      const aeskey = randomBytes(16)

      const upResp = await apiPostJson(
        baseUrl,
        'ilink/bot/getuploadurl',
        {
          filekey,
          media_type: mediaType,
          to_user_id: String(toUserId),
          rawsize,
          rawfilemd5,
          filesize,
          no_need_thumb: true,
          aeskey: aeskey.toString('hex'),
          base_info: buildBaseInfo(),
        },
        token,
        20000,
        fetchImpl
      )

      const uploadFullUrl = String(upResp?.upload_full_url || '').trim()
      const uploadParam = String(upResp?.upload_param || '').trim()
      if (!uploadFullUrl && !uploadParam) {
        throw new Error('微信 CDN 未返回上传参数')
      }
      const cdnUrl =
        uploadFullUrl ||
        `${cdnBaseUrl}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(filekey)}`

      const ciphertext = encryptAesEcb(plaintext, aeskey)
      const cdnRes = await fetchImpl(cdnUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: new Uint8Array(ciphertext),
      })
      if (!cdnRes.ok) {
        throw new Error(`微信 CDN 上传失败 (HTTP ${cdnRes.status})`)
      }
      const downloadParam = cdnRes.headers.get('x-encrypted-param')
      if (!downloadParam) {
        throw new Error('微信 CDN 响应缺少 x-encrypted-param')
      }

      const aesKeyB64 = Buffer.from(aeskey.toString('hex'), 'ascii').toString('base64')
      const mediaRef = { encrypt_query_param: downloadParam, aes_key: aesKeyB64, encrypt_type: 1 }

      if (caption && String(caption).trim()) {
        await this.sendText({ toUserId, text: String(caption).trim(), contextToken })
      }

      const item = isImage
        ? { type: MessageItemType.IMAGE, image_item: { media: mediaRef, mid_size: filesize } }
        : isVideo
          ? { type: MessageItemType.VIDEO, video_item: { media: mediaRef, video_size: filesize } }
          : { type: MessageItemType.FILE, file_item: { media: mediaRef, file_name: fileName, len: String(rawsize) } }

      const clientId = `orca-wx-${randomUUID()}`
      await apiPostJson(
        baseUrl,
        'ilink/bot/sendmessage',
        {
          msg: {
            from_user_id: '',
            to_user_id: String(toUserId),
            client_id: clientId,
            message_type: 2,
            message_state: 2,
            item_list: [item],
            ...(contextToken ? { context_token: String(contextToken) } : {}),
          },
          base_info: buildBaseInfo(),
        },
        token,
        15000,
        fetchImpl
      )
      return { messageId: clientId, fileName, size: rawsize, kind: isImage ? 'image' : isVideo ? 'video' : 'file' }
    },

    async downloadMedia({ encryptQueryParam, aesKeyBase64, fullUrl, signal }) {
      const url = fullUrl
        ? String(fullUrl)
        : `${cdnBaseUrl}/download?encrypted_query_param=${encodeURIComponent(encryptQueryParam)}`
      // Bound both the headers and body: the receiver awaits each attachment.
      const deadline = AbortSignal.timeout(mediaTimeoutMs)
      const res = await fetchImpl(url, { signal: signal ? AbortSignal.any([signal, deadline]) : deadline })
      if (!res.ok) throw new Error(`微信 CDN 下载失败 (HTTP ${res.status})`)
      const raw = Buffer.from(await res.arrayBuffer())
      if (aesKeyBase64) {
        return decryptAesEcb(raw, parseAesKey(aesKeyBase64))
      }
      return raw
    },

    async sendTyping({ toUserId, contextToken, status = 1 }) {
      try {
        const cfg = await apiPostJson(
          baseUrl,
          'ilink/bot/getconfig',
          { ilink_user_id: String(toUserId), ...(contextToken ? { context_token: String(contextToken) } : {}), base_info: buildBaseInfo() },
          token,
          8000,
          fetchImpl
        )
        if (!cfg?.typing_ticket) return
        await apiPostJson(
          baseUrl,
          'ilink/bot/sendtyping',
          { ilink_user_id: String(toUserId), typing_ticket: cfg.typing_ticket, status, base_info: buildBaseInfo() },
          token,
          8000,
          fetchImpl
        )
      } catch {
        // Typing indicator is best-effort
      }
    },

    async notifyStart() {
      try {
        await apiPostJson(baseUrl, 'ilink/bot/msg/notifystart', { base_info: buildBaseInfo() }, token, 8000, fetchImpl)
      } catch {}
    },

    async notifyStop() {
      try {
        await apiPostJson(baseUrl, 'ilink/bot/msg/notifystop', { base_info: buildBaseInfo() }, token, 6000, fetchImpl)
      } catch {}
    },
  }
}

/**
 * Extracts normalized text + media attachment descriptors from an inbound iLink WeixinMessage.
 */
export function normalizeInboundMessage(raw) {
  const fromUserId = String(raw?.from_user_id || '')
  const msgId = String(raw?.message_id ?? raw?.seq ?? randomUUID())
  const createdAt = Number(raw?.create_time_ms) || Date.now()
  const contextToken = raw?.context_token ? String(raw.context_token) : undefined
  const parts = []
  const attachments = []

  for (const item of Array.isArray(raw?.item_list) ? raw.item_list : []) {
    if (!item || typeof item !== 'object') continue
    if (item.type === MessageItemType.TEXT && item.text_item?.text) {
      parts.push(String(item.text_item.text))
    } else if (item.type === MessageItemType.VOICE) {
      const asr = item.voice_item?.text ? String(item.voice_item.text) : ''
      parts.push(asr ? `[语音] ${asr}` : '[语音消息]')
    } else if (item.type === MessageItemType.IMAGE && item.image_item?.media) {
      const m = item.image_item.media
      const aesHex = item.image_item.aeskey
      const aesKeyBase64 = m.aes_key || (aesHex ? Buffer.from(aesHex, 'hex').toString('base64') : '')
      attachments.push({
        id: `${msgId}-img-${attachments.length}`,
        kind: 'image',
        name: `weixin-image-${msgId}.jpg`,
        encryptQueryParam: m.encrypt_query_param || '',
        aesKeyBase64,
        fullUrl: m.full_url || undefined,
      })
    } else if (item.type === MessageItemType.VIDEO && item.video_item?.media) {
      const m = item.video_item.media
      attachments.push({
        id: `${msgId}-vid-${attachments.length}`,
        kind: 'video',
        name: `weixin-video-${msgId}.mp4`,
        encryptQueryParam: m.encrypt_query_param || '',
        aesKeyBase64: m.aes_key || '',
        fullUrl: m.full_url || undefined,
      })
    } else if (item.type === MessageItemType.FILE && item.file_item?.media) {
      const m = item.file_item.media
      attachments.push({
        id: `${msgId}-file-${attachments.length}`,
        kind: 'file',
        name: String(item.file_item.file_name || `weixin-file-${msgId}`),
        encryptQueryParam: m.encrypt_query_param || '',
        aesKeyBase64: m.aes_key || '',
        fullUrl: m.full_url || undefined,
      })
    }
  }

  return {
    id: msgId,
    direction: 'in',
    fromUserId,
    contextToken,
    text: parts.join('\n').trim(),
    attachments,
    createdAt,
  }
}
