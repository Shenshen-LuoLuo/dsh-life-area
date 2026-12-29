/**
 * Life-area runtime plugin.
 *
 * This row lives inside the `life` Agent preset. Its registrations are scoped
 * to that preset: prompt changes, skill availability and MCP tools reach all
 * Agents using the preset without touching any ordinary workspace Agent.
 */
import path from 'node:path'
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import {
  FEATURES,
  CORE_TOOL_NAMES,
  HOST_SWITCH_TOOL_NAMES,
  buildMcpClientConfig,
  getBus,
  mcpToolPrefix,
  notifyBus,
  subscribeBus,
  waitForState,
} from './shared.js'

export const name = 'life-area-runtime'
export const inject = ['tools', 'systemPrompt', 'skills']

const moduleCache = new Map()

function locateInstallRoot() {
  const candidates = []
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai'))
  }
  if (process.env.DSH_INSTALL_DIR) {
    candidates.push(path.dirname(process.env.DSH_INSTALL_DIR))
  }
  for (const candidate of candidates) {
    if (existsSync(path.join(candidate, 'dsh-tool-fs', 'lib', 'index.js'))) return candidate
  }
  return candidates[0] || path.dirname(process.env.DSH_INSTALL_DIR || '')
}

const installRoot = locateInstallRoot()

function pluginModulePath(packageName) {
  if (packageName.startsWith('@')) return path.join(installRoot, ...packageName.split('/'), 'lib', 'index.js')
  return path.join(installRoot, packageName, 'lib', 'index.js')
}

async function importPlugin(packageName) {
  if (moduleCache.has(packageName)) return moduleCache.get(packageName)
  const promise = import(pathToFileURL(pluginModulePath(packageName)).href)
  moduleCache.set(packageName, promise)
  try {
    return await promise
  } catch (error) {
    moduleCache.delete(packageName)
    throw error
  }
}

function asPluginModule(module) {
  return module.default ?? module
}

function describeError(error) {
  if (error instanceof Error) return error.message
  return String(error)
}

function computeAllowedToolNames(currentState, catalog) {
  const allowed = new Set(CORE_TOOL_NAMES)
  const disabledFeatures = new Set(currentState?.disabledFeatures ?? [])
  for (const feature of FEATURES) {
    if (disabledFeatures.has(feature.id)) continue
    for (const toolName of feature.fallbackTools ?? []) allowed.add(toolName)
    for (const toolName of catalog?.featureTools?.[feature.id] ?? []) allowed.add(toolName)
  }
  for (const server of currentState?.mcpServers ?? []) {
    if (!server.enabled) continue
    for (const toolName of catalog?.mcpTools?.[server.id] ?? []) allowed.add(toolName)
  }
  for (const toolName of currentState?.extraTools ?? []) allowed.add(toolName)
  const hasPreparedSsh = (currentState?.sshHosts ?? []).some(handle => {
    const directory = currentState?.sshHostDirs?.[handle]
    return typeof directory === 'string' && directory.trim() !== ''
  })
  if (hasPreparedSsh) for (const toolName of HOST_SWITCH_TOOL_NAMES) allowed.add(toolName)
  for (const toolName of currentState?.disabledTools ?? []) allowed.delete(toolName)
  return [...allowed].sort()
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export async function apply(ctx) {
  const bus = getBus()
  await waitForState()
  if (!bus.skillDefinitions) bus.skillDefinitions = new Map()
  const scopeModule = await import(pathToFileURL(path.join(installRoot, 'dsh-scope', 'lib', 'index.js')).href)
  const ownScope = scopeModule.scopeOf(ctx)

  // The preset's own native root is the final visibility gate. Restrictions on
  // an Agent cannot hide tools that the Agent itself registers (for example
  // computer-use's cua_run_code), while a dynamically-filtering root at the
  // preset scope can. It also guarantees that enabling an "extra" global tool
  // is reflected on the next lookup without reinstalling the preset.
  const nativeRootModule = await importPlugin('dsh-tool-registry-native')
  const rawRoot = new nativeRootModule.NativeToolRegistry('life-area')
  const dynamicRoot = {
    register: rawRoot.register.bind(rawRoot),
    include: rawRoot.include.bind(rawRoot),
    get: (toolName, scope) => {
      const allowed = computeAllowedToolNames(bus.state, bus.catalog)
      return allowed.includes(toolName) ? rawRoot.get(toolName, scope) : undefined
    },
    getAll: scope => {
      const allowed = new Set(computeAllowedToolNames(bus.state, bus.catalog))
      return rawRoot.getAll(scope).filter(tool => allowed.has(tool.name))
    },
  }
  const disposeRoot = ctx.tools.setRoot(dynamicRoot)
  ctx.effect(() => disposeRoot, 'life-area: dynamic tool root')

  const stateNow = () => bus.state
  const instructionsSection = ctx.systemPrompt.section({
    name: 'deployment:persona-prefix',
    order: 0,
    interpolate: false,
    replacement: '生活区的角色设定已更新。',
    text: () => {
      const state = stateNow()
      return state?.instructions?.trim() ? state.instructions : '你是用户「生活区」里的个人助手。'
    },
  })
  ctx.effect(() => instructionsSection, 'life-area: instructions section')

  const extraSection = ctx.systemPrompt.section({
    name: 'life-area:instructions',
    order: 8200,
    interpolate: false,
    replacement: '生活区的补充指令已更新。',
    text: () => stateNow()?.extraInstructions || '',
  })
  ctx.effect(() => extraSection, 'life-area: extra instructions section')

  // Presentation waterfall: hide built-in sections disabled in the manager.
  // The preview call sets a private marker so it can list hidden sections too.
  const stripDisabled = async (assembly, context, next) => {
    const result = await next()
    if (context?.__lifeAreaPreviewAll === true) return result
    const disabled = new Set(stateNow()?.disabledPromptSections ?? [])
    if (disabled.size === 0) return result
    return {
      ...result,
      sections: result.sections.filter(section => !disabled.has(section.name)),
    }
  }
  ctx.on('system-prompt/assemble', stripDisabled)

  let invalidateSkills = () => {}
  const unregisterSkills = ctx.skills.registerProvider(control => {
    invalidateSkills = control.invalidate
    return {
      name: 'life-area',
      async list() {
        const state = stateNow()
        const all = [...(bus.skillDefinitions?.values?.() ?? [])]
        const enabled = state?.enabledSkills === null || state?.enabledSkills === undefined
          ? null
          : new Set(state.enabledSkills)
        return all
          .filter(skill => enabled === null || enabled.has(skill.name))
          .map(skill => ({
            name: skill.name,
            description: skill.description,
            ...(skill.whenToUse === undefined ? {} : { whenToUse: skill.whenToUse }),
            ...(skill.path === undefined ? {} : { path: skill.path }),
            ...(skill.resourceBase === undefined ? {} : { resourceBase: skill.resourceBase }),
            invocation: skill.invocation,
            source: skill.source,
            provider: 'life-area',
            rank: 100,
            locator: { name: skill.name },
            metadata: { ...(skill.metadata ?? {}), originalProvider: skill.provider },
          }))
      },
      async get(candidate) {
        const skill = bus.skillDefinitions?.get(candidate.name)
        if (!skill) return undefined
        return { ...skill, provider: 'life-area' }
      },
    }
  })
  ctx.effect(() => unregisterSkills, 'life-area: skill provider')

  const mountedFeatures = new Map()
  const featureTools = new Map()
  const featureErrors = {}
  const mountedServers = new Map()
  const mcpTools = new Map()
  const mcpErrors = {}

  function currentToolNames() {
    try {
      return new Set(rawRoot.getAll(ownScope).map(tool => tool.name))
    } catch (error) {
      ctx.logger?.warn?.(`life-area-runtime: could not list tools: ${describeError(error)}`)
      return new Set()
    }
  }

  function publishCatalog() {
    bus.catalog = {
      featureTools: Object.fromEntries([...featureTools].map(([id, names]) => [id, [...names]])),
      mcpTools: Object.fromEntries([...mcpTools].map(([id, names]) => [id, [...names]])),
    }
    bus.featureErrors = { ...featureErrors }
    bus.mcpErrors = { ...mcpErrors }
    notifyBus('catalog')
  }

  async function unloadFeature(id) {
    const record = mountedFeatures.get(id)
    if (!record) return
    mountedFeatures.delete(id)
    featureTools.delete(id)
    for (const fiber of record.fibers.reverse()) {
      try { await fiber.dispose() } catch (error) {
        ctx.logger?.warn?.(`life-area-runtime: feature ${id} teardown failed: ${describeError(error)}`)
      }
    }
  }

  function excludedSkillsFor(state) {
    if (!Array.isArray(state?.enabledSkills)) return []
    const enabled = new Set(state.enabledSkills)
    return [...(bus.skillDefinitions?.keys?.() ?? [])].filter(name => !enabled.has(name)).sort()
  }

  async function loadFeature(feature, state) {
    if (mountedFeatures.has(feature.id)) return
    const excluded = feature.id === 'skills' ? excludedSkillsFor(state) : null
    const record = { fibers: [], excludedKey: JSON.stringify(excluded) }
    mountedFeatures.set(feature.id, record)
    const names = new Set()
    try {
      for (const entry of feature.modules) {
        const before = currentToolNames()
        const mod = await importPlugin(entry.package)
        const plugin = asPluginModule(mod)
        const config = feature.id === 'skills'
          ? { ...(entry.config ?? {}), excludedSkills: excluded }
          : (entry.config ?? {})
        const fiber = ctx.plugin(plugin, config)
        record.fibers.push(fiber)
        await fiber.await()
        const after = currentToolNames()
        for (const toolName of after) if (!before.has(toolName)) names.add(toolName)
      }
      featureTools.set(feature.id, names)
      delete featureErrors[feature.id]
    } catch (error) {
      featureErrors[feature.id] = describeError(error)
      ctx.logger?.warn?.(`life-area-runtime: feature ${feature.id} failed: ${describeError(error)}`)
      if (names.size > 0) featureTools.set(feature.id, names)
      // Keep a partially successful module only if it registered tools; otherwise
      // remove the entire feature so a failed toggle does not look active.
      if (names.size === 0) await unloadFeature(feature.id)
    }
  }

  async function syncFeatures(state) {
    const disabled = new Set(state.disabledFeatures ?? [])
    for (const id of [...mountedFeatures.keys()]) {
      if (disabled.has(id) || !FEATURES.some(feature => feature.id === id)) await unloadFeature(id)
    }
    for (const feature of FEATURES) {
      if (disabled.has(feature.id)) continue
      const current = mountedFeatures.get(feature.id)
      if (current && feature.id === 'skills' && current.excludedKey !== JSON.stringify(excludedSkillsFor(state))) {
        await unloadFeature(feature.id)
      }
      if (!mountedFeatures.has(feature.id)) await loadFeature(feature, state)
    }
  }

  async function unloadServer(id) {
    const record = mountedServers.get(id)
    if (!record) return
    mountedServers.delete(id)
    mcpTools.delete(id)
    try {
      await record.fiber.dispose()
    } catch (error) {
      ctx.logger?.warn?.(`life-area-runtime: MCP ${id} teardown failed: ${describeError(error)}`)
    }
    delete bus.mcpStatus[id]
    notifyBus('mcpStatus')
  }

  function setMcpStatus(id, status) {
    bus.mcpStatus = { ...(bus.mcpStatus ?? {}), [id]: status }
    notifyBus('mcpStatus')
  }

  async function mountServer(server) {
    const id = server.id
    const key = JSON.stringify({ ...server, updatedAt: 0, createdAt: 0 })
    const existing = mountedServers.get(id)
    if (existing?.key === key) return
    if (existing) await unloadServer(id)
    if (!server.enabled) return

    let config
    try {
      config = buildMcpClientConfig(server)
      const validator = ctx.get('mcpClientHost')
      if (validator && typeof validator.validate === 'function') {
        config = validator.validate(config, ['lifeArea', 'mcp', id])
      }
    } catch (error) {
      mcpErrors[id] = describeError(error)
      setMcpStatus(id, { state: 'failed', message: describeError(error), toolCount: 0 })
      return
    }

    setMcpStatus(id, { state: 'connecting', message: '正在连接…', toolCount: 0 })
    let fiber
    try {
      const mod = await importPlugin('dsh-mcp-client')
      const plugin = asPluginModule(mod)
      fiber = ctx.plugin(plugin, config)
      mountedServers.set(id, { fiber, key, server })
      await fiber.await()
      const names = [...currentToolNames()].filter(toolName => toolName.startsWith(mcpToolPrefix(server)))
      mcpTools.set(id, new Set(names))
      delete mcpErrors[id]
      setMcpStatus(id, { state: 'connected', message: '已连接', toolCount: names.length })
    } catch (error) {
      mcpErrors[id] = describeError(error)
      if (fiber) {
        mountedServers.delete(id)
        try { await fiber.dispose() } catch {}
      }
      mcpTools.delete(id)
      setMcpStatus(id, { state: 'failed', message: describeError(error), toolCount: 0 })
      ctx.logger?.warn?.(`life-area-runtime: MCP ${id} failed: ${describeError(error)}`)
    }
  }

  async function syncMcp(state) {
    const servers = state.mcpServers ?? []
    const ids = new Set(servers.map(server => server.id))
    for (const id of [...mountedServers.keys()]) {
      if (!ids.has(id)) await unloadServer(id)
    }
    const tasks = []
    for (const server of servers) {
      const current = mountedServers.get(server.id)
      const key = JSON.stringify({ ...server, updatedAt: 0, createdAt: 0 })
      if (!server.enabled) {
        if (current) await unloadServer(server.id)
        delete bus.mcpStatus[server.id]
        continue
      }
      if (current && current.key === key) continue
      tasks.push(mountServer(server))
    }
    await Promise.all(tasks)

    // Refresh the names owned by currently mounted servers using their prefix.
    const names = currentToolNames()
    for (const [id, record] of mountedServers) {
      mcpTools.set(id, new Set([...names].filter(toolName => toolName.startsWith(mcpToolPrefix(record.server)))))
    }
    for (const [id, status] of Object.entries(bus.mcpStatus ?? {})) {
      if (status?.state === 'connected') {
        bus.mcpStatus[id] = { ...status, toolCount: mcpTools.get(id)?.size ?? 0 }
      }
    }
  }

  let cancelScheduled = null
  let syncDirty = false
  let syncing = false

  async function syncLoop() {
    if (syncing) return
    syncing = true
    try {
      while (syncDirty) {
        syncDirty = false
        const state = stateNow()
        if (!state) continue
        if (cancelScheduled) { cancelScheduled(); cancelScheduled = null }
        await syncFeatures(state)
        await syncMcp(state)
        invalidateSkills()
        publishCatalog()
      }
    } finally {
      syncing = false
    }
  }

  function scheduleSync(delay = 0) {
    syncDirty = true
    if (syncing) return
    if (cancelScheduled) cancelScheduled()
    const timer = setTimeout(() => { cancelScheduled = null; void syncLoop() }, delay)
    cancelScheduled = () => clearTimeout(timer)
  }

  const previewPrompt = async () => {
    try {
      const assembly = await ctx.systemPrompt.assemble({ scope: ownScope, __lifeAreaPreviewAll: true })
      return {
        available: true,
        sections: assembly.sections.map(section => ({
          name: section.name,
          order: section.order,
          text: section.text,
        })),
      }
    } catch (error) {
      return { available: false, sections: [], error: describeError(error) }
    }
  }

  const runtimeApi = {
    invalidateSkills: () => invalidateSkills(),
    previewPrompt,
    listAllTools: () => rawRoot.getAll(ownScope).map(tool => ({ name: tool.name, description: tool.description ?? '' })),
    resync: () => scheduleSync(0),
  }
  bus.runtime = runtimeApi
  bus.runtimeReady = false

  const unsubscribe = subscribeBus(event => {
    if (event.type === 'state') scheduleSync(0)
  })

  ctx.effect(() => () => {
    unsubscribe()
    if (cancelScheduled) cancelScheduled()
    if (bus.runtime === runtimeApi) {
      bus.runtime = null
      bus.runtimeReady = false
    }
    bus.catalog = { featureTools: {}, mcpTools: {} }
    bus.mcpStatus = {}
    bus.mcpErrors = {}
    notifyBus('catalog')
  }, 'life-area-runtime: lifetime')

  // Perform the first reconciliation before the preset is announced active.
  await syncLoopWithInitialState()
  async function syncLoopWithInitialState() {
    syncDirty = true
    await syncLoop()
    bus.runtimeReady = true
  }
}
