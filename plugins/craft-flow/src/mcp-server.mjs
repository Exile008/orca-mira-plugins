#!/usr/bin/env node
// Zero-dependency stdio JSON-RPC 2.0 MCP server for Craft Flow v0.3.8
// (Google Flow + Flow Music + Studio Scene Builder + 4-Layer RGBA Auto-Extract & 3D/Live SVG + Workflow Plaza + Optional Gemini/Vertex API).
import { createInterface } from 'node:readline'
import {
  createCraftFlowBridgeClient,
  DEFAULT_BRIDGE_HANDLE_DIR,
  readBridgeHandle,
} from './bridge.mjs'

export const SERVER_INFO = {
  name: 'craft-flow',
  version: '0.3.8',
}

export const TOOLS = [
  // --- 8 Google Flow & Flow Music Tools (v0.1–v0.2 preserved) ---
  {
    name: 'flow_status',
    description: '获取 Google Flow 当前双引擎状态（engine: { mode, activeEngine, headlessRunning, activeProfileId, profiles }）、连接状态、已核实 Gmail 账号、积分余额、活跃排队/待找回任务以及当前本地输出目录。',
    inputSchema: {
      type: 'object',
      properties: {
        refresh: { type: 'boolean', description: '是否主动刷新当前生效引擎（后台静默或日常 Chrome）状态（默认 false）。' },
      },
    },
  },
  {
    name: 'flow_list_accounts',
    description: '同时汇总后台静默登录式 Profiles（隔离资料目录、打码邮箱与最近项目）与日常 Chrome 记住的 Google Flow Gmail 账号（最多 10 个），以及每个账号独立保存的生图/生视频草稿概况。',
    inputSchema: {
      type: 'object',
      properties: {
        live: { type: 'boolean', description: '日常 Chrome 模式下是否同时扫描已打开的 Flow 窗口（默认 false，只读本地记录与 Profiles）。' },
      },
    },
  },
  {
    name: 'flow_check_quote',
    description: '在当前已连接的 Google Flow 项目上核对模型、画幅、提示词与精确积分报价，并返回 2 分钟有效的 quoteToken。只查价，绝不提交生成、绝不扣点。',
    inputSchema: {
      type: 'object',
      required: ['mode', 'prompt'],
      properties: {
        mode: { type: 'string', enum: ['image', 'video'], description: '生成类型：image（生图）或 video（生视频）。' },
        prompt: { type: 'string', description: '生成提示词（1-5000 字符）。' },
      },
    },
  },
  {
    name: 'flow_submit_generation',
    description: '提交一次 Google Flow 生成任务（会消耗积分）。硬安全门：必须同时提供刚通过 flow_check_quote 获取且未过期的 quoteToken，以及明确的用户确认 confirmed=true，否则立即拒绝且绝不自动重试。',
    inputSchema: {
      type: 'object',
      required: ['quoteToken', 'confirmed'],
      properties: {
        quoteToken: { type: 'string', description: '由 flow_check_quote 下发的 2 分钟一次性报价令牌。' },
        confirmed: { type: 'boolean', description: '必须明确为 true，代表用户已经核对账号、模型与积分报价并授权提交一次。' },
        trackInPanel: { type: 'boolean', description: '是否提交后转入 30 分钟后台续查模式（默认 true，避免长时间阻塞）。' },
      },
    },
  },
  {
    name: 'flow_check_recovery',
    description: '只读检查当前 30 分钟排队进度或 7 天内可找回的原项目已完成作品列表（不重新提交、不重复扣点）。',
    inputSchema: {
      type: 'object',
      properties: {
        mode: { type: 'string', enum: ['track', 'review', 'auto'], description: '检查模式：track（续查排队）、review（列出 7 天可找回作品）或 auto（自动判断）。' },
      },
    },
  },
  {
    name: 'flow_collect_item',
    description: '按选中的作品标题/序号或已就绪的排队任务，从原 Google Flow 项目取回原图/原片并保存到本地输出目录（不会重新生成）。',
    inputSchema: {
      type: 'object',
      properties: {
        taskId: { type: 'string', description: '由 flow_check_recovery (review) 返回的本次列表 taskId。' },
        mediaTitle: { type: 'string', description: '要取回的作品标题。' },
        mediaIndex: { type: 'number', description: '要取回的作品序号（从 0 开始）。' },
        source: { type: 'string', enum: ['recovery', 'tracking', 'latest'], description: '取回来源：recovery（7 天找回）、tracking（30 分钟已就绪任务）或 latest（当前已连接项目最新项）。' },
        mode: { type: 'string', enum: ['image', 'video'], description: '作品类型（当 source=latest 时必填）。' },
      },
    },
  },
  {
    name: 'flow_list_outputs',
    description: '列出本地输出目录（默认 ~/Downloads/CraftFlow/<项目名>/）中已保存的图片、MP4 视频与 MP3/WAV 配乐成品。',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', enum: ['all', 'image', 'video', 'audio'], description: '按媒体类型筛选（默认 all）。' },
        limit: { type: 'number', description: '最多返回条数（默认 50，最大 200）。' },
      },
    },
  },
  {
    name: 'flow_music_status',
    description: '查询 Flow Music (Lyria 4 / 3.5) 预览连接状态、余额/套餐及待取回的本地配乐任务。',
    inputSchema: {
      type: 'object',
      properties: {
        inspect: { type: 'boolean', description: '是否主动读取 Chrome 当前打开的 flowmusic.app 对话页状态（默认 false，先看缓存与待取回任务）。' },
      },
    },
  },

  // --- 8 Studio Co-Editing Tools (v0.3.0) ---
  {
    name: 'studio_get_project',
    description: '读取当前 Studio 创作工程完整状态：4 层 RGBA 图层与 3D 爆炸视图参数、活字 SVG 文字节点列表、Scene Builder 时间轴片段与 BGM 设置、历史导出记录以及工程列表。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '可选指定工程 ID，默认返回当前活跃工程。' },
      },
    },
  },
  {
    name: 'studio_manage_layers',
    description: '管理 4 层 RGBA 图层（背景/中景/主体/前景）与 3D 爆炸视图参数：支持 add（加入成品或本地图片并检测 PNG Alpha）、update（调整可见性/透明度/缩放/位移/景深）、reorder（调层序）、remove（移除图层）、view3d（切换平面/3D 爆炸视角及旋转角/层间距）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        projectId: { type: 'string', description: '可选工程 ID。' },
        action: { type: 'string', enum: ['add', 'update', 'reorder', 'remove', 'view3d', 'clear'], description: '操作类型。' },
        layerId: { type: 'string', description: '目标图层 ID（update/remove/reorder 时使用）。' },
        slot: { type: 'string', enum: ['background', 'midground', 'subject', 'foreground'], description: '图层槽位。' },
        path: { type: 'string', description: '图片文件路径（add 时必填，须位于允许的输出目录内）。' },
        name: { type: 'string', description: '图层显示名称。' },
        visible: { type: 'boolean', description: '是否可见。' },
        opacity: { type: 'number', description: '不透明度 0–1。' },
        scale: { type: 'number', description: '缩放倍率 0.1–4。' },
        x: { type: 'number', description: 'X 偏移像素。' },
        y: { type: 'number', description: 'Y 偏移像素。' },
        depth: { type: 'number', description: '3D 景深层级 0–4。' },
        toIndex: { type: 'number', description: '重排目标索引（reorder 时使用）。' },
        view3d: {
          type: 'object',
          description: '3D 爆炸视图参数（view3d 时使用）。',
          properties: {
            enabled: { type: 'boolean' },
            rotateX: { type: 'number' },
            rotateY: { type: 'number' },
            layerSpacing: { type: 'number' },
          },
        },
      },
    },
  },
  {
    name: 'studio_extract_layers',
    description: '一键将任意成品或本地图片自动分离为 4 张像素对齐、同分辨率的真实 RGBA PNG 图层（layer_01_background / layer_02_midground_atmosphere / layer_03_subject_rgba / layer_04_foreground_rim），并自动写入 Studio 4 层画布、开启 3D 爆炸视角且同步小屏与 .gflow 大屏。支持本机 macOS Apple Vision 零积分极速拆层（auto/local）及可选 Gemini API 多图语义拆层（api）。',
    inputSchema: {
      type: 'object',
      required: ['filePath'],
      properties: {
        filePath: { type: 'string', description: '待拆层的本地图片绝对路径（须位于允许的输出目录内）。' },
        engine: { type: 'string', enum: ['auto', 'local', 'api'], description: '拆层引擎：auto（默认，macOS 优先本机零积分 Apple Vision）、local（强制本机 Apple Vision）或 api（强制 Gemini API 语义拆层）。' },
        layerCount: { type: 'number', description: '目标图层数（默认 4，API 模式支持 2–6）。' },
        prompt: { type: 'string', description: '可选拆层补充提示词（API 模式生效）。' },
        projectId: { type: 'string', description: '可选 Studio 工程 ID。' },
        applyToStudio: { type: 'boolean', description: '是否自动写入 Studio 4 层画布并开启 3D 爆炸视图（默认 true）。' },
      },
    },
  },
  {
    name: 'studio_edit_svg_text',
    description: '操作活字 SVG 海报编辑器（纯 Node 零依赖，严格防 XSS）：支持 load_template（加载内置海报模板）、load_xml（载入自定义 SVG）、edit_node（按 nodeId/id/index 修改文字、字号、颜色、字重或坐标）、export_png（渲染导出高分 PNG 到成品库）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        projectId: { type: 'string', description: '可选工程 ID。' },
        action: { type: 'string', enum: ['load_template', 'load_xml', 'edit_node', 'export_png'], description: '操作类型。' },
        templateId: { type: 'string', description: '内置模板 ID（x-cover-5x2 / xhs-poster-3x4 / launch-card-16x9）。' },
        name: { type: 'string', description: 'SVG 海报名称。' },
        xml: { type: 'string', description: '自定义 SVG XML 源码（load_xml 时使用，自动严格清理脚本与事件属性）。' },
        nodeId: { type: 'string', description: '文字节点 nodeId（如 txt_0）。' },
        id: { type: 'string', description: '文字节点 id（如 headline）。' },
        index: { type: 'number', description: '文字节点序号（从 0 开始）。' },
        text: { type: 'string', description: '新的文字内容。' },
        fontSize: { type: 'number', description: '字号（6–400）。' },
        fill: { type: 'string', description: '文字颜色（如 #ef4444 或 rgb(...)）。' },
        fontWeight: { type: 'string', description: '字重（如 400/600/800/bold）。' },
        x: { type: 'number', description: 'X 坐标。' },
        y: { type: 'number', description: 'Y 坐标。' },
      },
    },
  },
  {
    name: 'studio_timeline_edit',
    description: '编辑 Scene Builder 时间轴：支持 add_clip（加入图片/视频片段）、update_clip（改图片停留秒数、裁剪视频 trimStart/trimEnd、调音量/静音/运镜）、reorder_clip（调整顺序）、remove_clip（移除片段）、set_bgm（设置 BGM 路径/音量/入点/淡入淡出）、set_settings（设置分辨率 720p/1080p、crossfadeSec、是否保留原声）。',
    inputSchema: {
      type: 'object',
      required: ['action'],
      properties: {
        projectId: { type: 'string', description: '可选工程 ID。' },
        action: {
          type: 'string',
          enum: ['add_clip', 'update_clip', 'reorder_clip', 'remove_clip', 'set_bgm', 'set_settings', 'clear_clips'],
          description: '操作类型。',
        },
        clipId: { type: 'string', description: '片段 ID。' },
        path: { type: 'string', description: '图片/视频文件路径（add_clip 时必填）。' },
        label: { type: 'string', description: '片段显示标签。' },
        durationSec: { type: 'number', description: '图片停留秒数或默认时长（0.5–120）。' },
        trimStart: { type: 'number', description: '视频裁剪入点（秒）。' },
        trimEnd: { type: 'number', description: '视频裁剪出点（秒，留空不截断）。' },
        volume: { type: 'number', description: '片段音量（0–2）。' },
        muteAudio: { type: 'boolean', description: '是否静音此片段原声。' },
        motion: { type: 'string', enum: ['none', 'zoom-in', 'zoom-out', 'pan-horizontal'], description: '图片动态运镜。' },
        toIndex: { type: 'number', description: '重排目标索引（reorder_clip 时使用）。' },
        bgmPath: { type: 'string', description: 'BGM 音频文件路径（传空字符串可清除 BGM）。' },
        bgmVolume: { type: 'number', description: 'BGM 音量（0–2）。' },
        bgmStartSec: { type: 'number', description: 'BGM 入点秒数（>=0）。' },
        bgmFadeSec: { type: 'number', description: 'BGM 淡入淡出秒数（>=0）。' },
        resolution: { type: 'string', enum: ['720p', '1080p'], description: '导出分辨率。' },
        crossfadeSec: { type: 'number', description: '片段间交叉淡入淡出时长（0–2 秒）。' },
        preserveClipAudio: { type: 'boolean', description: '是否保留视频原声。' },
      },
    },
  },
  {
    name: 'studio_timeline_export',
    description: '调用本机 ffmpeg 将当前 Scene Builder 时间轴（所有图片/视频片段、裁剪、转场与 BGM）合成导出为 H.264 MP4，自动落入本地成品库并刷新面板。',
    inputSchema: {
      type: 'object',
      properties: {
        projectId: { type: 'string', description: '可选工程 ID。' },
        resolution: { type: 'string', enum: ['720p', '1080p'], description: '可选覆盖导出分辨率（默认按工程设置）。' },
        title: { type: 'string', description: '可选输出文件名前缀。' },
      },
    },
  },
  {
    name: 'studio_list_workflows',
    description: '列出 Workflow Plaza 工作流广场全部 12 个创意模块与 8 套预设 Flow Pack，含每个 Pack 的实时 SHA-256 树摘要、是否包含外部脚本、篡改检测与审计状态。',
    inputSchema: {
      type: 'object',
      properties: {
        category: { type: 'string', description: '可选分类筛选（all/effects/publishing/ecommerce/social/film）。' },
        inspectPackId: { type: 'string', description: '可选指定 packId 以同时返回完整源码清单与逐文件 SHA-256 供审计。' },
      },
    },
  },
  {
    name: 'studio_run_workflow',
    description: '运行指定 Flow Pack 工作流。硬安全门：若工作流包含外部脚本（如 naked-eye-3d/run.py），必须传入与实时源码树匹配的 approvedSha256，否则立即拒绝并返回完整源码与 SHA-256 供审计确认；纯参数型工作流直接编译结构化提示词/活字 SVG 草案。',
    inputSchema: {
      type: 'object',
      required: ['packId'],
      properties: {
        packId: { type: 'string', description: '工作流包 ID（如 naked-eye-3d、ecommerce-studio、xhs-vertical-cover 等）。' },
        projectId: { type: 'string', description: '可选 Studio 工程 ID。' },
        inputs: { type: 'object', description: '工作流表单参数键值对。' },
        approvedSha256: { type: 'string', description: '运行含脚本工作流时必填：用户审计完整源码后确认的 64 位 SHA-256 哈希。' },
      },
    },
  },
  {
    name: 'studio_api_status',
    description: '查看可选 Gemini API Key 与 Vertex AI Service Account 加密配置状态（存储于 Orca secrets:own，绝不返回任何密钥明文）及可用付费进阶能力。',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
]

let bridgeState = null

function dropBridge() {
  if (bridgeState?.client) bridgeState.client.close()
  bridgeState = null
}

export async function defaultBridgeLoader({ handleDir = DEFAULT_BRIDGE_HANDLE_DIR } = {}) {
  const handle = await readBridgeHandle(handleDir)
  if (!handle) {
    dropBridge()
    throw new Error('Craft Flow 插件未运行。请先在 Orca 中启用「Craft Flow (Google Flow 创作台 · 非官方)」插件。')
  }
  if (!bridgeState || bridgeState.handle.port !== handle.port || bridgeState.handle.token !== handle.token) {
    dropBridge()
    bridgeState = { handle, client: createCraftFlowBridgeClient(handle) }
  }
  return bridgeState.client
}

function textResult(obj) {
  return { content: [{ type: 'text', text: JSON.stringify(obj) }] }
}

/**
 * Hard safety gate enforced at the MCP boundary before any network call:
 * `flow_submit_generation` MUST have both `confirmed === true` and a non-empty `quoteToken`.
 */
export function validateSubmitSafetyGate(args = {}) {
  const token = typeof args.quoteToken === 'string' ? args.quoteToken.trim() : ''
  if (args.confirmed !== true) {
    throw Object.assign(
      new Error('安全拦截：提交生成会消耗 Google Flow 积分。请先调用 flow_check_quote 向用户展示账号、模型与精确积分报价，获得用户明确确认后再以 confirmed=true 和有效 quoteToken 调用 flow_submit_generation。'),
      { code: 'CONFIRMATION_REQUIRED' },
    )
  }
  if (!token || token.length < 12) {
    throw Object.assign(
      new Error('安全拦截：缺少有效的 2 分钟 quoteToken。请先调用 flow_check_quote 查价并请用户确认后再提交。'),
      { code: 'QUOTE_TOKEN_REQUIRED' },
    )
  }
  return { quoteToken: token, confirmed: true, trackInPanel: args.trackInPanel !== false }
}

export function createMcpHandler({ bridgeLoader = defaultBridgeLoader } = {}) {
  async function invokeBridge(method, args = {}) {
    const client = await bridgeLoader()
    try {
      return await client.call(method, args)
    } catch (err) {
      if (err?.code === 'BRIDGE_UNAUTHORIZED' || err?.code === 'BRIDGE_UNAVAILABLE') {
        dropBridge()
      }
      throw err
    }
  }

  async function callTool(name, args = {}) {
    if (name === 'flow_status') {
      return textResult(await invokeBridge('flow_status', { refresh: args.refresh === true }))
    }
    if (name === 'flow_list_accounts') {
      return textResult(await invokeBridge('flow_list_accounts', { live: args.live === true }))
    }
    if (name === 'flow_check_quote') {
      const mode = args.mode === 'video' ? 'video' : args.mode === 'image' ? 'image' : ''
      const prompt = typeof args.prompt === 'string' ? args.prompt.trim() : ''
      if (!mode) throw new Error('mode 必须为 image 或 video')
      if (!prompt || prompt.length > 5000) throw new Error('prompt 长度需为 1–5000 字符')
      return textResult(await invokeBridge('flow_check_quote', { mode, prompt }))
    }
    if (name === 'flow_submit_generation') {
      const safe = validateSubmitSafetyGate(args)
      return textResult(await invokeBridge('flow_submit_generation', safe))
    }
    if (name === 'flow_check_recovery') {
      const mode = ['track', 'review', 'auto'].includes(args.mode) ? args.mode : 'auto'
      return textResult(await invokeBridge('flow_check_recovery', { mode }))
    }
    if (name === 'flow_collect_item') {
      return textResult(
        await invokeBridge('flow_collect_item', {
          source: ['recovery', 'tracking', 'latest'].includes(args.source) ? args.source : 'recovery',
          taskId: typeof args.taskId === 'string' ? args.taskId : '',
          mediaTitle: typeof args.mediaTitle === 'string' ? args.mediaTitle : '',
          mediaIndex: Number.isInteger(args.mediaIndex) ? args.mediaIndex : 0,
          mode: args.mode === 'video' ? 'video' : args.mode === 'image' ? 'image' : undefined,
        }),
      )
    }
    if (name === 'flow_list_outputs') {
      const kind = ['all', 'image', 'video', 'audio'].includes(args.kind) ? args.kind : 'all'
      const limit = Math.min(Math.max(Number(args.limit) || 50, 1), 200)
      return textResult(await invokeBridge('flow_list_outputs', { kind, limit }))
    }
    if (name === 'flow_music_status') {
      return textResult(await invokeBridge('flow_music_status', { inspect: args.inspect === true }))
    }
    if (name === 'studio_get_project') {
      return textResult(await invokeBridge('studio_get_project', { projectId: typeof args.projectId === 'string' ? args.projectId : '' }))
    }
    if (name === 'studio_manage_layers') {
      if (!args.action) throw new Error('缺少 action 参数')
      return textResult(await invokeBridge('studio_manage_layers', args))
    }
    if (name === 'studio_extract_layers') {
      const filePath = typeof args.filePath === 'string' ? args.filePath.trim() : typeof args.path === 'string' ? args.path.trim() : ''
      if (!filePath) throw new Error('缺少 filePath 参数')
      return textResult(
        await invokeBridge('studio_extract_layers', {
          filePath,
          engine: ['auto', 'local', 'api'].includes(args.engine) ? args.engine : 'auto',
          layerCount: Number.isFinite(Number(args.layerCount)) ? Number(args.layerCount) : 4,
          prompt: typeof args.prompt === 'string' ? args.prompt : '',
          projectId: typeof args.projectId === 'string' ? args.projectId : '',
          applyToStudio: args.applyToStudio !== false,
        }),
      )
    }
    if (name === 'studio_edit_svg_text') {
      if (!args.action) throw new Error('缺少 action 参数')
      return textResult(await invokeBridge('studio_edit_svg_text', args))
    }
    if (name === 'studio_timeline_edit') {
      if (!args.action) throw new Error('缺少 action 参数')
      return textResult(await invokeBridge('studio_timeline_edit', args))
    }
    if (name === 'studio_timeline_export') {
      return textResult(await invokeBridge('studio_timeline_export', args))
    }
    if (name === 'studio_list_workflows') {
      return textResult(
        await invokeBridge('studio_list_workflows', {
          category: typeof args.category === 'string' ? args.category : 'all',
          inspectPackId: typeof args.inspectPackId === 'string' ? args.inspectPackId : '',
        }),
      )
    }
    if (name === 'studio_run_workflow') {
      const packId = typeof args.packId === 'string' ? args.packId.trim() : ''
      if (!packId) throw new Error('缺少 packId 参数')
      return textResult(
        await invokeBridge('studio_run_workflow', {
          packId,
          projectId: typeof args.projectId === 'string' ? args.projectId : '',
          inputs: args.inputs && typeof args.inputs === 'object' ? args.inputs : {},
          approvedSha256: typeof args.approvedSha256 === 'string' ? args.approvedSha256.trim() : '',
        }),
      )
    }
    if (name === 'studio_api_status') {
      return textResult(await invokeBridge('studio_api_status', {}))
    }
    throw new Error(`Unknown tool: ${name}`)
  }

  return async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return null
    const { id, method, params } = msg
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') return null
    try {
      if (method === 'initialize') {
        return {
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || '2024-11-05',
            capabilities: { tools: {} },
            serverInfo: SERVER_INFO,
          },
        }
      }
      if (method === 'ping') return { jsonrpc: '2.0', id, result: {} }
      if (method === 'tools/list') return { jsonrpc: '2.0', id, result: { tools: TOOLS } }
      if (method === 'tools/call') {
        const result = await callTool(params?.name, params?.arguments || {})
        return { jsonrpc: '2.0', id, result }
      }
      if (id === undefined) return null
      return { jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } }
    } catch (err) {
      if (id === undefined) return null
      if (method === 'tools/call') {
        return {
          jsonrpc: '2.0',
          id,
          result: { isError: true, content: [{ type: 'text', text: String(err?.message || err) }] },
        }
      }
      return { jsonrpc: '2.0', id, error: { code: -32000, message: String(err?.message || err) } }
    }
  }
}

export function startStdioServer() {
  process.stdout.on('error', () => process.exit(0))
  const handle = createMcpHandler()
  const rl = createInterface({ input: process.stdin, crlfDelay: Infinity })
  rl.on('line', async (line) => {
    const trimmed = line.trim()
    if (!trimmed) return
    try {
      const msg = JSON.parse(trimmed)
      const reply = await handle(msg)
      if (reply) process.stdout.write(JSON.stringify(reply) + '\n')
    } catch (err) {
      process.stdout.write(
        JSON.stringify({
          jsonrpc: '2.0',
          id: null,
          error: { code: -32700, message: `Parse error: ${err?.message || err}` },
        }) + '\n',
      )
    }
  })
  rl.on('close', () => {
    dropBridge()
    process.exit(0)
  })
  process.on('SIGTERM', () => {
    dropBridge()
    process.exit(0)
  })
  process.on('SIGHUP', () => {
    dropBridge()
    process.exit(0)
  })
}

const isMain = process.argv[1] && process.argv[1].endsWith('mcp-server.mjs')
if (isMain) {
  startStdioServer()
}
