// Native macOS Apple Vision + CoreImage 4-layer RGBA automatic layer extractor (zero npm deps, zero credits).
// Extracts 4 pixel-aligned, identical-resolution PNG layers from any local image:
//   1. layer_01_background.png           (slot: background, depth: 0) - clean Gaussian-inpainted background
//   2. layer_02_midground_atmosphere.png (slot: midground,  depth: 1) - soft dilated transparent atmospheric aura/shadow (RGBA)
//   3. layer_03_subject_rgba.png         (slot: subject,    depth: 2) - hair-level foreground cutout (true RGBA, Alpha=0 outside subject)
//   4. layer_04_foreground_rim.png       (slot: foreground, depth: 3) - crisp transparent edge rim-light / highlight layer (RGBA)
import { execFile } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import { mkdir, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import { inspectImageFile } from './png-inspect.mjs'
import { sanitizeFileStem } from '../lib/outputs.mjs'

const execFileAsync = promisify(execFile)

export const LAYER_SPECS = Object.freeze([
  {
    index: 0,
    fileName: 'layer_01_background.png',
    slot: 'background',
    name: '背景层 (洁净背景)',
    depth: 0,
  },
  {
    index: 1,
    fileName: 'layer_02_midground_atmosphere.png',
    slot: 'midground',
    name: '中景层 (大气光影)',
    depth: 1,
  },
  {
    index: 2,
    fileName: 'layer_03_subject_rgba.png',
    slot: 'subject',
    name: '主体层 (RGBA 精抠)',
    depth: 2,
  },
  {
    index: 3,
    fileName: 'layer_04_foreground_rim.png',
    slot: 'foreground',
    name: '前景层 (轮廓高光)',
    depth: 3,
  },
])

export const VISION_LAYER_EXTRACT_SWIFT = String.raw`import Foundation
import CoreImage
import CoreGraphics
import Vision
import ImageIO
import UniformTypeIdentifiers

struct LayerOut: Codable {
    let slot: String
    let fileName: String
    let path: String
    let width: Int
    let height: Int
}

struct ExtractReport: Codable {
    let ok: Bool
    let method: String
    let width: Int
    let height: Int
    let layers: [LayerOut]
}

func fail(_ msg: String) -> Never {
    fputs(msg + "\n", stderr)
    exit(1)
}

func writePng(_ ciImage: CIImage, extent: CGRect, context: CIContext, colorSpace: CGColorSpace, to url: URL) {
    let cropped = ciImage.cropped(to: extent)
    guard let cgImage = context.createCGImage(cropped, from: extent, format: .RGBA8, colorSpace: colorSpace) else {
        fail("Failed to render CGImage for \(url.lastPathComponent)")
    }
    guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.png.identifier as CFString, 1, nil) else {
        fail("Failed to create PNG destination for \(url.lastPathComponent)")
    }
    CGImageDestinationAddImage(dest, cgImage, nil)
    if !CGImageDestinationFinalize(dest) {
        fail("Failed to finalize PNG for \(url.lastPathComponent)")
    }
}

func scaleMask(_ mask: CIImage, to extent: CGRect) -> CIImage {
    let mExt = mask.extent
    if mExt.width <= 0 || mExt.height <= 0 {
        return CIImage(color: CIColor(red: 0, green: 0, blue: 0, alpha: 1)).cropped(to: extent)
    }
    let sx = extent.width / mExt.width
    let sy = extent.height / mExt.height
    let tx = extent.origin.x - mExt.origin.x * sx
    let ty = extent.origin.y - mExt.origin.y * sy
    let t = CGAffineTransform(a: sx, b: 0, c: 0, d: sy, tx: tx, ty: ty)
    return mask.transformed(by: t).cropped(to: extent)
}

func makeBorderColorFallbackMask(cgImage: CGImage, width: Int, height: Int) -> CIImage {
    let bytesPerRow = width * 4
    var pixels = [UInt8](repeating: 0, count: height * bytesPerRow)
    let cs = CGColorSpaceCreateDeviceRGB()
    guard let ctx = CGContext(
        data: &pixels,
        width: width,
        height: height,
        bitsPerComponent: 8,
        bytesPerRow: bytesPerRow,
        space: cs,
        bitmapInfo: CGImageAlphaInfo.premultipliedLast.rawValue
    ) else {
        return CIImage(color: CIColor(red: 1, green: 1, blue: 1, alpha: 1)).cropped(to: CGRect(x: 0, y: 0, width: width, height: height))
    }
    ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: width, height: height))

    // Sample corners for background reference color
    let samples: [(Int, Int)] = [
        (0, 0), (width - 1, 0), (0, height - 1), (width - 1, height - 1),
        (width / 2, 0), (width / 2, height - 1), (0, height / 2), (width - 1, height / 2)
    ]
    var bgR = 0.0, bgG = 0.0, bgB = 0.0
    for (sx, sy) in samples {
        let idx = (sy * width + sx) * 4
        bgR += Double(pixels[idx])
        bgG += Double(pixels[idx + 1])
        bgB += Double(pixels[idx + 2])
    }
    bgR /= Double(samples.count)
    bgG /= Double(samples.count)
    bgB /= Double(samples.count)

    var maskBytes = [UInt8](repeating: 0, count: width * height)
    var fgCount = 0
    for y in 0..<height {
        for x in 0..<width {
            let idx = (y * width + x) * 4
            let a = pixels[idx + 3]
            if a < 16 {
                maskBytes[y * width + x] = 0
                continue
            }
            let dr = Double(pixels[idx]) - bgR
            let dg = Double(pixels[idx + 1]) - bgG
            let db = Double(pixels[idx + 2]) - bgB
            let dist = sqrt(dr * dr + dg * dg + db * db)
            let v: UInt8
            if dist > 42.0 {
                v = 255
                fgCount += 1
            } else if dist > 20.0 {
                v = UInt8(min(255.0, max(0.0, (dist - 20.0) / 22.0 * 255.0)))
                if v > 128 { fgCount += 1 }
            } else {
                v = 0
            }
            maskBytes[y * width + x] = v
        }
    }

    let ratio = Double(fgCount) / Double(max(1, width * height))
    if ratio < 0.03 || ratio > 0.94 {
        // Soft centered oval fallback so even flat images still produce valid 4 layers
        let cx = Double(width) * 0.5
        let cy = Double(height) * 0.5
        let rx = Double(width) * 0.34
        let ry = Double(height) * 0.38
        for y in 0..<height {
            for x in 0..<width {
                let nx = (Double(x) - cx) / max(1.0, rx)
                let ny = (Double(y) - cy) / max(1.0, ry)
                let d = sqrt(nx * nx + ny * ny)
                if d <= 0.85 {
                    maskBytes[y * width + x] = 255
                } else if d < 1.15 {
                    maskBytes[y * width + x] = UInt8(max(0.0, min(255.0, (1.15 - d) / 0.30 * 255.0)))
                } else {
                    maskBytes[y * width + x] = 0
                }
            }
        }
    }

    let grayCS = CGColorSpaceCreateDeviceGray()
    let data = Data(maskBytes)
    guard let provider = CGDataProvider(data: data as CFData),
          let maskCG = CGImage(
              width: width,
              height: height,
              bitsPerComponent: 8,
              bitsPerPixel: 8,
              bytesPerRow: width,
              space: grayCS,
              bitmapInfo: CGBitmapInfo(rawValue: CGImageAlphaInfo.none.rawValue),
              provider: provider,
              decode: nil,
              shouldInterpolate: true,
              intent: .defaultIntent
          ) else {
        return CIImage(color: CIColor(red: 1, green: 1, blue: 1, alpha: 1)).cropped(to: CGRect(x: 0, y: 0, width: width, height: height))
    }
    return CIImage(cgImage: maskCG)
}

func makeForegroundMask(srcImage: CIImage, context: CIContext, colorSpace: CGColorSpace, extent: CGRect) -> (CIImage, String) {
    let handler = VNImageRequestHandler(ciImage: srcImage, options: [:])
    if #available(macOS 14.0, *) {
        let req = VNGenerateForegroundInstanceMaskRequest()
        do {
            try handler.perform([req])
            if let obs = req.results?.first, !obs.allInstances.isEmpty {
                let pb = try obs.generateScaledMaskForImage(forInstances: obs.allInstances, from: handler)
                let rawMask = CIImage(cvPixelBuffer: pb)
                let scaled = scaleMask(rawMask, to: extent)
                return (scaled, "apple-vision-foreground-instance")
            }
        } catch {
            // Fall through to saliency / border-color fallback
        }
    }

    let salReq = VNGenerateAttentionBasedSaliencyImageRequest()
    do {
        try handler.perform([salReq])
        if let obs = salReq.results?.first {
            let rawSal = CIImage(cvPixelBuffer: obs.pixelBuffer)
            let scaled = scaleMask(rawSal, to: extent)
            let contrasted = scaled.applyingFilter("CIColorControls", parameters: [
                kCIInputContrastKey: 2.2,
                kCIInputBrightnessKey: -0.15
            ]).cropped(to: extent)
            return (contrasted, "apple-vision-saliency")
        }
    } catch {
        // Fall through to border color fallback
    }

    if let cg = context.createCGImage(srcImage, from: extent, format: .RGBA8, colorSpace: colorSpace) {
        let fb = makeBorderColorFallbackMask(cgImage: cg, width: Int(extent.width), height: Int(extent.height))
        return (scaleMask(fb, to: extent), "coreimage-color-fallback")
    }
    return (CIImage(color: CIColor(red: 1, green: 1, blue: 1, alpha: 1)).cropped(to: extent), "solid-fallback")
}

let args = CommandLine.arguments
if args.count < 3 {
    fail("Usage: cf-layer-extract <inputImagePath> <outputDir>")
}

let inputURL = URL(fileURLWithPath: args[1])
let outputDirURL = URL(fileURLWithPath: args[2], isDirectory: true)

do {
    try FileManager.default.createDirectory(at: outputDirURL, withIntermediateDirectories: true)
} catch {
    fail("Failed to create output directory: \(error)")
}

guard let loaded = CIImage(contentsOf: inputURL, options: [.applyOrientationProperty: true]) else {
    fail("Failed to load input image: \(inputURL.path)")
}

let rawExtent = loaded.extent
let width = max(1, Int(rawExtent.width.rounded()))
let height = max(1, Int(rawExtent.height.rounded()))
let extent = CGRect(x: 0, y: 0, width: width, height: height)
let srcImage = loaded
    .transformed(by: CGAffineTransform(translationX: -rawExtent.origin.x, y: -rawExtent.origin.y))
    .cropped(to: extent)

let colorSpace = CGColorSpace(name: CGColorSpace.sRGB) ?? CGColorSpaceCreateDeviceRGB()
let context = CIContext(options: [
    .workingColorSpace: colorSpace,
    .outputColorSpace: colorSpace,
    .useSoftwareRenderer: false
])

let (maskRaw, method) = makeForegroundMask(srcImage: srcImage, context: context, colorSpace: colorSpace, extent: extent)

// Normalize mask to clean 0..1 grayscale
let fgMask = maskRaw.cropped(to: extent)
let transparentBg = CIImage(color: CIColor(red: 0, green: 0, blue: 0, alpha: 0)).cropped(to: extent)
let minDim = Double(min(width, height))

// 1. Background layer (clean Gaussian-inpainted background with foreground removed)
let bgDilateRadius = max(3.0, min(28.0, minDim * 0.012))
let dilatedFgForBg = fgMask
    .clampedToExtent()
    .applyingFilter("CIMorphologyMaximum", parameters: [kCIInputRadiusKey: bgDilateRadius])
    .applyingGaussianBlur(sigma: max(2.0, bgDilateRadius * 0.5))
    .cropped(to: extent)
let invBgMask = dilatedFgForBg.applyingFilter("CIColorInvert").cropped(to: extent)

let bgFillBlurRadius = max(18.0, min(90.0, minDim * 0.045))
let softFill = srcImage
    .clampedToExtent()
    .applyingGaussianBlur(sigma: bgFillBlurRadius)
    .cropped(to: extent)
let bgOverFill = srcImage.applyingFilter("CIBlendWithMask", parameters: [
    kCIInputBackgroundImageKey: softFill,
    kCIInputMaskImageKey: invBgMask
]).cropped(to: extent)
let bgFillPass2 = bgOverFill
    .clampedToExtent()
    .applyingGaussianBlur(sigma: max(10.0, bgFillBlurRadius * 0.45))
    .cropped(to: extent)
let cleanBg = srcImage.applyingFilter("CIBlendWithMask", parameters: [
    kCIInputBackgroundImageKey: bgFillPass2,
    kCIInputMaskImageKey: invBgMask
]).cropped(to: extent)

// 2. Midground atmosphere layer (soft dilated transparent aura / depth shadow around subject)
let haloDilate = max(8.0, min(42.0, minDim * 0.022))
let haloBlur = max(10.0, min(48.0, minDim * 0.026))
let dilatedHalo = fgMask
    .clampedToExtent()
    .applyingFilter("CIMorphologyMaximum", parameters: [kCIInputRadiusKey: haloDilate])
    .applyingGaussianBlur(sigma: haloBlur)
    .cropped(to: extent)
// Scale alpha to ~0.62 and clamp low tail so outer area stays truly transparent (Alpha = 0)
let haloMask = dilatedHalo.applyingFilter("CIColorMatrix", parameters: [
    "inputRVector": CIVector(x: 0.72, y: 0, z: 0, w: 0),
    "inputGVector": CIVector(x: 0, y: 0.72, z: 0, w: 0),
    "inputBVector": CIVector(x: 0, y: 0, z: 0.72, w: 0),
    "inputAVector": CIVector(x: 0, y: 0, z: 0, w: 1),
    "inputBiasVector": CIVector(x: -0.06, y: -0.06, z: -0.06, w: 0)
]).cropped(to: extent)
let atmosphereColor = srcImage
    .clampedToExtent()
    .applyingGaussianBlur(sigma: max(12.0, minDim * 0.02))
    .applyingFilter("CIColorControls", parameters: [
        kCIInputBrightnessKey: -0.18,
        kCIInputContrastKey: 1.12,
        kCIInputSaturationKey: 1.25
    ])
    .cropped(to: extent)
let midgroundLayer = atmosphereColor.applyingFilter("CIBlendWithMask", parameters: [
    kCIInputBackgroundImageKey: transparentBg,
    kCIInputMaskImageKey: haloMask
]).cropped(to: extent)

// 3. Subject RGBA cutout layer (hair-level true transparent background)
let subjectLayer = srcImage.applyingFilter("CIBlendWithMask", parameters: [
    kCIInputBackgroundImageKey: transparentBg,
    kCIInputMaskImageKey: fgMask
]).cropped(to: extent)

// 4. Foreground rim-light / contour highlight layer (crisp transparent RGBA edge glow)
let rimRadius = max(2.0, min(14.0, minDim * 0.006))
let rimOuter = fgMask
    .clampedToExtent()
    .applyingFilter("CIMorphologyMaximum", parameters: [kCIInputRadiusKey: rimRadius])
    .cropped(to: extent)
let rimInner = fgMask
    .clampedToExtent()
    .applyingFilter("CIMorphologyMinimum", parameters: [kCIInputRadiusKey: rimRadius])
    .cropped(to: extent)
let rimEdge = rimOuter
    .applyingFilter("CIDifferenceBlendMode", parameters: [kCIInputBackgroundImageKey: rimInner])
    .applyingGaussianBlur(sigma: max(1.0, rimRadius * 0.35))
    .applyingFilter("CIColorMatrix", parameters: [
        "inputRVector": CIVector(x: 1.35, y: 0, z: 0, w: 0),
        "inputGVector": CIVector(x: 0, y: 1.35, z: 0, w: 0),
        "inputBVector": CIVector(x: 0, y: 0, z: 1.35, w: 0),
        "inputAVector": CIVector(x: 0, y: 0, z: 0, w: 1),
        "inputBiasVector": CIVector(x: -0.12, y: -0.12, z: -0.12, w: 0)
    ])
    .cropped(to: extent)
let rimColor = srcImage
    .applyingFilter("CIColorControls", parameters: [
        kCIInputBrightnessKey: 0.22,
        kCIInputContrastKey: 1.25,
        kCIInputSaturationKey: 1.15
    ])
    .cropped(to: extent)
let foregroundLayer = rimColor.applyingFilter("CIBlendWithMask", parameters: [
    kCIInputBackgroundImageKey: transparentBg,
    kCIInputMaskImageKey: rimEdge
]).cropped(to: extent)

let specs: [(String, String, CIImage)] = [
    ("background", "layer_01_background.png", cleanBg),
    ("midground", "layer_02_midground_atmosphere.png", midgroundLayer),
    ("subject", "layer_03_subject_rgba.png", subjectLayer),
    ("foreground", "layer_04_foreground_rim.png", foregroundLayer)
]

var outLayers: [LayerOut] = []
for (slot, fileName, img) in specs {
    let outURL = outputDirURL.appendingPathComponent(fileName)
    writePng(img, extent: extent, context: context, colorSpace: colorSpace, to: outURL)
    outLayers.append(LayerOut(slot: slot, fileName: fileName, path: outURL.path, width: width, height: height))
}

let report = ExtractReport(ok: true, method: method, width: width, height: height, layers: outLayers)
let enc = JSONEncoder()
if let data = try? enc.encode(report), let str = String(data: data, encoding: .utf8) {
    print(str)
} else {
    fail("Failed to encode JSON report")
}
`

const SWIFT_SOURCE_HASH = crypto.createHash('sha256').update(VISION_LAYER_EXTRACT_SWIFT).digest('hex').slice(0, 12)
let compileInFlight = null

export function getLocalLayerExtractStatus({ platform = process.platform, fileExists = fs.existsSync } = {}) {
  const isMac = platform === 'darwin'
  const hasSwift = isMac && fileExists('/usr/bin/swift')
  const hasSwiftc = isMac && fileExists('/usr/bin/swiftc')
  return {
    available: hasSwift || hasSwiftc,
    platform,
    swiftPath: hasSwift ? '/usr/bin/swift' : '',
    swiftcPath: hasSwiftc ? '/usr/bin/swiftc' : '',
    engine: 'apple-vision',
  }
}

async function ensureCompiledBinary({
  cacheDir = path.join(os.homedir(), '.config', 'orca-craft-flow', 'bin'),
  swiftcBin = '/usr/bin/swiftc',
  execFileFn = execFileAsync,
} = {}) {
  const binPath = path.join(cacheDir, `cf-layer-extract-${SWIFT_SOURCE_HASH}`)
  const srcPath = path.join(cacheDir, `cf-layer-extract-${SWIFT_SOURCE_HASH}.swift`)
  if (fs.existsSync(binPath)) {
    return { binPath, srcPath, compiled: true }
  }
  await mkdir(cacheDir, { recursive: true, mode: 0o700 })
  await writeFile(srcPath, VISION_LAYER_EXTRACT_SWIFT, 'utf8')

  if (!fs.existsSync(swiftcBin)) {
    return { binPath: '', srcPath, compiled: false }
  }

  if (!compileInFlight) {
    compileInFlight = (async () => {
      const tmpBin = `${binPath}.tmp.${process.pid}`
      try {
        await execFileFn(
          swiftcBin,
          ['-O', srcPath, '-o', tmpBin],
          { timeout: 60_000, maxBuffer: 4 * 1024 * 1024 },
        )
        fs.renameSync(tmpBin, binPath)
        return true
      } catch {
        try {
          fs.rmSync(tmpBin, { force: true })
        } catch {}
        return false
      } finally {
        compileInFlight = null
      }
    })()
  }
  const ok = await compileInFlight
  return { binPath: ok && fs.existsSync(binPath) ? binPath : '', srcPath, compiled: ok }
}

function timestampSlug(nowMs = Date.now()) {
  const d = new Date(nowMs)
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}_${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
}

/**
 * Runs local zero-cost macOS Apple Vision + CoreImage 4-layer RGBA separation on `filePath`.
 * Writes 4 pixel-aligned PNGs under `<outputDir>/layers/<stem>_<timestamp>_<rand>/`
 * and inspects every output with `inspectImageFile()`.
 */
export async function extractLayersLocal({
  filePath,
  outputDir,
  cacheDir = path.join(os.homedir(), '.config', 'orca-craft-flow', 'bin'),
  swiftBin = '/usr/bin/swift',
  swiftcBin = '/usr/bin/swiftc',
  execFileFn = execFileAsync,
  now = Date.now,
} = {}) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error('请先选择一张存在的本地图片进行 4 层 RGBA 自动拆层。')
  }
  if (!outputDir) {
    throw new Error('缺少图层输出目录。')
  }
  if (process.platform !== 'darwin') {
    throw new Error('本机零积分 Apple Vision 拆层仅支持 macOS；其他平台请配置 Gemini/Vertex API 密钥后使用 API 拆层。')
  }

  const startedAt = Date.now()
  const stem = sanitizeFileStem(path.basename(filePath, path.extname(filePath)), 'image')
  const layersDir = path.join(
    outputDir,
    'layers',
    `${stem}_${timestampSlug(now())}_${crypto.randomBytes(2).toString('hex')}`,
  )
  await mkdir(layersDir, { recursive: true })

  const { binPath, srcPath } = await ensureCompiledBinary({ cacheDir, swiftcBin, execFileFn })
  let stdout = ''
  if (binPath) {
    const res = await execFileFn(binPath, [filePath, layersDir], {
      timeout: 60_000,
      maxBuffer: 4 * 1024 * 1024,
    })
    stdout = String(res?.stdout || '').trim()
  } else {
    if (!fs.existsSync(swiftBin)) {
      throw new Error('未找到 /usr/bin/swift，请先安装 Xcode Command Line Tools 或切换为 Gemini API 拆层。')
    }
    const res = await execFileFn(swiftBin, [srcPath, filePath, layersDir], {
      timeout: 90_000,
      maxBuffer: 4 * 1024 * 1024,
    })
    stdout = String(res?.stdout || '').trim()
  }

  let report = null
  try {
    const lines = stdout.split(/\r?\n/).filter(Boolean)
    report = JSON.parse(lines[lines.length - 1] || '{}')
  } catch {
    throw new Error(`Apple Vision 拆层返回格式异常：${stdout.slice(0, 200)}`)
  }
  if (!report?.ok || !Array.isArray(report.layers) || report.layers.length < 4) {
    throw new Error('Apple Vision 未产出完整的 4 张 RGBA 图层，请重试。')
  }

  const realLayersDir = fs.realpathSync(layersDir)
  const layers = LAYER_SPECS.map((spec) => {
    const found = report.layers.find((l) => l.slot === spec.slot) || report.layers[spec.index]
    const candidatePath = path.resolve(found?.path || path.join(layersDir, spec.fileName))
    const fallbackPath = path.join(layersDir, spec.fileName)
    let layerPath = fallbackPath
    if (fs.existsSync(candidatePath)) {
      const realCandidate = fs.realpathSync(candidatePath)
      if (realCandidate.startsWith(realLayersDir + path.sep)) {
        layerPath = realCandidate
      }
    }
    if (!fs.existsSync(layerPath)) {
      throw new Error(`拆层输出文件缺失：${spec.fileName}`)
    }
    const realLayerPath = fs.realpathSync(layerPath)
    if (!realLayerPath.startsWith(realLayersDir + path.sep)) {
      throw new Error(`安全拦截：拆层输出路径越界（${spec.fileName}）。`)
    }
    const st = fs.lstatSync(realLayerPath)
    if (!st.isFile() || st.isSymbolicLink()) {
      throw new Error(`拆层输出文件无效：${spec.fileName}`)
    }
    const pngInfo = inspectImageFile(realLayerPath)
    return {
      slot: spec.slot,
      name: spec.name,
      fileName: spec.fileName,
      path: realLayerPath,
      depth: spec.depth,
      size: st.size,
      width: pngInfo.width || found?.width || report.width,
      height: pngInfo.height || found?.height || report.height,
      hasAlpha: Boolean(pngInfo.hasAlpha),
      transparentRatio: Number(pngInfo.transparentRatio || 0),
      pngInfo,
    }
  })

  return {
    ok: true,
    engine: 'local',
    method: report.method || 'apple-vision-foreground-instance',
    credits: 0,
    elapsedMs: Date.now() - startedAt,
    sourcePath: filePath,
    layersDir,
    width: report.width || layers[0]?.width || null,
    height: report.height || layers[0]?.height || null,
    layers,
  }
}
