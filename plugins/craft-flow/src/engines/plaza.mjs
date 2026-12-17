// Workflow Plaza catalog combining the 12 Creative Modules and 8 preset Flow Packs
// with live SHA-256 audit status. Adapted from ZSeven-W/craft-flow (MIT License).
import fs from 'node:fs'
import path from 'node:path'
import { CREATIVE_MODULES } from './registry.mjs'
import { discoverFlowPacks, getPluginSrcRoot, inspectFlowPackAudit } from './workflows.mjs'

export function readPlazaRegistry({ srcRoot = getPluginSrcRoot() } = {}) {
  const regPath = path.join(srcRoot, 'plaza', 'registry.json')
  if (!fs.existsSync(regPath)) {
    return {
      schemaVersion: 1,
      registryName: 'Craft Flow 工作流广场',
      updatedAt: '',
      categories: [{ id: 'all', label: '全部精选' }],
      packs: [],
    }
  }
  return JSON.parse(fs.readFileSync(regPath, 'utf8'))
}

export function listPlazaAndWorkflows({ srcRoot = getPluginSrcRoot(), stateDir = '', userWorkflowsDir = '' } = {}) {
  const reg = readPlazaRegistry({ srcRoot })
  const discovered = discoverFlowPacks({ srcRoot, stateDir, userWorkflowsDir })
  const byId = new Map(discovered.map((p) => [p.id, p]))

  const packs = []
  const seen = new Set()

  for (const entry of reg.packs || []) {
    const live = byId.get(entry.id)
    seen.add(entry.id)
    packs.push({
      ...entry,
      ...(live || {}),
      id: entry.id,
      name: live?.name || entry.name,
      zhName: live?.zhName || entry.zhName || entry.name,
      category: entry.category || live?.category || 'effects',
      tags: Array.isArray(entry.tags) ? entry.tags : [],
      useCase: entry.useCase || '',
      featured: Boolean(entry.featured),
      available: Boolean(live),
    })
  }

  for (const extra of discovered) {
    if (seen.has(extra.id)) continue
    packs.push({
      ...extra,
      tags: [],
      useCase: '',
      featured: false,
      available: true,
    })
  }

  return {
    registryName: reg.registryName || 'Craft Flow 首发工作流广场',
    updatedAt: reg.updatedAt || '',
    categories: reg.categories || [{ id: 'all', label: '全部精选' }],
    modules: CREATIVE_MODULES,
    moduleCount: CREATIVE_MODULES.length,
    packs,
    packCount: packs.length,
  }
}

export { inspectFlowPackAudit }
