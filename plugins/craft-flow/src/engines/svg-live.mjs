// Pure Node 22 zero-dependency Live-Text SVG Poster Editor & XSS Sanitizer.
// Inspired by ZSeven-W/craft-flow (MIT License), built without @xmldom/xmldom.
import { execFile } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { resolveChromeBinary } from './flow-cdp-browser.mjs'

const execFileAsync = promisify(execFile)

export const SVG_TEMPLATES = Object.freeze([
  {
    id: 'x-cover-5x2',
    name: 'X 长文 5:2 杂志封面',
    aspectRatio: '5:2',
    width: 1200,
    height: 480,
    description: '宽屏杂志排版，适合 X Articles 封面、技术博客头图',
    xml: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1200 480" width="1200" height="480">
  <defs>
    <linearGradient id="bgGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#f7f2e8"/>
      <stop offset="100%" stop-color="#ebe1cf"/>
    </linearGradient>
  </defs>
  <rect width="1200" height="480" fill="url(#bgGrad)"/>
  <circle cx="980" cy="240" r="168" fill="#dc4a35"/>
  <rect x="64" y="54" width="236" height="34" rx="17" fill="#17191f"/>
  <text id="badge" x="182" y="76" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="16" font-weight="700" fill="#f7f2e8">CRAFT FLOW · ISSUE 01</text>
  <text id="headline" x="64" y="218" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="76" font-weight="800" fill="#17191f">AI 创意工坊实测</text>
  <text id="subtitle" x="64" y="286" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="30" font-weight="500" fill="#475569">双击任意文字实时改字号与配色 · 零外部依赖</text>
  <line x1="64" y1="364" x2="740" y2="364" stroke="#17191f" stroke-width="2" opacity="0.22"/>
  <text id="footer" x="64" y="408" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="18" font-weight="600" fill="#dc4a35">ORCA STUDIO · LAYERED SVG POSTER</text>
</svg>`,
  },
  {
    id: 'xhs-poster-3x4',
    name: '小红书 3:4 竖版海报',
    aspectRatio: '3:4',
    width: 900,
    height: 1200,
    description: '高点击竖版教程首图，双行大字标题 + 顶部标签',
    xml: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 900 1200" width="900" height="1200">
  <rect width="900" height="1200" fill="#faf6ee"/>
  <rect x="44" y="44" width="812" height="1112" rx="28" fill="#ffffff" stroke="#1e293b" stroke-width="3"/>
  <rect x="84" y="96" width="290" height="48" rx="24" fill="#ef4444"/>
  <text id="tag" x="229" y="128" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="22" font-weight="700" fill="#ffffff">保姆级实测 · 干货</text>
  <text id="title1" x="84" y="270" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="84" font-weight="800" fill="#0f172a">用一套工作流</text>
  <text id="title2" x="84" y="374" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="84" font-weight="800" fill="#ef4444">搞定海报和短片</text>
  <rect x="84" y="440" width="732" height="480" rx="24" fill="#0f172a"/>
  <circle cx="450" cy="680" r="150" fill="#2563eb" opacity="0.88"/>
  <circle cx="560" cy="620" r="92" fill="#f59e0b" opacity="0.9"/>
  <text id="cardCaption" x="450" y="868" text-anchor="middle" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="28" font-weight="600" fill="#f8fafc">4 层 RGBA 景深 · 活字 SVG · 时间轴合片</text>
  <text id="bottomNote" x="84" y="1030" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="30" font-weight="600" fill="#334155">点击画布文字即可直接修改文案</text>
  <text id="handle" x="84" y="1096" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="22" font-weight="600" fill="#64748b">@CraftFlow · Orca Plugin v0.3</text>
</svg>`,
  },
  {
    id: 'launch-card-16x9',
    name: '产品发布 16:9 主视觉',
    aspectRatio: '16:9',
    width: 1280,
    height: 720,
    description: '深色科技发布会卡片，适合视频封面与新品预告',
    xml: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1280 720" width="1280" height="720">
  <defs>
    <linearGradient id="darkBg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#0b1020"/>
      <stop offset="100%" stop-color="#172038"/>
    </linearGradient>
  </defs>
  <rect width="1280" height="720" fill="url(#darkBg)"/>
  <circle cx="1020" cy="180" r="240" fill="#2563eb" opacity="0.22"/>
  <circle cx="240" cy="600" r="220" fill="#10b981" opacity="0.14"/>
  <rect x="88" y="88" width="190" height="38" rx="19" fill="#2563eb"/>
  <text id="kicker" x="183" y="113" text-anchor="middle" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="16" font-weight="700" fill="#ffffff">RELEASE v0.3</text>
  <text id="heroTitle" x="88" y="290" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="92" font-weight="800" fill="#f8fafc">Craft Flow Studio</text>
  <text id="heroSub" x="88" y="376" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="36" font-weight="500" fill="#94a3b8">Google Flow 生图生视频 · 4 层 3D · 活字海报 · 一键粗剪</text>
  <text id="cta" x="88" y="610" font-family="-apple-system, BlinkMacSystemFont, PingFang SC, sans-serif" font-size="24" font-weight="600" fill="#38bdf8">在 Orca 中本地免费编辑与导出高分 PNG / MP4</text>
</svg>`,
  },
])

export function getSvgTemplate(templateId) {
  return SVG_TEMPLATES.find((t) => t.id === templateId) || SVG_TEMPLATES[0]
}

export function escapeXmlText(text) {
  return String(text ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

export function unescapeXmlText(text) {
  return String(text ?? '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&#(\d+);/g, (_, dec) => {
      const code = Number(dec)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => {
      const code = parseInt(hex, 16)
      return Number.isFinite(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : ''
    })
    .replace(/&amp;/g, '&')
}

function isSafeColor(val) {
  const s = String(val || '').trim()
  if (!s || s.length > 64) return false
  if (/^#[0-9a-f]{3,8}$/i.test(s)) return true
  if (/^(rgb|rgba|hsl|hsla)\(\s*[\d.%\s,/+-]+\)$/i.test(s)) return true
  if (/^(none|transparent|currentColor|[a-z]{3,24})$/i.test(s)) return true
  if (/^url\(#[a-zA-Z0-9_-]+\)$/.test(s)) return true
  return false
}

/**
 * Strictly sanitizes SVG XML against XSS, XXE, script execution, inline event handlers,
 * foreignObject HTML injection, and dangerous URI schemes.
 */
export function sanitizeSvgXml(rawXml) {
  let xml = String(rawXml || '').trim()
  if (!xml) return ''
  // Extract <svg ...>...</svg> if wrapped in markdown fences or extra text
  const svgMatch = xml.match(/<svg\b[\s\S]*?<\/svg>/i)
  if (svgMatch) {
    xml = svgMatch[0]
  }
  if (!/^<svg\b/i.test(xml)) {
    throw new Error('无效的 SVG 内容（未找到 <svg> 根节点）。')
  }
  // Remove XML declarations / DOCTYPE / ENTITY / processing instructions
  xml = xml.replace(/<\?[\s\S]*?\?>/gi, '')
  xml = xml.replace(/<!DOCTYPE[\s\S]*?(?:\[[\s\S]*?\]\s*)?>/gi, '')
  xml = xml.replace(/<!ENTITY[\s\S]*?>/gi, '')
  // Strip dangerous container elements (paired and self-closing)
  const dangerousTags = ['script', 'foreignObject', 'iframe', 'object', 'embed', 'applet', 'audio', 'video', 'meta', 'link', 'base', 'form', 'input', 'button', 'textarea', 'handler', 'set', 'animate', 'animateTransform', 'animateMotion']
  for (const tag of dangerousTags) {
    const pairedRe = new RegExp(`<${tag}\\b[^>]*>[\\s\\S]*?<\\/${tag}\\s*>`, 'gi')
    const selfRe = new RegExp(`<${tag}\\b[^>]*\\/?>`, 'gi')
    xml = xml.replace(pairedRe, '')
    xml = xml.replace(selfRe, '')
  }
  // Strip <style> blocks containing @import, expression(, or javascript:
  xml = xml.replace(/<style\b[^>]*>([\s\S]*?)<\/style>/gi, (full, css) => {
    const cleanCss = String(css || '')
      .replace(/@import[^;]+;?/gi, '')
      .replace(/expression\s*\([^)]*\)/gi, '')
      .replace(/url\s*\(\s*['"]?\s*(?:javascript|vbscript|data\s*:\s*text\/html)[^)]*\)/gi, '')
    return `<style>${cleanCss}</style>`
  })
  // Strip ALL on* event handler attributes (quoted or unquoted)
  xml = xml.replace(/\s+on[a-z0-9_-]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, '')
  // Strip dangerous href / xlink:href / src / action attributes (javascript:, vbscript:, data:text/html, data:image/svg+xml)
  xml = xml.replace(
    /\s+((?:xlink:)?href|src|formaction)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (match, attr, dq, sq, uq) => {
      const val = unescapeXmlText(dq ?? sq ?? uq ?? '').replace(/[\u0000-\u0020]+/g, '')
      if (/^(?:javascript|vbscript|file):/i.test(val)) return ''
      if (/^data:(?!image\/(?:png|jpeg|jpg|webp|gif);base64,)/i.test(val)) return ''
      // Block remote http(s) loads inside local SVG for privacy/CSP safety
      if (/^https?:/i.test(val)) return ''
      return match
    },
  )
  // Ensure xmlns="http://www.w3.org/2000/svg" exists on root <svg>
  if (!/\bxmlns\s*=/i.test(xml.slice(0, xml.indexOf('>') + 1))) {
    xml = xml.replace(/^<svg\b/i, '<svg xmlns="http://www.w3.org/2000/svg"')
  }
  return xml.trim()
}

function parseAttrMap(attrText) {
  const attrs = {}
  const re = /([a-zA-Z_:][a-zA-Z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g
  let m
  while ((m = re.exec(attrText)) !== null) {
    attrs[m[1]] = m[2] ?? m[3] ?? ''
  }
  return attrs
}

function parseStyleMap(styleText) {
  const out = {}
  for (const part of String(styleText || '').split(';')) {
    const idx = part.indexOf(':')
    if (idx <= 0) continue
    const k = part.slice(0, idx).trim().toLowerCase()
    const v = part.slice(idx + 1).trim()
    if (k && v) out[k] = v
  }
  return out
}

function formatStyleMap(styleObj) {
  return Object.entries(styleObj)
    .filter(([, v]) => v !== undefined && v !== null && String(v).trim() !== '')
    .map(([k, v]) => `${k}:${v}`)
    .join(';')
}

function upsertAttribute(openTag, name, value) {
  const safeVal = escapeXmlText(String(value))
  const re = new RegExp(`(\\s${name}\\s*=\\s*)(?:"[^"]*"|'[^']*')`, 'i')
  if (re.test(openTag)) {
    return openTag.replace(re, `$1"${safeVal}"`)
  }
  return openTag.replace(/(\s*\/?)>$/, ` ${name}="${safeVal}"$1>`)
}

export function extractSvgDimensions(xml) {
  const head = String(xml || '').slice(0, 1024)
  const vb = head.match(/viewBox\s*=\s*["']\s*[\d.\-]+\s+[\d.\-]+\s+([\d.]+)\s+([\d.]+)\s*["']/i)
  if (vb) {
    return { width: Math.round(Number(vb[1])) || 1200, height: Math.round(Number(vb[2])) || 720 }
  }
  const w = head.match(/\bwidth\s*=\s*["']\s*([\d.]+)/i)
  const h = head.match(/\bheight\s*=\s*["']\s*([\d.]+)/i)
  return {
    width: w ? Math.round(Number(w[1])) || 1200 : 1200,
    height: h ? Math.round(Number(h[1])) || 720 : 720,
  }
}

/**
 * Parses every <text> and <tspan> leaf node from sanitized SVG XML without any DOM dependency.
 * Also returns normalized XML tagged with `data-cf-node="txt_N"` so the browser canvas can bind click/dblclick!
 */
export function inspectSvgTextNodes(rawXml) {
  const cleanXml = sanitizeSvgXml(rawXml)
  if (!cleanXml) return { xml: '', width: 1200, height: 720, nodes: [] }

  const dims = extractSvgDimensions(cleanXml)
  const nodes = []
  let counter = 0

  // Match leaf <tspan>...</tspan> and <text>...</text> (when <text> has no child <tspan>)
  // Strategy: walk all <text ...>...</text> blocks; if it contains <tspan>, index each <tspan> as editable node
  // inheriting parent <text> defaults; otherwise index the <text> element itself.
  const taggedXml = cleanXml.replace(/<text\b([^>]*)>([\s\S]*?)<\/text>/gi, (fullTextMatch, textAttrsStr, innerXml) => {
    const parentAttrs = parseAttrMap(textAttrsStr)
    const parentStyle = parseStyleMap(parentAttrs.style)
    const hasTspan = /<tspan\b/i.test(innerXml)

    if (!hasTspan) {
      const nodeId = `txt_${counter++}`
      const rawText = unescapeXmlText(innerXml.replace(/<[^>]+>/g, '')).trim()
      const fontSizeRaw = parentAttrs['font-size'] || parentStyle['font-size'] || '24'
      const fontSize = parseFloat(fontSizeRaw) || 24
      const fill = parentAttrs.fill || parentStyle.fill || '#111827'
      const fontWeight = parentAttrs['font-weight'] || parentStyle['font-weight'] || '600'
      const x = parentAttrs.x !== undefined ? parseFloat(parentAttrs.x) : 0
      const y = parentAttrs.y !== undefined ? parseFloat(parentAttrs.y) : 0
      nodes.push({
        nodeId,
        index: nodes.length,
        tag: 'text',
        id: parentAttrs.id || nodeId,
        text: rawText,
        fontSize,
        fill,
        fontWeight: String(fontWeight),
        x: Number.isFinite(x) ? x : 0,
        y: Number.isFinite(y) ? y : 0,
      })
      const openTag = upsertAttribute(`<text${textAttrsStr}>`, 'data-cf-node', nodeId)
      return `${openTag}${innerXml}</text>`
    }

    const updatedInner = innerXml.replace(/<tspan\b([^>]*)>([\s\S]*?)<\/tspan>/gi, (fullTspan, tAttrsStr, tInner) => {
      const nodeId = `txt_${counter++}`
      const attrs = parseAttrMap(tAttrsStr)
      const style = parseStyleMap(attrs.style)
      const rawText = unescapeXmlText(tInner.replace(/<[^>]+>/g, '')).trim()
      const fontSizeRaw = attrs['font-size'] || style['font-size'] || parentAttrs['font-size'] || parentStyle['font-size'] || '24'
      const fontSize = parseFloat(fontSizeRaw) || 24
      const fill = attrs.fill || style.fill || parentAttrs.fill || parentStyle.fill || '#111827'
      const fontWeight = attrs['font-weight'] || style['font-weight'] || parentAttrs['font-weight'] || parentStyle['font-weight'] || '600'
      const x = attrs.x !== undefined ? parseFloat(attrs.x) : parseFloat(parentAttrs.x || '0')
      const y = attrs.y !== undefined ? parseFloat(attrs.y) : parseFloat(parentAttrs.y || '0')
      nodes.push({
        nodeId,
        index: nodes.length,
        tag: 'tspan',
        id: attrs.id || parentAttrs.id || nodeId,
        text: rawText,
        fontSize,
        fill,
        fontWeight: String(fontWeight),
        x: Number.isFinite(x) ? x : 0,
        y: Number.isFinite(y) ? y : 0,
      })
      const openTag = upsertAttribute(`<tspan${tAttrsStr}>`, 'data-cf-node', nodeId)
      return `${openTag}${tInner}</tspan>`
    })
    return `<text${textAttrsStr}>${updatedInner}</text>`
  })

  return {
    xml: taggedXml,
    width: dims.width,
    height: dims.height,
    nodes,
  }
}

/**
 * Updates a targeted <text> or <tspan> node by `nodeId`, `id`, or `index` with safe XML escaping.
 */
export function updateSvgTextNode(rawXml, patch = {}) {
  const inspected = inspectSvgTextNodes(rawXml)
  if (!inspected.nodes.length) {
    throw new Error('当前 SVG 中没有可编辑的 <text> 或 <tspan> 文字节点。')
  }
  const targetNode =
    inspected.nodes.find((n) => patch.nodeId && n.nodeId === patch.nodeId) ||
    inspected.nodes.find((n) => patch.id && n.id === patch.id) ||
    (Number.isInteger(patch.index) && inspected.nodes[patch.index]) ||
    null

  if (!targetNode) {
    throw new Error(`未找到要修改的 SVG 文字节点（nodeId=${patch.nodeId || ''} id=${patch.id || ''}）。`)
  }

  const tag = targetNode.tag
  const nodeRe = new RegExp(
    `(<${tag}\\b[^>]*\\bdata-cf-node=["']${targetNode.nodeId}["'][^>]*>)([\\s\\S]*?)(<\\/${tag}>)`,
    'i',
  )

  let matched = false
  const nextXml = inspected.xml.replace(nodeRe, (_full, openTag, inner, closeTag) => {
    matched = true
    let nextOpen = openTag
    let nextInner = inner

    // Update inline style if font-size/fill/font-weight are present in style="..."
    const attrs = parseAttrMap(openTag.slice(tag.length + 1, -1))
    const styleMap = parseStyleMap(attrs.style)
    let styleTouched = false

    if (patch.fontSize !== undefined && patch.fontSize !== null && patch.fontSize !== '') {
      const fsNum = Number(patch.fontSize)
      if (!Number.isFinite(fsNum) || fsNum < 6 || fsNum > 400) {
        throw new Error('字号需在 6–400 之间。')
      }
      const rounded = Number(fsNum.toFixed(1))
      nextOpen = upsertAttribute(nextOpen, 'font-size', rounded)
      if ('font-size' in styleMap) {
        styleMap['font-size'] = `${rounded}px`
        styleTouched = true
      }
    }
    if (patch.fill !== undefined && patch.fill !== null && patch.fill !== '') {
      const color = String(patch.fill).trim()
      if (!isSafeColor(color)) {
        throw new Error(`无效的颜色值：${color}`)
      }
      nextOpen = upsertAttribute(nextOpen, 'fill', color)
      if ('fill' in styleMap) {
        styleMap.fill = color
        styleTouched = true
      }
    }
    if (patch.fontWeight !== undefined && patch.fontWeight !== null && patch.fontWeight !== '') {
      const fw = String(patch.fontWeight).trim()
      if (!/^(normal|bold|bolder|lighter|[1-9]00)$/i.test(fw)) {
        throw new Error(`无效的字重值：${fw}`)
      }
      nextOpen = upsertAttribute(nextOpen, 'font-weight', fw)
      if ('font-weight' in styleMap) {
        styleMap['font-weight'] = fw
        styleTouched = true
      }
    }
    if (patch.x !== undefined && patch.x !== null && patch.x !== '') {
      const xn = Number(patch.x)
      if (Number.isFinite(xn)) nextOpen = upsertAttribute(nextOpen, 'x', Number(xn.toFixed(1)))
    }
    if (patch.y !== undefined && patch.y !== null && patch.y !== '') {
      const yn = Number(patch.y)
      if (Number.isFinite(yn)) nextOpen = upsertAttribute(nextOpen, 'y', Number(yn.toFixed(1)))
    }
    if (styleTouched) {
      nextOpen = upsertAttribute(nextOpen, 'style', formatStyleMap(styleMap))
    }
    if (typeof patch.text === 'string') {
      nextInner = escapeXmlText(patch.text)
    }
    return `${nextOpen}${nextInner}${closeTag}`
  })

  if (!matched) {
    throw new Error('修改 SVG 文字节点失败，未能定位目标标签。')
  }

  const finalInspect = inspectSvgTextNodes(nextXml)
  const updatedNode = finalInspect.nodes.find((n) => n.nodeId === targetNode.nodeId) || null
  return {
    xml: finalInspect.xml,
    width: finalInspect.width,
    height: finalInspect.height,
    nodes: finalInspect.nodes,
    updatedNode,
  }
}

export function stripInternalSvgAttrs(xml) {
  return String(xml || '').replace(/\s+data-cf-node=(?:"[^"]*"|'[^']*')/gi, '')
}

/**
 * Exports sanitized SVG XML to a high-res PNG using macOS QuickLook (`qlmanage`) + `sips`
 * or Headless Chrome screenshot (zero external npm dependencies).
 */
export async function rasterizeSvgToPng(
  svgXml,
  outPngPath,
  { width, height, execFileFn = execFileAsync, fileExists = fs.existsSync, platform = process.platform } = {},
) {
  const clean = stripInternalSvgAttrs(sanitizeSvgXml(svgXml))
  const dims = extractSvgDimensions(clean)
  const targetW = Math.max(64, Math.min(4096, Math.round(Number(width) || dims.width || 1200)))
  const targetH = Math.max(64, Math.min(4096, Math.round(Number(height) || dims.height || 720)))

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cf-svg-png-'))
  const svgFile = path.join(tmpDir, 'poster.svg')
  fs.writeFileSync(svgFile, clean, 'utf8')
  fs.mkdirSync(path.dirname(outPngPath), { recursive: true })

  try {
    // Strategy 1: Headless Chrome --screenshot (exact SVG & CJK font rendering)
    const chromeBin = resolveChromeBinary(fileExists)
    if (chromeBin) {
      const htmlFile = path.join(tmpDir, 'render.html')
      const html = `<!doctype html><html><head><meta charset="utf-8"><style>*{margin:0;padding:0;box-sizing:border-box}html,body{width:${targetW}px;height:${targetH}px;overflow:hidden;background:transparent}svg{display:block;width:${targetW}px;height:${targetH}px}</style></head><body>${clean}</body></html>`
      fs.writeFileSync(htmlFile, html, 'utf8')
      try {
        await execFileFn(
          chromeBin,
          [
            '--headless=new',
            '--disable-gpu',
            '--hide-scrollbars',
            '--no-first-run',
            '--no-default-browser-check',
            `--window-size=${targetW},${targetH}`,
            `--screenshot=${outPngPath}`,
            `file://${htmlFile}`,
          ],
          { timeout: 25_000 },
        )
        if (fileExists(outPngPath) && fs.statSync(outPngPath).size > 64) {
          return { ok: true, outPath: outPngPath, width: targetW, height: targetH, renderer: 'chrome-headless' }
        }
      } catch {}
    }

    // Strategy 2: macOS built-in qlmanage -> PNG
    if (platform === 'darwin' && fileExists('/usr/bin/qlmanage')) {
      const maxEdge = Math.max(targetW, targetH)
      await execFileFn('/usr/bin/qlmanage', ['-t', '-s', String(maxEdge), '-o', tmpDir, svgFile], { timeout: 20_000 })
      const qlOut = path.join(tmpDir, 'poster.svg.png')
      if (fileExists(qlOut) && fs.statSync(qlOut).size > 64) {
        fs.copyFileSync(qlOut, outPngPath)
        return { ok: true, outPath: outPngPath, width: targetW, height: targetH, renderer: 'qlmanage' }
      }
    }

    throw new Error('当前环境缺少 SVG 转 PNG 渲染器（需要本机 Chrome 或 macOS qlmanage）。可先保存为 .svg 文件。')
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    } catch {}
  }
}
