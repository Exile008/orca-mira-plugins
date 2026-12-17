import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

export async function openBrowser(url, { macChrome = false } = {}) {
  let parsed
  try {
    parsed = new URL(String(url || '').trim())
  } catch {
    throw new Error('无效的浏览器打开地址。')
  }
  if (parsed.protocol !== 'https:') {
    throw new Error(`安全拦截：仅允许通过浏览器打开 HTTPS 地址（已拒绝 ${parsed.protocol}）。`)
  }
  const safeUrl = parsed.toString()
  const [cmd, args] =
    process.platform === 'darwin'
      ? ['/usr/bin/open', macChrome ? ['-b', 'com.google.Chrome', safeUrl] : [safeUrl]]
      : process.platform === 'win32'
        ? ['rundll32.exe', ['url.dll,FileProtocolHandler', safeUrl]]
        : ['xdg-open', [safeUrl]]
  await promisify(execFile)(cmd, args, { timeout: 15_000, windowsHide: true })
}
