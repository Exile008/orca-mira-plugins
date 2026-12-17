import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { API_SECRETS_KEY, createGeminiApiService } from '../src/engines/gemini-api.mjs'
import {
  buildVertexModelUrl,
  clearVertexTokenCache,
  exchangeVertexAccessToken,
  maskSecretValue,
  parseServiceAccountJson,
  signVertexServiceAccountJwt,
} from '../src/engines/vertex-auth.mjs'

function createMockSecretOrca() {
  const secrets = new Map()
  return {
    secrets,
    host: {
      async call(method, args = {}) {
        if (method === 'secrets.get') return { value: secrets.has(args.key) ? secrets.get(args.key) : null }
        if (method === 'secrets.set') {
          secrets.set(args.key, String(args.value || ''))
          return { ok: true }
        }
        if (method === 'secrets.delete') {
          secrets.delete(args.key)
          return { ok: true }
        }
        return {}
      },
    },
  }
}

function generateTestServiceAccount() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', {
    modulusLength: 2048,
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  })
  return {
    publicKey,
    serviceAccount: {
      type: 'service_account',
      project_id: 'craft-flow-demo-123',
      private_key_id: 'kid-test-001',
      client_email: 'craft-flow-sa@craft-flow-demo-123.iam.gserviceaccount.com',
      private_key: privateKey,
      token_uri: 'https://oauth2.googleapis.com/token',
    },
  }
}

test('native node:crypto RS256 JWT signing & OAuth token exchange work with zero jose dependency', async () => {
  clearVertexTokenCache()
  const { publicKey, serviceAccount } = generateTestServiceAccount()

  const parsed = parseServiceAccountJson(JSON.stringify(serviceAccount))
  assert.equal(parsed.client_email, serviceAccount.client_email)

  const jwt = signVertexServiceAccountJwt(serviceAccount, { nowSec: 1_700_000_000 })
  const parts = jwt.split('.')
  assert.equal(parts.length, 3)

  const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'))
  const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'))
  assert.equal(header.alg, 'RS256')
  assert.equal(header.typ, 'JWT')
  assert.equal(header.kid, 'kid-test-001')
  assert.equal(payload.iss, serviceAccount.client_email)
  assert.equal(payload.iat, 1_700_000_000)
  assert.equal(payload.exp, 1_700_003_600)

  // Cryptographically verify RS256 signature with the corresponding RSA public key
  const verifier = crypto.createVerify('RSA-SHA256')
  verifier.update(`${parts[0]}.${parts[1]}`)
  verifier.end()
  assert.equal(verifier.verify(publicKey, Buffer.from(parts[2], 'base64url')), true)

  // Exchange JWT via mocked fetch and verify in-memory cache
  let fetchCalls = 0
  const mockFetch = async (url, init) => {
    fetchCalls++
    assert.equal(url, 'https://oauth2.googleapis.com/token')
    assert.match(init.body, /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Ajwt-bearer/)
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({ access_token: 'ya29.mock_vertex_token', expires_in: 3600 })
      },
    }
  }
  const tok1 = await exchangeVertexAccessToken(serviceAccount, { fetchFn: mockFetch, nowMs: () => 1_700_000_000_000 })
  assert.equal(tok1.accessToken, 'ya29.mock_vertex_token')
  assert.equal(tok1.cached, false)
  assert.equal(fetchCalls, 1)

  const tok2 = await exchangeVertexAccessToken(serviceAccount, { fetchFn: mockFetch, nowMs: () => 1_700_000_100_000 })
  assert.equal(tok2.accessToken, 'ya29.mock_vertex_token')
  assert.equal(tok2.cached, true)
  assert.equal(fetchCalls, 1)

  const vUrl = buildVertexModelUrl({ projectId: 'craft-flow-demo-123', location: 'global', model: 'gemini-2.5-flash' })
  assert.equal(
    vUrl,
    'https://aiplatform.googleapis.com/v1/projects/craft-flow-demo-123/locations/global/publishers/google/models/gemini-2.5-flash:generateContent',
  )
})

test('createGeminiApiService stores credentials ONLY in Orca secrets:own and never leaks plaintext', async () => {
  clearVertexTokenCache()
  const orca = createMockSecretOrca()
  const { serviceAccount } = generateTestServiceAccount()
  const secretKeyPlain = 'AIzaSyTestSecretKey_1234567890XYZ'

  let lastRequest = null
  const mockFetch = async (url, init) => {
    lastRequest = { url, init }
    if (url.includes('oauth2.googleapis.com/token')) {
      return {
        ok: true,
        status: 200,
        async text() {
          return JSON.stringify({ access_token: 'ya29.vertex_test', expires_in: 3600 })
        },
      }
    }
    return {
      ok: true,
      status: 200,
      async text() {
        return JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 800 400"><script>evil()</script><text id="h1" x="40" y="120" onclick="bad()" font-size="64" fill="#ffffff">AI 海报</text></svg>',
                  },
                ],
              },
            },
          ],
        })
      },
    }
  }

  const svc = createGeminiApiService({ orca, fetchFn: mockFetch })

  // 1. Unconfigured -> clean false status, blocks paid call cleanly
  const emptyStatus = await svc.getStatus()
  assert.equal(emptyStatus.configured, false)
  assert.equal(emptyStatus.activeProvider, 'none')
  await assert.rejects(() => svc.generateOrRewriteSvg({ prompt: 'test' }), (err) => err?.code === 'API_NOT_CONFIGURED')

  // 2. Save Gemini API Key + Vertex SA into secrets:own
  const savedStatus = await svc.saveCredentials({
    geminiApiKey: secretKeyPlain,
    vertexServiceAccountJson: JSON.stringify(serviceAccount),
    vertexLocation: 'us-central1',
  })
  assert.equal(savedStatus.configured, true)
  assert.equal(savedStatus.hasGeminiKey, true)
  assert.equal(savedStatus.hasVertexSa, true)
  assert.equal(savedStatus.geminiKeyMasked, maskSecretValue(secretKeyPlain))
  assert.equal(savedStatus.storage, 'orca.secrets:own')

  // Verify NO plaintext secret appears anywhere in getStatus() serialized output!
  const statusJson = JSON.stringify(savedStatus)
  assert.equal(statusJson.includes(secretKeyPlain), false)
  assert.equal(statusJson.includes('BEGIN PRIVATE KEY'), false)
  assert.ok(orca.secrets.has(API_SECRETS_KEY))

  // 3. Call AI SVG generator -> sanitizes returned SVG against XSS
  const svgRes = await svc.generateOrRewriteSvg({ prompt: '做一张深色封面' })
  assert.equal(svgRes.ok, true)
  assert.equal(svgRes.provider, 'gemini')
  assert.equal(/<script|onclick=/i.test(svgRes.xml), false)
  assert.equal(svgRes.nodes[0].text, 'AI 海报')
  assert.equal(lastRequest.init.headers['x-goog-api-key'], secretKeyPlain)

  // 4. Switch to Vertex provider -> uses RS256 OAuth Bearer token
  await svc.saveCredentials({ preferredProvider: 'vertex' })
  const svgVertex = await svc.generateOrRewriteSvg({ prompt: 'Vertex 封面' })
  assert.equal(svgVertex.provider, 'vertex')
  assert.equal(lastRequest.init.headers.authorization, 'Bearer ya29.vertex_test')

  // 5. Clear secrets -> removes from secrets:own
  const cleared = await svc.clearCredentials()
  assert.equal(cleared.configured, false)
  assert.equal(orca.secrets.has(API_SECRETS_KEY), false)
})

test('createGeminiApiService rejects non-HTTPS remote base URLs', async () => {
  const orca = createMockSecretOrca()
  const svc = createGeminiApiService({ orca })
  await assert.rejects(
    () => svc.saveCredentials({ geminiBaseUrl: 'http://evil.example.com' }),
    /仅支持 HTTPS/,
  )
})
