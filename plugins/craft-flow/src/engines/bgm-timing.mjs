// Adapted from ZSeven-W/craft-flow (MIT License).
// BGM cue start offset & fade-in/fade-out filter planning for Scene Builder.

export function resolveBgmTiming(timeline, bgmPath, updates = {}, sourceSec = null) {
  const bgmStartSec =
    updates.bgmStartSec !== undefined
      ? Number(updates.bgmStartSec)
      : bgmPath && bgmPath === timeline?.bgmPath
        ? Number(timeline.bgmStartSec ?? 0)
        : 0
  const bgmFadeSec =
    updates.bgmFadeSec !== undefined
      ? Number(updates.bgmFadeSec)
      : bgmPath
        ? Number(timeline?.bgmFadeSec ?? 0)
        : 0
  if (![bgmStartSec, bgmFadeSec].every((value) => Number.isFinite(value) && value >= 0)) {
    throw new Error('配乐入点和淡入淡出时长必须是大于或等于 0 的秒数。')
  }
  if (!bgmPath && (bgmStartSec || bgmFadeSec)) {
    throw new Error('请先挂入配乐，再设置入点和淡入淡出。')
  }
  if (bgmStartSec && sourceSec > 0 && bgmStartSec >= sourceSec) {
    throw new Error(`配乐入点必须早于音轨结尾（${sourceSec.toFixed(2)} 秒）。请调整入点或设为 0。`)
  }
  return { bgmStartSec, bgmFadeSec }
}

// The input loops. Skip the intro only once, then rebuild timestamps from
// sample counts so the first selected sample lines up with the first frame.
// -shortest in the final mux keeps the picture in charge of the total length.
export function bgmFilters(volume, { bgmStartSec, bgmFadeSec }, sceneSec) {
  const safeVol = Math.max(0, Math.min(2, Number.isFinite(Number(volume)) ? Number(volume) : 0.28))
  const filters = []
  if (bgmStartSec > 0) {
    filters.push(`atrim=start=${Number(bgmStartSec).toFixed(6)}`, 'asetpts=N/SR/TB')
  }
  filters.push(`volume=${safeVol.toFixed(3)}`)
  if (bgmFadeSec > 0) {
    if (!Number.isFinite(sceneSec) || sceneSec <= 0) {
      throw new Error('无法读取成片时长。请检查 ffprobe 或将配乐淡入淡出设为 0。')
    }
    const fade = Math.min(bgmFadeSec, sceneSec / 2)
    filters.push(
      `afade=t=in:st=0:d=${fade.toFixed(6)}`,
      `afade=t=out:st=${Math.max(0, sceneSec - fade).toFixed(6)}:d=${fade.toFixed(6)}`,
    )
  }
  return filters.join(',')
}
