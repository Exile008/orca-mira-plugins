# Craft Flow (Google Flow 创作台 · 非官方 Orca 插件)

> **免责声明 / Disclaimer**：本插件为独立维护的**非官方**社区 Orca 插件，与 Google、Google Flow 及上游原作者无隶属或背书关系。
>
> **上游溯源与致谢 / Upstream Attribution (MIT)**：
> 本插件核心理念、交互范式与多模块创意工作台设计完整移植并致敬开源项目 **[ZSeven-W/craft-flow](https://github.com/ZSeven-W/craft-flow)**（`v0.4.1`，MIT 协议），衷心感谢原作者 **Fini Yang（[@FiniYang](https://github.com/ZSeven-W)）** 的卓越开源工作！完整上游版权声明保留于本目录 [LICENSE](./LICENSE)。

---

## 上游原版能力 vs. 本次 Orca 移植版增强

### 来自上游原版 [`ZSeven-W/craft-flow`](https://github.com/ZSeven-W/craft-flow)（MIT）
- **macOS Chrome 零扩展驱动思路**：不装浏览器扩展、不触碰账号密码，直接复用本机登录态与 Google Flow / Flow Music 网页。
- **两步查价确认与 7 天找回机制**：先查价再确认防误扣点、30 分钟排队续查与 7 天只读原项目找回。
- **Obsidian Atelier 视觉体系与 Studio 套件设计**：黑曜石朱红（及暖纸浅色）四区工作台、Scene Builder 时间轴粗剪、4 层 RGBA 3D 爆炸视图、活字 SVG 海报编辑、Workflow Plaza（12 模块 & 8 套预设 Flow Pack）及整目录树 SHA-256 源码审计门。
- **Gemini API / Vertex AI 进阶扩展思路**：`runImageExtract` 多图语义拆层、`runSvgLayering` 分层矢量化、AI 活字海报与 Lyria 付费配乐接口。

### 本次 Orca 移植版原创适配与增强（`v0.3.8`，零外部 npm 依赖）
- **双引擎登录式后台静默 CDP**：独立隔离 Profile 目录 + 登录完成自动切后台静默 + 持久 CDP 长连接 + 10 分钟空闲自动回收内存 + Stale-PID 防误杀护栏，同时保留日常 Chrome 兜底引擎。
- **适配 Google Flow 12-14 新版界面**：支持 `/image` 与 `/video` 斜杠直出命令、真实 CDP 点击输入与防假排队校验、3 轮安全引导/更新日志弹窗清理（严格避开验证码与登录弹窗）、内置悬停直点下载无损原件。
- **本机 macOS Apple Vision 零积分 4 层真 RGBA 自动拆层**：无需配置任何 API Key，原生调用 `VNGenerateForegroundInstanceMaskRequest` + CoreImage 约 1 秒拆出 4 张像素对齐透明通道 PNG，自动写入 Studio 3D 爆炸画布（同时 1:1 保留上游 Gemini/Vertex API 拆层轨道）。
- **小屏侧栏 ↔ `.gflow` 大屏双向实时镜像同步**：通过 `ui-state.json` 与 `craft-flow.stateSync` 实时同步当前标签、选中作品、3D 视角、工程与输出范围。
- **轻量快览防限流代理**：自动为大图/视频生成轻量代理缓存（30 项磁盘 LRU + 12 项内存 Blob URL 缓存 + 限流指数退避），原件保持无损。
- **17 工具双向 HMAC 回环 MCP + 一键派发 Orca Bot**：支持任意 Orca Agent 自动化调用全套生成、拆层、活字 SVG、时间轴导出与广场工作流，并可将成品一键派发给任意 Orca Bot。

---

## 六大分区一览（v0.3.8）

| 分区 | 核心能力 |
| --- | --- |
| **生成** | 双引擎 Google Flow（`自动 / 后台静默 / 日常 Chrome`）、多 Gmail Profile 隔离、`/image` & `/video` 斜杠直出、强制两步查价再确认防误扣点、CDP 精准直下原件、30 分钟续查与 7 天只读找回。 |
| **时间轴** | **Scene Builder 粗剪工坊**：多工程持久化（`~/.config/orca-craft-flow/projects/`）、图片停留秒数与运镜、视频首尾裁剪（Trim In/Out）、片段排序、交叉淡入淡出、原声保留与 BGM 入点/淡出混音、本地 `ffmpeg` 720p/1080p MP4 一键合成落成品库。 |
| **图层 / SVG** | **一键 4 层 RGBA 自动拆层 & 3D 爆炸视图**（macOS 原生 Apple Vision 零积分 + 可选 Gemini API 双轨，纯 Node PNG Alpha 通道检测 + 鼠标拖拽 CSS 3D 景深检视）+ **活字 SVG 海报编辑器**（纯 Node 零依赖解析 `<text>`/`<tspan>`，内置 3 套模板，画布实时改字改色改字号，严格防 SVG XSS，一键导出高分 PNG）。 |
| **广场** | **Workflow Plaza**：12 个创意工坊模块 + 8 套预设 Flow Pack（`naked-eye-3d`、`ecommerce-studio`、`xhs-vertical-cover`、`mini-city-diorama`、`old-photo-revive`、`formfill-title-intro`、`x-article-cover`、`sticker-to-reel`），内置 **SHA-256 源码树校验与篡改检测**，运行脚本包前强制源码审计确认（绝不绕过）。 |
| **配乐** | Flow Music / Lyria 4 预览（免费直连日常 Chrome）+ 可选付费 Gemini Lyria API 配乐（仅在配置密钥后显示）。 |
| **成品 & 设置** | 流畅快览代理缓存、当前项目 / 全部成品范围切换、一键送入时间轴/图层/拆层/BGM 或派发任意 Orca Bot、手动导入兜底，以及完全可选的 **Gemini API Key / Vertex AI Service Account 加密设置**（仅存 Orca `secrets:own` 钥匙串，Node 22 原生 `RSA-SHA256` 签发 JWT，绝不明文落盘）。 |

---

## 17 个内置 MCP 工具（`craft-flow`）

- **Google Flow & Flow Music（8 个）**：`flow_status`、`flow_list_accounts`、`flow_check_quote`、`flow_submit_generation`、`flow_check_recovery`、`flow_collect_item`、`flow_list_outputs`、`flow_music_status`
- **Studio 共剪套件（9 个）**：`studio_get_project`、`studio_manage_layers`、`studio_extract_layers`、`studio_edit_svg_text`、`studio_timeline_edit`、`studio_timeline_export`、`studio_list_workflows`、`studio_run_workflow`、`studio_api_status`

---

## 安装与快捷键

```bash
# 添加合集目录（首次按提示确认 --approve）
orca plugin catalog add WoYun520/orca-mira-plugins

# 安装 Craft Flow (非官方)
orca plugin install woyun520.craft-flow
```

- 默认快捷键：`Cmd+Option+F`（macOS） / `Ctrl+Alt+F`（Windows/Linux）
- 宽屏工作台：新建或打开任意 `.gflow` 文件，或在侧栏右上角一键展开大屏。

---

## 核心安全与合规机制

1. **合规人机校验红线**：遇到 Google CAPTCHA / 两步验证时绝不绕过，返回 `NEED_VERIFICATION` 并提供弹窗亲自验证。
2. **强制两步查价确认**：`flow_submit_generation` 必须同时提供未过期的 2 分钟一次性 `quoteToken` 与 `confirmed: true`。
3. **SHA-256 源码审计门**：任何包含外部脚本（如 `run.py`）的 Flow Pack 必须传入与实时目录树匹配的 `approvedSha256` 才允许执行，否则硬拦截并返回完整源码供审计。
4. **加密密钥隔离（`secrets:own`）**：可选 Gemini API Key 与 Vertex AI Service Account JSON 仅加密保存于 Orca 系统钥匙串，不落盘、不回显明文；未配置时隐藏付费入口，零干扰、零报错。
5. **路径隔离与 Stale-PID 防护**：所有读写、预览与系统打开均严格限制在允许输出目录与媒体后缀白名单内；后台 Chrome 回收前校验实时命令行与 DevTools 实例 ID，绝不误杀复用 PID。

---

## 开发与本地校验

```bash
node --test tests/*.test.mjs
orca plugin validate .
```

## 开源许可

MIT License — 保留原作者 **Fini Yang**（[`ZSeven-W/craft-flow`](https://github.com/ZSeven-W/craft-flow)）MIT 版权声明，详见 [LICENSE](./LICENSE)。
