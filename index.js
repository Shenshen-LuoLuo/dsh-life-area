/**
 * Life area Host plugin.
 *
 * Owns durable area configuration, the dedicated life workspace, session
 * creation, tool restrictions, SSH allowed-host records, and the owner-only
 * HTTP surface used by the life area panel.
 */
import { promises as fsp } from 'node:fs'
import { existsSync } from 'node:fs'
import path from 'node:path'
import os from 'node:os'
import { createHash, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import {
  CHAT_KEY_REF,
  CHAT_ROUTE,
  COMPACT_KEY_REF,
  COMPACT_MODEL,
  COMPACT_ROUTE,
  CORE_TOOL_NAMES,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_INSTRUCTIONS,
  DEFAULT_MAX_TOKENS,
  DEFAULT_WORKSPACE_PATH,
  FEATURES,
  HOST_SWITCH_TOOL_NAMES,
  PRESET_ID,
  ROUTE,
  buildMcpClientConfig,
  defaultState,
  featureById,
  getBus,
  normalizeServerRecord,
  normalizeState,
  notifyBus,
  publishState,
  subscribeBus,
  uniqueStrings,
} from './shared.js'
import { REASONING_MODES } from './reasoning.js'
import { registerLifeModelProviders } from './models.js'

export const name = 'life-area'
export const inject = [
  'webServer',
  'agents',
  'agentPresets',
  'tools',
  'skills',
  'workspaceRegistry',
  'sessionPersistence',
  'sessionController',
  'llm',
  'deepseekAuth',
  'workingDirectory',
]

const LOCKED_PROMPT_SECTIONS = new Set([
  'harness:identity',
  'deployment:persona-prefix',
  'life-area:instructions',
])
const MAX_BODY_BYTES = 256 * 1024
const SECRET_HEADER = /(authorization|token|secret|api[-_]?key|cookie|password)/i

class LifeAreaError extends Error {
  constructor(code, message, details = {}) {
    super(message)
    this.name = 'LifeAreaError'
    this.code = code
    this.details = details
  }
}

function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}

function errorStatus(error) {
  if (!(error instanceof LifeAreaError)) return 500
  if (error.code === 'owner-required') return 403
  if (error.code === 'not-found') return 404
  if (error.code === 'conflict') return 409
  return 400
}

function safeEqual(a, b) {
  return a.length === b.length && a.every((value, index) => value === b[index])
}

function headerLooksSecret(name) {
  return SECRET_HEADER.test(String(name))
}

function isCredentialTemplate(value) {
  return typeof value === 'string' && value.includes('${credential:')
}

function refForCredential(id, field, key, nonce = '') {
  const digest = createHash('sha1').update(`${id}\0${field}\0${key}\0${nonce}`).digest('hex').slice(0, 12).toUpperCase()
  return `LIFE_AREA_${digest}`
}

function slugForServer(serverName) {
  const base = String(serverName).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '') || 'mcp'
  return `mcp-${base}`.slice(0, 40)
}

function locateDshPackages() {
  const candidates = []
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai'))
  if (process.env.DSH_INSTALL_DIR) candidates.push(path.dirname(process.env.DSH_INSTALL_DIR))
  return candidates.find(candidate => existsSync(path.join(candidate, 'dsh-tool-registry-native', 'lib', 'index.js'))) ?? null
}

function autoHiddenPrompt(name, currentState, allowedSet) {
  if (name === 'mcp-resource-servers') return true
  if (name.startsWith('mcp:')) {
    const serverName = name.split(':')[1] ?? ''
    return !(currentState.mcpServers ?? []).some(server => server.enabled && server.serverName === serverName)
  }
  if (name.startsWith('computer-use:')) {
    return !allowedSet.has('cua_run_code') && !allowedSet.has('cua')
  }
  if (name.startsWith('timeline:')) {
    return ![...allowedSet].some(toolName => toolName.startsWith('timeline_'))
  }
  if (name === 'ui:deliverable-file-references') return !allowedSet.has('present')
  if (name.startsWith('tool:')) {
    const sectionName = name.slice(5)
    return !allowedSet.has(sectionName) && ![...allowedSet].some(toolName => toolName.startsWith(`${sectionName}_`))
  }
  return false
}

function computeLifeAllowedToolNames(currentState, catalog) {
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

function asMcpInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new LifeAreaError('invalid-body', 'MCP 配置无效。')
  }
  const serverName = typeof body.serverName === 'string' ? body.serverName.trim() : ''
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(serverName)) {
    throw new LifeAreaError('invalid-mcp', 'MCP 名称需为 1–32 位字母、数字、下划线或连字符。', { field: 'serverName' })
  }
  const transport = body.transport === 'stdio' ? 'stdio' : body.transport === 'streamable-http' ? 'streamable-http' : ''
  if (!transport) throw new LifeAreaError('invalid-mcp', '请选择 HTTP 或 stdio 传输方式。', { field: 'transport' })
  const input = {
    id: typeof body.id === 'string' ? body.id.trim() : '',
    serverName,
    label: typeof body.label === 'string' ? body.label.trim().slice(0, 100) : '',
    transport,
    enabled: body.enabled !== false,
    toolLoading: body.toolLoading === 'on-demand' ? 'on-demand' : 'eager',
  }
  if (transport === 'streamable-http') {
    input.url = typeof body.url === 'string' ? body.url.trim() : ''
    if (input.url === '') throw new LifeAreaError('invalid-mcp', '请填写 Streamable HTTP 地址。', { field: 'url' })
    try {
      const url = new URL(input.url)
      if (!['http:', 'https:'].includes(url.protocol)) throw new Error('protocol')
    } catch {
      throw new LifeAreaError('invalid-mcp', 'MCP 地址需是有效的 http(s) URL。', { field: 'url' })
    }
    input.headers = normalizeHeaderInput(body.headers)
  } else {
    input.command = typeof body.command === 'string' ? body.command.trim() : ''
    if (input.command === '') throw new LifeAreaError('invalid-mcp', '请填写 stdio 启动命令。', { field: 'command' })
    input.args = Array.isArray(body.args)
      ? body.args.filter(item => typeof item === 'string').map(item => item.slice(0, 4000)).slice(0, 128)
      : []
    input.cwd = typeof body.cwd === 'string' ? body.cwd.trim() : ''
    input.env = normalizeEnvInput(body.env)
  }
  return input
}

function normalizeHeaderInput(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).filter(([key, entry]) => key.trim() !== '' && typeof entry === 'string').map(([key, entry]) => [key.trim(), entry]))
  }
  throw new LifeAreaError('invalid-mcp', 'HTTP 请求头格式无效。', { field: 'headers' })
}

function normalizeEnvInput(value) {
  if (value && typeof value === 'object' && !Array.isArray(value)) {
    return Object.fromEntries(Object.entries(value).filter(([key, entry]) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key) && typeof entry === 'string'))
  }
  throw new LifeAreaError('invalid-mcp', '环境变量格式无效。', { field: 'env' })
}

/**
 * @param {import('@deepseek-ai/cordis').Context} ctx
 */
export async function apply(ctx) {
  const bus = getBus()
  if (!bus.skillDefinitions) bus.skillDefinitions = new Map()

  const dshHome = path.resolve(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'))
  const dataDir = path.join(dshHome, 'life-area')
  const stateFile = path.join(dataDir, 'state.json')
  const managedWorkspaceDir = path.join(dataDir, 'workspace')
  let workspaceDir = managedWorkspaceDir
  const warn = message => {
    try { ctx.logger?.warn?.(`life-area: ${message}`) } catch {}
  }

  let disposed = false
  let state = defaultState()
  let workspaceId = null
  let operationTail = Promise.resolve()
  let skillDefinitions = new Map()
  let skillCatalogError = null
  let skillCatalogUpdatedAt = 0
  let restrictionTimer = null
  let sshRetryTimer = null
  let lastScopeTools = []
  let lastScopeError = null
  const agentRoots = new Map()
  let NativeToolRegistryClass = null
  let modelProviderSetup = null
  let secretStatus = { chat: false, compact: false, chatWritable: false, compactWritable: false }
  const sshDiagnostics = {}
  const sshPreparing = new Set()
  const agentRequestHooks = new Map()

  function enqueue(task) {
    const next = operationTail.then(task)
    operationTail = next.catch(() => undefined)
    return next
  }

  function now() {
    return Date.now()
  }

  async function persist(next) {
    await fsp.mkdir(dataDir, { recursive: true })
    const temp = `${stateFile}.tmp-${process.pid}-${randomUUID()}`
    await fsp.writeFile(temp, `${JSON.stringify(next, null, 2)}\n`, 'utf8')
    await fsp.rename(temp, stateFile)
  }

  async function loadState() {
    try {
      const raw = await fsp.readFile(stateFile, 'utf8')
      return normalizeState(JSON.parse(raw))
    } catch (error) {
      if (error?.code === 'ENOENT') {
        const initial = defaultState()
        await persist(initial)
        return initial
      }
      warn(`state file could not be loaded, starting from defaults: ${describeError(error)}`)
      try { await fsp.copyFile(stateFile, `${stateFile}.broken-${Date.now()}`) } catch {}
      return defaultState()
    }
  }

  function publishCurrent() {
    publishState(state)
  }

  async function commit(mutator) {
    const next = structuredClone(state)
    const result = await mutator(next)
    next.version = state.version
    next.revision = state.revision + 1
    next.updatedAt = now()
    await persist(next)
    state = next
    publishCurrent()
    return result
  }

  async function releaseLease(lease) {
    if (!lease) return
    try {
      if (typeof lease[Symbol.asyncDispose] === 'function') await lease[Symbol.asyncDispose]()
      else if (typeof lease.dispose === 'function') await lease.dispose()
    } catch (error) {
      warn(`scope lease release failed: ${describeError(error)}`)
    }
  }

  function pathKey(value) {
    const resolved = path.resolve(String(value))
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved
  }

  function currentDefaultSelection() {
    try {
      const selection = ctx.get('agentDefaultModel')?.currentSelection?.()
      return selection && typeof selection.provider === 'string' && typeof selection.model === 'string'
        ? { provider: selection.provider, model: selection.model, ...(selection.reasoningEffort === undefined ? {} : { reasoningEffort: selection.reasoningEffort }) }
        : null
    } catch {
      return null
    }
  }

  async function credentialInfo(reference) {
    const credentials = ctx.get('credentials')
    if (!credentials || typeof credentials.describe !== 'function') {
      return { configured: false, writable: false }
    }
    try {
      const info = await credentials.describe(reference)
      return { configured: info?.configured === true, writable: info?.writable === true }
    } catch (error) {
      warn(`could not inspect credential ${reference}: ${describeError(error)}`)
      return { configured: false, writable: false }
    }
  }

  async function refreshSecretStatus() {
    const [chat, compact] = await Promise.all([
      credentialInfo(CHAT_KEY_REF),
      credentialInfo(COMPACT_KEY_REF),
    ])
    secretStatus = {
      chat: chat.configured,
      chatWritable: chat.writable,
      compact: compact.configured,
      compactWritable: compact.writable,
    }
    return secretStatus
  }

  async function ensureWorkspace() {
    const target = state.workspacePath || DEFAULT_WORKSPACE_PATH
    await fsp.mkdir(target, { recursive: true })
    const canonical = await fsp.realpath(target)

    let workspace = null
    if (workspaceId) {
      try { workspace = ctx.workspaceRegistry.get(workspaceId) } catch {}
    }
    if (workspace) {
      const environment = ctx.workspaceRegistry.environments.require(workspace.defaultEnvironmentId)
      const current = ctx.workspaceRegistry.environments.mainDirectory(environment.id)
      if (pathKey(current) !== pathKey(canonical)) {
        await ctx.workspaceRegistry.environments.setResources(environment.id, [{ kind: 'dir', path: canonical }])
      }
      workspaceId = String(workspace.id)
      workspaceDir = canonical
      return ctx.workspaceRegistry.get(workspaceId) ?? workspace
    }

    let found = []
    try { found = await ctx.workspaceRegistry.findByMainDirectory(canonical) } catch (error) {
      warn(`workspace lookup failed: ${describeError(error)}`)
    }
    workspace = found.find(item => item.title === '生活区') ?? found[0] ?? null

    if (!workspace) {
      try {
        workspace = await ctx.workspaceRegistry.create(canonical, '生活区')
      } catch (error) {
        // Another caller may have created the same directory concurrently.
        try { found = await ctx.workspaceRegistry.findByMainDirectory(canonical) } catch {}
        workspace = found.find(item => item.title === '生活区') ?? found[0] ?? null
        if (!workspace) throw error
      }
    }
    workspaceId = String(workspace.id)
    workspaceDir = canonical
    return workspace
  }

  function normalizeSkillDefinition(definition) {
    if (!definition || typeof definition.name !== 'string') return null
    return {
      name: definition.name,
      description: typeof definition.description === 'string' ? definition.description : '',
      ...(typeof definition.whenToUse === 'string' ? { whenToUse: definition.whenToUse } : {}),
      content: typeof definition.content === 'string' ? definition.content : '',
      invocation: definition.invocation && typeof definition.invocation === 'object'
        ? { modelInvocable: definition.invocation.modelInvocable !== false, userInvocable: definition.invocation.userInvocable !== false }
        : { modelInvocable: true, userInvocable: true },
      source: typeof definition.source === 'string' ? definition.source : 'custom',
      provider: typeof definition.provider === 'string' ? definition.provider : 'unknown',
      ...(typeof definition.path === 'string' ? { path: definition.path } : {}),
      ...(definition.resourceBase && typeof definition.resourceBase === 'object' ? { resourceBase: definition.resourceBase } : {}),
      ...(definition.metadata && typeof definition.metadata === 'object' ? { metadata: definition.metadata } : {}),
    }
  }

  async function refreshSkillCatalog() {
    let lease
    try {
      // Standard mode's filesystem provider is the installed catalog that DSH
      // already uses. Read through a short revision lease; the life preset
      // never falls back to an unrestricted filesystem provider.
      lease = await ctx.agentPresets.acquireScope('standard')
      const options = {
        scope: lease.key,
        cwd: workspaceDir,
        signal: AbortSignal.timeout(15000),
      }
      const list = await ctx.skills.list(options)
      const defs = []
      for (const summary of list.slice(0, 500)) {
        try {
          const definition = await ctx.skills.get(summary.name, {
            scope: lease.key,
            cwd: workspaceDir,
            signal: AbortSignal.timeout(5000),
          })
          const normalized = normalizeSkillDefinition(definition)
          if (normalized) defs.push(normalized)
        } catch (error) {
          warn(`skill "${summary.name}" could not be loaded: ${describeError(error)}`)
        }
      }
      defs.sort((a, b) => a.name.localeCompare(b.name))
      skillDefinitions = new Map(defs.map(definition => [definition.name, definition]))
      bus.skillDefinitions = skillDefinitions
      skillCatalogError = null
      skillCatalogUpdatedAt = now()
      bus.runtime?.invalidateSkills?.()
      return true
    } catch (error) {
      skillCatalogError = describeError(error)
      warn(`skill catalog refresh failed: ${skillCatalogError}`)
      return false
    } finally {
      await releaseLease(lease)
    }
  }

  function isLifeAgent(agent) {
    try {
      if (ctx.agentPresets.composedPreset(agent.ctx) === PRESET_ID) return true
      return ctx.agentPresets.presetForSession(agent.session) === PRESET_ID
    } catch {
      return false
    }
  }

  function sshPoliciesForState() {
    if (!ctx.get('execHosts') || !ctx.get('execHostPolicy')) return []
    const result = []
    for (const handle of state.sshHosts ?? []) {
      const directory = state.sshHostDirs?.[handle]
      if (typeof directory === 'string' && directory.trim() !== '') result.push({ handle, directory })
    }
    return result
  }

  function allowedToolNames() {
    return computeLifeAllowedToolNames(state, bus.catalog)
  }

  function allowedHostsForState() {
    const allowed = [{ kind: 'local' }]
    for (const policy of sshPoliciesForState()) {
      allowed.push({ kind: 'exec-host', id: policy.handle, cwd: policy.directory })
    }
    return allowed
  }

  function disposeAgentRoot(agentId) {
    const record = agentRoots.get(agentId)
    if (!record) return
    agentRoots.delete(agentId)
    try { record.dispose() } catch {}
  }

  function hasChatGenerationOverrides() {
    return state.chatTemperature !== null
      || state.chatTopP !== null
      || state.chatContextWindow !== null
      || state.chatMaxTokens !== null
      || state.chatReasoningMode !== 'inherit'
  }

  function shouldUseLifeChatRoute() {
    return secretStatus.chat || hasChatGenerationOverrides()
  }

  function lifeChatModelId(modelId) {
    return modelId === 'deepseek-v4-pro' ? 'deepseek-v4-pro' : 'deepseek-flash'
  }

  /**
   * Keep DeepSeek-backed life-area conversations on the life route while a
   * life key or generation override is configured. Other providers selected
   * explicitly by the user are left alone.
   */
  function syncLifeAgentModel(agent) {
    try {
      if (!isLifeAgent(agent) || !agent.model || typeof agent.model.select !== 'function') return
      const current = agent.model.current?.()
      if (!current) return
      if (shouldUseLifeChatRoute()) {
        if (!['deepseek-account', 'deepseek-official', CHAT_ROUTE].includes(current.provider)) return
        const effort = state.chatReasoningMode === 'inherit' ? current.reasoningEffort : state.chatReasoningMode
        const model = lifeChatModelId(current.model)
        if (
          current.provider === CHAT_ROUTE
          && current.model === model
          && current.reasoningEffort === effort
        ) return
        const selection = {
          provider: CHAT_ROUTE,
          model,
          ...(effort === undefined ? {} : { reasoningEffort: effort }),
        }
        agent.model.select(selection)
        return
      }
      if (current.provider !== CHAT_ROUTE) return
      const fallback = currentDefaultSelection()
      if (fallback) agent.model.select(fallback)
    } catch (error) {
      warn(`could not route the life-area model for ${agent.id}: ${describeError(error)}`)
    }
  }

  function disposeAgentRequestHook(agentId) {
    const record = agentRequestHooks.get(agentId)
    if (!record) return
    agentRequestHooks.delete(agentId)
    try { record.dispose() } catch {}
  }

  function ensureAgentRequestHook(agent) {
    const id = String(agent.id)
    if (!isLifeAgent(agent)) {
      disposeAgentRequestHook(id)
      return
    }
    if (agentRequestHooks.has(id) || !agent.ctx || typeof agent.ctx.on !== 'function') return
    try {
      const dispose = agent.ctx.on('agent/request', async (_payload, next) => {
        const current = await next()
        const nextConfig = { ...current }
        if (state.chatTemperature === null) delete nextConfig.temperature
        else nextConfig.temperature = state.chatTemperature
        if (state.chatMaxTokens === null) delete nextConfig.maxTokens
        else nextConfig.maxTokens = state.chatMaxTokens
        return nextConfig
      })
      agentRequestHooks.set(id, { dispose, agent })
    } catch (error) {
      warn(`could not install life-area request controls on ${id}: ${describeError(error)}`)
    }
  }

  function isPrimaryLifeAgent(agent) {
    if (!isLifeAgent(agent)) return false
    const origin = agent.session?.header?.origin
    return origin !== 'subagent' && origin !== 'side'
  }

  async function ensureLifeAgentWorkspace(agent) {
    if (!isPrimaryLifeAgent(agent)) return
    const directory = ctx.get('workingDirectory')
    if (!directory || typeof directory.set !== 'function') return
    try {
      if (directory.host?.(agent.session)) return
      const current = directory.get(agent.session)
      if (pathKey(current) === pathKey(workspaceDir)) return
      await directory.set(agent, workspaceDir, undefined, null)
    } catch (error) {
      warn(`could not move life-area session ${agent.id} to ${workspaceDir}: ${describeError(error)}`)
    }
  }

  function ensureAgentToolRoot(agent) {
    const id = String(agent.id)
    if (!isLifeAgent(agent)) {
      disposeAgentRoot(id)
      return
    }
    if (agentRoots.has(id) || !NativeToolRegistryClass) return
    const raw = new NativeToolRegistryClass(`life-area:${id}`)
    const allowedNow = () => new Set(computeLifeAllowedToolNames(state, bus.catalog))
    const root = {
      register: raw.register.bind(raw),
      include: raw.include.bind(raw),
      get: (toolName, scope) => allowedNow().has(toolName) ? raw.get(toolName, scope) : undefined,
      getAll: scope => {
        const allowed = allowedNow()
        return raw.getAll(scope).filter(tool => allowed.has(tool.name))
      },
    }
    try {
      const dispose = agent.ctx.tools.setRoot(root)
      agentRoots.set(id, { raw, dispose, agent })
    } catch (error) {
      warn(`could not install the life-area tool root on ${agent.id}: ${describeError(error)}`)
    }
  }

  async function applySshToAgent(agent) {
    if (!isLifeAgent(agent)) return
    const policy = ctx.get('execHostPolicy')
    if (!policy || typeof policy.setAllowedHosts !== 'function') return
    try {
      const allowed = allowedHostsForState()
      policy.setAllowedHosts(agent.session, allowed)
      const current = typeof policy.currentHost === 'function' ? policy.currentHost(agent.session) : null
      const currentId = current?.kind === 'exec-host' ? String(current.id) : null
      if (currentId && !allowed.some(entry => entry.kind === 'exec-host' && entry.id === currentId)) {
        await policy.setCurrentHost(agent, { kind: 'local' })
      }
    } catch (error) {
      warn(`could not apply SSH hosts to ${agent.id}: ${describeError(error)}`)
    }
  }

  function scheduleAgentSync(delay = 40) {
    if (disposed) return
    if (restrictionTimer) return
    restrictionTimer = setTimeout(() => {
      restrictionTimer = null
      void syncAllLiveAgents()
    }, delay)
    try { restrictionTimer.unref?.() } catch {}
  }

  async function syncAllLiveAgents() {
    for (const agent of ctx.agents.list()) {
      if (isLifeAgent(agent)) {
        ensureAgentToolRoot(agent)
        ensureAgentRequestHook(agent)
        syncLifeAgentModel(agent)
      } else {
        disposeAgentRoot(String(agent.id))
        disposeAgentRequestHook(String(agent.id))
      }
    }
    for (const agent of ctx.agents.list()) {
      if (isLifeAgent(agent)) await applySshToAgent(agent)
    }
  }

  function sshDiagnostic(handle) {
    if (sshPreparing.has(handle)) return { state: 'connecting', message: '正在连接并读取远程目录…' }
    return sshDiagnostics[handle] ?? null
  }

  async function prepareSshHost(handle) {
    const execHosts = ctx.get('execHosts')
    if (!execHosts || typeof execHosts.capabilities !== 'function') {
      sshDiagnostics[handle] = { state: 'failed', message: 'DSH 的执行主机服务不可用。' }
      return sshDiagnostics[handle]
    }
    if (sshPreparing.has(handle)) return { state: 'connecting', message: '正在连接并读取远程目录…' }
    sshPreparing.add(handle)
    sshDiagnostics[handle] = { state: 'connecting', message: '正在连接并读取远程目录…' }
    notifyBus('sshStatus')
    try {
      const info = await execHosts.capabilities(execHosts.handle(handle), {
        signal: AbortSignal.timeout(25000),
      })
      const directory = typeof info.home === 'string' && info.home.trim() !== ''
        ? info.home
        : typeof info.cwd === 'string' ? info.cwd : ''
      if (directory === '') throw new Error('远程主机没有返回可用的目录。')
      sshDiagnostics[handle] = {
        state: 'ok',
        message: `连接成功：${info.platform || '未知平台'} · ${directory}`,
        directory,
        platform: info.platform,
        home: info.home,
      }
      await enqueue(async () => {
        if (state.sshHostDirs?.[handle] === directory) return
        await commit(next => { next.sshHostDirs[handle] = directory })
      })
      await syncAllLiveAgents()
      return sshDiagnostics[handle]
    } catch (error) {
      const message = describeError(error)
      sshDiagnostics[handle] = { state: 'failed', message }
      return sshDiagnostics[handle]
    } finally {
      sshPreparing.delete(handle)
      notifyBus('sshStatus')
    }
  }

  function scheduleSshPreparation() {
    const pending = (state.sshHosts ?? []).filter(handle => !state.sshHostDirs?.[handle] && !sshPreparing.has(handle))
    if (pending.length === 0) return
    for (const handle of pending) void prepareSshHost(handle)
  }

  function extractTitle(item) {
    const values = item?.projections?.values ?? {}
    const title = values.title
    if (typeof title === 'string' && title.trim() !== '') return title
    if (title && typeof title === 'object' && typeof title.title === 'string') return title.title
    return null
  }

  async function listLifeSessions() {
    const summaries = new Map()
    try {
      const result = await ctx.sessionController.list({}, AbortSignal.timeout(6000))
      for (const item of result?.items ?? []) summaries.set(String(item.sessionId), item)
    } catch (error) {
      warn(`session list failed: ${describeError(error)}`)
    }
    const archived = new Set()
    for (const id of ctx.workspaceRegistry?.archivedSessionIds ?? []) archived.add(String(id))
    const persisted = new Map()
    try {
      const rows = await ctx.sessionPersistence.list({ signal: AbortSignal.timeout(6000) })
      for (const snapshot of rows) persisted.set(String(snapshot.header.id), snapshot)
    } catch (error) {
      warn(`session persistence list failed: ${describeError(error)}`)
    }

    const ids = new Set()
    for (const [id, snapshot] of persisted) {
      const summary = summaries.get(id)
      // rc.1 stores projections under `{ kind, asOfSeq, values }`; `hints`
      // is the container type, not a nested field.
      const projected = summary?.projections?.values?.agentPreset
      const preset = typeof projected === 'string' ? projected : snapshot.header.agentPreset
      if (preset !== PRESET_ID) continue
      if (archived.has(id)) continue
      if (summary?.origin === 'subagent' || summary?.origin === 'side') continue
      ids.add(id)
    }
    for (const agent of ctx.agents.list()) {
      const id = String(agent.id)
      if (isLifeAgent(agent) && !archived.has(id)) ids.add(id)
    }

    const rows = []
    for (const id of ids) {
      const summary = summaries.get(id)
      // A new conversation is blank until its first real turn. DSH hides these
      // placeholders from its own history lists, so keep the life-area recent
      // conversations consistent with that behavior.
      if (summary?.blank === true) continue
      const snapshot = persisted.get(id)
      let title = extractTitle(summary)
      rows.push({
        id,
        title: title || '新的生活区会话',
        updatedAt: Number(summary?.updatedAt ?? snapshot?.header?.createdAt ?? 0),
        running: Boolean(summary?.running),
        blank: Boolean(summary?.blank),
      })
    }
    rows.sort((a, b) => b.updatedAt - a.updatedAt)
    return rows
  }

  async function acquireLifeTools() {
    let baseTools = []
    if (bus.runtime && typeof bus.runtime.listAllTools === 'function') {
      try {
        const tools = await bus.runtime.listAllTools()
        if (Array.isArray(tools) && tools.length > 0) {
          baseTools = tools
        }
      } catch (error) {
        warn(`runtime tool catalogue failed: ${describeError(error)}`)
      }
    }
    if (baseTools.length === 0) {
      let lease
      try {
        lease = await ctx.agentPresets.acquireScope(PRESET_ID)
        baseTools = ctx.tools.getAll(lease.key).map(tool => ({ name: tool.name, description: tool.description ?? '' }))
        lastScopeError = null
      } catch (error) {
        lastScopeError = describeError(error)
        baseTools = lastScopeTools
      } finally {
        await releaseLease(lease)
      }
    }
    const merged = new Map(baseTools.map(tool => [tool.name, tool]))
    for (const record of agentRoots.values()) {
      try {
        for (const tool of record.raw.getAll(record.agent)) {
          if (!merged.has(tool.name)) merged.set(tool.name, { name: tool.name, description: tool.description ?? '' })
        }
      } catch {}
    }
    lastScopeTools = [...merged.values()]
    return lastScopeTools
  }

  async function previewPrompt() {
    try {
      if (bus.runtime && typeof bus.runtime.previewPrompt === 'function') {
        return await bus.runtime.previewPrompt()
      }
    } catch (error) {
      return { available: false, sections: [], error: describeError(error) }
    }
    return { available: false, sections: [], error: '生活区运行时尚未就绪。' }
  }

  async function buildState() {
    await refreshSecretStatus()
    const actualTools = [...(await acquireLifeTools())]
    const allowedNames = allowedToolNames()
    const allowedSet = new Set(allowedNames)
    const disabledTools = new Set(state.disabledTools ?? [])
    const disabledFeatures = new Set(state.disabledFeatures ?? [])
    const fallbackDescriptions = {
      web_search: '搜索互联网，返回来源链接与摘要。',
      web_fetch: '读取公开网页并提取正文。',
    }
    const actualToolNames = new Set(actualTools.map(tool => tool.name))
    for (const feature of FEATURES) {
      if (disabledFeatures.has(feature.id)) continue
      for (const toolName of feature.fallbackTools ?? []) {
        if (actualToolNames.has(toolName)) continue
        actualToolNames.add(toolName)
        actualTools.push({ name: toolName, description: fallbackDescriptions[toolName] ?? '' })
      }
    }
    const featureToolsFor = feature => bus.catalog?.featureTools?.[feature.id] ?? feature.fallbackTools
    const featureCandidates = feature => [...new Set([...(feature.fallbackTools ?? []), ...(bus.catalog?.featureTools?.[feature.id] ?? [])])]
    const mcpOwner = new Map()
    for (const [id, names] of Object.entries(bus.catalog?.mcpTools ?? {})) {
      for (const toolName of names) mcpOwner.set(toolName, id)
    }
    const featureOwner = new Map()
    for (const feature of FEATURES) {
      for (const toolName of featureCandidates(feature)) featureOwner.set(toolName, feature.id)
    }
    const mcpByServerName = new Map(state.mcpServers.map(server => [server.serverName, server.id]))
    const tools = actualTools.map(tool => {
      let family = 'global'
      let ownerId = null
      let ownerLabel = '其他全局工具'
      if (CORE_TOOL_NAMES.includes(tool.name)) {
        family = 'core'
        ownerLabel = '基础交互'
      } else if (featureOwner.has(tool.name)) {
        family = 'feature'
        ownerId = featureOwner.get(tool.name)
        ownerLabel = featureById(ownerId)?.label ?? ownerId
      } else if (mcpOwner.has(tool.name)) {
        family = 'mcp'
        ownerId = mcpOwner.get(tool.name)
        ownerLabel = state.mcpServers.find(server => server.id === ownerId)?.serverName ?? ownerId
      } else if (HOST_SWITCH_TOOL_NAMES.includes(tool.name)) {
        family = 'ssh'
        ownerLabel = 'SSH 主机切换'
      } else if (tool.name.startsWith('mcp__')) {
        const serverName = tool.name.split('__')[1] ?? ''
        const mcpId = mcpByServerName.get(serverName)
        if (mcpId) {
          family = 'mcp'
          ownerId = mcpId
          ownerLabel = serverName
        }
      }
      const included = allowedSet.has(tool.name)
      return {
        name: tool.name,
        description: tool.description,
        family,
        ownerId,
        ownerLabel,
        enabled: included,
        unsupportedInExtra: family !== 'global' ? false : !(state.extraTools ?? []).includes(tool.name) && included,
        explicitlyRestricted: disabledTools.has(tool.name),
      }
    })
    tools.sort((a, b) => {
      const rank = { core: 0, feature: 1, mcp: 2, ssh: 3, global: 4 }
      return (rank[a.family] ?? 9) - (rank[b.family] ?? 9)
        || a.ownerLabel.localeCompare(b.ownerLabel)
        || a.name.localeCompare(b.name)
    })

    const preview = await previewPrompt()
    const disabledSections = new Set(state.disabledPromptSections ?? [])
    const prompts = []
    let promptsOmitted = 0
    for (const section of preview.sections ?? []) {
      if (autoHiddenPrompt(section.name, state, new Set(allowedNames))) {
        promptsOmitted++
        continue
      }
      prompts.push({
        name: section.name,
        order: section.order,
        text: section.text,
        preview: String(section.text ?? '').slice(0, 360),
        locked: LOCKED_PROMPT_SECTIONS.has(section.name),
        enabled: !disabledSections.has(section.name) || LOCKED_PROMPT_SECTIONS.has(section.name),
      })
    }

    const features = FEATURES.map(feature => ({
      id: feature.id,
      label: feature.label,
      description: feature.description,
      modules: feature.modules.map(entry => entry.package),
      enabled: !disabledFeatures.has(feature.id),
      tools: featureCandidates(feature),
      error: bus.featureErrors?.[feature.id] ?? null,
    }))

    const enabledSkills = state.enabledSkills === null ? null : new Set(state.enabledSkills)
    const skills = [...(skillDefinitions?.values?.() ?? [])].map(skill => ({
      name: skill.name,
      description: skill.description,
      whenToUse: skill.whenToUse ?? null,
      source: skill.source,
      provider: skill.provider,
      enabled: enabledSkills === null || enabledSkills.has(skill.name),
    }))

    const mcp = (state.mcpServers ?? []).map(server => {
      const live = server.enabled ? (bus.mcpStatus?.[server.id] ?? { state: 'pending', message: '等待运行时应用…', toolCount: 0 }) : { state: 'disabled', message: '已停用', toolCount: 0 }
      return {
        ...server,
        status: live,
        error: bus.mcpErrors?.[server.id] ?? null,
      }
    })

    let discovered = []
    try {
      discovered = (ctx.get('execHosts')?.list?.() ?? []).map(host => ({
        handle: String(host.handle),
        displayName: String(host.displayName ?? host.handle),
        selected: (state.sshHosts ?? []).includes(String(host.handle)),
        prepared: typeof state.sshHostDirs?.[String(host.handle)] === 'string',
        directory: state.sshHostDirs?.[String(host.handle)] ?? null,
        diagnostic: sshDiagnostic(String(host.handle)),
      }))
    } catch (error) {
      warn(`execution host list failed: ${describeError(error)}`)
    }

    const sessions = await listLifeSessions()
    let workspaceTitle = '生活区'
    try {
      workspaceTitle = ctx.workspaceRegistry.get(workspaceId)?.title ?? '生活区'
    } catch {}

    const defaultModel = currentDefaultSelection()
    const model = {
      defaults: {
        provider: defaultModel?.provider ?? null,
        model: defaultModel?.model ?? null,
        reasoningEffort: defaultModel?.reasoningEffort ?? null,
        temperature: 1,
        topP: 1,
        contextWindow: DEFAULT_CONTEXT_WINDOW,
        maxTokens: DEFAULT_MAX_TOKENS,
        temperatureHonored: defaultModel?.reasoningEffort === 'off',
      },
      chat: {
        route: CHAT_ROUTE,
        routeActive: shouldUseLifeChatRoute(),
        apiKeyConfigured: secretStatus.chat,
        apiKeyWritable: secretStatus.chatWritable,
        temperature: state.chatTemperature,
        topP: state.chatTopP,
        contextWindow: state.chatContextWindow,
        maxTokens: state.chatMaxTokens,
        reasoningMode: state.chatReasoningMode,
        autoSupported: modelProviderSetup?.autoSupported === true,
      },
      compact: {
        route: COMPACT_ROUTE,
        model: COMPACT_MODEL,
        apiKeyConfigured: secretStatus.compact,
        apiKeyWritable: secretStatus.compactWritable,
      },
      providersRegistered: Boolean(modelProviderSetup),
    }

    return {
      ready: Boolean(bus.runtimeReady),
      revision: state.revision,
      updatedAt: state.updatedAt,
      instructions: state.instructions,
      extraInstructions: state.extraInstructions,
      disabledFeatures: state.disabledFeatures,
      disabledTools: state.disabledTools,
      extraTools: state.extraTools,
      disabledPromptSections: state.disabledPromptSections,
      enabledSkills: state.enabledSkills,
      features,
      tools,
      prompts,
      promptsOmitted,
      promptPreview: { available: preview.available === true, error: preview.error ?? null },
      skills,
      skillCatalog: {
        ok: skillCatalogError === null,
        error: skillCatalogError,
        updatedAt: skillCatalogUpdatedAt,
      },
      mcp,
      ssh: {
        available: Boolean(ctx.get('execHosts') && ctx.get('execHostPolicy')),
        hosts: discovered,
        selected: state.sshHosts,
      },
      sessions,
      workspace: {
        id: workspaceId,
        title: workspaceTitle,
        path: workspaceDir,
        defaultPath: DEFAULT_WORKSPACE_PATH,
        custom: pathKey(workspaceDir) !== pathKey(DEFAULT_WORKSPACE_PATH),
      },
      model,
      paths: { dataDir, stateFile, workspaceDir },
      scopeError: lastScopeError,
      runtime: { ready: Boolean(bus.runtimeReady) },
    }
  }

  async function secretizeServer(input) {
    const credentials = ctx.get('credentials')
    const storeSecret = async (field, key, value, current) => {
      if (value === '' || isCredentialTemplate(value)) return value
      if (!credentials || typeof credentials.set !== 'function') {
        throw new LifeAreaError('credentials-unavailable', '无法保存密钥：DSH 凭据服务不可用。请改用 ${credential:NAME} 引用。')
      }
      const ref = refForCredential(input.id, field, key)
      await credentials.set(ref, current)
      return `\${credential:${ref}}`
    }
    if (input.transport === 'streamable-http') {
      for (const [key, value] of Object.entries(input.headers)) {
        if (!headerLooksSecret(key)) continue
        input.headers[key] = await storeSecret('header', key, value, value)
      }
    } else {
      for (const [key, value] of Object.entries(input.env)) {
        input.env[key] = await storeSecret('env', key, value, value)
      }
    }
  }

  function validateMcpCandidate(candidate, existingId) {
    const existing = state.mcpServers ?? []
    if (existing.some(server => server.id === candidate.id && server.id !== existingId)) {
      throw new LifeAreaError('conflict', '已有同 ID 的 MCP 服务器，请重试。')
    }
    if (existing.some(server => server.id !== existingId && server.serverName.toLowerCase() === candidate.serverName.toLowerCase())) {
      throw new LifeAreaError('conflict', `MCP 名称“${candidate.serverName}”已被其他生活区服务器使用。`)
    }
    try {
      const globals = ctx.get('mcpManager')?.list?.() ?? []
      if (globals.some(server => server.name.toLowerCase() === candidate.serverName.toLowerCase())) {
        throw new LifeAreaError('conflict', `MCP 名称“${candidate.serverName}”已被 DSH 全局 MCP 使用。请换一个生活区专用名称。`)
      }
    } catch (error) {
      if (error instanceof LifeAreaError) throw error
    }
    const config = buildMcpClientConfig(candidate)
    const validator = ctx.get('mcpClientHost')
    if (!validator || typeof validator.validate !== 'function') {
      throw new LifeAreaError('mcp-unavailable', 'DSH 的 MCP 校验服务不可用。')
    }
    try {
      return validator.validate(config, ['lifeArea', 'mcp', candidate.id])
    } catch (error) {
      throw new LifeAreaError('invalid-mcp', `MCP 配置无效：${describeError(error)}`)
    }
  }

  async function saveMcpServer(body) {
    const input = asMcpInput(body)
    const existingId = typeof body.id === 'string' ? body.id : ''
    if (existingId) {
      input.id = existingId
      if (!state.mcpServers.some(server => server.id === existingId)) {
        throw new LifeAreaError('not-found', '找不到要编辑的 MCP 服务器。')
      }
    } else {
      input.id = slugForServer(input.serverName)
      while (state.mcpServers.some(server => server.id === input.id)) input.id = `mcp-${randomUUID().slice(0, 8)}`
    }
    await secretizeServer(input)
    const record = normalizeServerRecord({ ...input, createdAt: now(), updatedAt: now() })
    if (!record) throw new LifeAreaError('invalid-mcp', 'MCP 配置字段无效。')
    validateMcpCandidate(record, existingId || null)
    await enqueue(async () => {
      await commit(next => {
        const index = next.mcpServers.findIndex(server => server.id === record.id)
        if (index >= 0) {
          record.createdAt = next.mcpServers[index].createdAt
          next.mcpServers[index] = record
        } else {
          next.mcpServers.push(record)
        }
      })
    })
    return record
  }

  async function probeMcp(id) {
    const server = state.mcpServers.find(item => item.id === id)
    if (!server) throw new LifeAreaError('not-found', '找不到这个 MCP 服务器。')
    const validator = ctx.get('mcpClientHost')
    if (!validator || typeof validator.probe !== 'function') {
      throw new LifeAreaError('mcp-unavailable', 'DSH 的 MCP 探测服务不可用。')
    }
    let validated
    try {
      validated = validator.validate(buildMcpClientConfig(server), ['lifeArea', 'mcp', server.id])
    } catch (error) {
      throw new LifeAreaError('invalid-mcp', `MCP 配置无效：${describeError(error)}`)
    }
    try {
      return await validator.probe(validated, {
        timeoutMs: 20000,
        signal: AbortSignal.timeout(25000),
      })
    } catch (error) {
      throw new LifeAreaError('mcp-probe', `MCP 测试失败：${describeError(error)}`)
    }
  }

  function sendJson(res, status, body) {
    if (res.destroyed || res.writableEnded) return
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    })
    res.end(JSON.stringify(body))
  }

  async function readJsonBody(req) {
    const chunks = []
    let total = 0
    for await (const chunk of req) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      total += buffer.length
      if (total > MAX_BODY_BYTES) throw new LifeAreaError('payload-too-large', '请求内容过大。')
      chunks.push(buffer)
    }
    const text = Buffer.concat(chunks).toString('utf8')
    if (text.trim() === '') return {}
    try {
      const value = JSON.parse(text)
      if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('not object')
      return value
    } catch {
      throw new LifeAreaError('invalid-body', '请求体不是有效的 JSON 对象。')
    }
  }

  async function updatePrompt(body) {
    const instructions = typeof body.instructions === 'string' ? body.instructions : state.instructions
    const extraInstructions = typeof body.extraInstructions === 'string' ? body.extraInstructions : state.extraInstructions
    if (instructions.length > 100000 || extraInstructions.length > 100000) {
      throw new LifeAreaError('invalid-body', '提示词不能超过 100,000 个字符。')
    }
    const disabled = Array.isArray(body.disabledPromptSections)
      ? uniqueStrings(body.disabledPromptSections, 500).filter(name => !LOCKED_PROMPT_SECTIONS.has(name))
      : state.disabledPromptSections
    await enqueue(async () => {
      await commit(next => {
        next.instructions = instructions
        next.extraInstructions = extraInstructions
        next.disabledPromptSections = disabled
      })
    })
  }

  async function updateFeature(body) {
    const id = typeof body.id === 'string' ? body.id : ''
    if (!featureById(id)) throw new LifeAreaError('invalid-body', '未知的功能插件。')
    if (typeof body.enabled !== 'boolean') throw new LifeAreaError('invalid-body', 'enabled 必须是布尔值。')
    await enqueue(async () => {
      await commit(next => {
        const set = new Set(next.disabledFeatures)
        if (body.enabled) set.delete(id)
        else set.add(id)
        next.disabledFeatures = [...set]
      })
    })
  }

  async function updateTool(body) {
    const toolName = typeof body.name === 'string' ? body.name : ''
    if (toolName === '' || typeof body.enabled !== 'boolean') throw new LifeAreaError('invalid-body', '无效的工具开关。')
    const current = (await acquireLifeTools()).find(tool => tool.name === toolName)
    const knownGlobal = (state.extraTools ?? []).includes(toolName)
    const knownManaged = CORE_TOOL_NAMES.includes(toolName)
      || FEATURES.some(feature => (featureById(feature.id) && (bus.catalog?.featureTools?.[feature.id] ?? feature.fallbackTools)).includes(toolName))
      || Object.values(bus.catalog?.mcpTools ?? {}).some(names => names.includes(toolName))
      || HOST_SWITCH_TOOL_NAMES.includes(toolName)
    if (!current && !knownGlobal && !knownManaged) throw new LifeAreaError('not-found', `找不到工具“${toolName}”。`)
    const isGlobal = body.family === 'global' || (!knownManaged && (current || knownGlobal))
    await enqueue(async () => {
      await commit(next => {
        const disabled = new Set(next.disabledTools)
        const extras = new Set(next.extraTools)
        if (body.enabled) disabled.delete(toolName)
        else disabled.add(toolName)
        if (isGlobal) {
          if (body.enabled) extras.add(toolName)
          else extras.delete(toolName)
        }
        next.disabledTools = [...disabled]
        next.extraTools = [...extras]
      })
    })
  }

  async function updateSkills(body) {
    if (body.enabled !== null && !Array.isArray(body.enabled)) {
      throw new LifeAreaError('invalid-body', 'enabled 必须是数组或 null。')
    }
    const known = new Set([...skillDefinitions.keys()])
    const enabled = body.enabled === null ? null : uniqueStrings(body.enabled, 1000).filter(name => known.has(name))
    await enqueue(async () => {
      await commit(next => { next.enabledSkills = enabled })
    })
    // The skill provider's cache is independent of the tool registry. Nudge
    // both the live provider and the preset's skill tool so a newly saved
    // selection reaches the next snapshot immediately.
    bus.runtime?.resync?.()
    bus.runtime?.invalidateSkills?.()
  }

  async function cleanupRedundantSettings() {
    return await enqueue(async () => {
      const preview = await previewPrompt()
      const disabledFeatures = new Set(state.disabledFeatures ?? [])
      const disabledFeatureTools = new Set()
      const activeFeatureTools = new Set()
      for (const feature of FEATURES) {
        const names = new Set([
          ...(feature.fallbackTools ?? []),
          ...(bus.catalog?.featureTools?.[feature.id] ?? []),
        ])
        for (const toolName of names) {
          if (disabledFeatures.has(feature.id)) disabledFeatureTools.add(toolName)
          else activeFeatureTools.add(toolName)
        }
      }

      const oldDisabledTools = state.disabledTools ?? []
      const oldExtraTools = state.extraTools ?? []
      const oldDisabledPrompts = state.disabledPromptSections ?? []
      // A disabled feature already removes its tools. Keeping those names in
      // disabledTools would silently suppress them again if the feature is
      // re-enabled later.
      const nextDisabledTools = oldDisabledTools.filter(toolName => !disabledFeatureTools.has(toolName) || activeFeatureTools.has(toolName))
      // A feature tool should be controlled by its feature/tool switches, not
      // duplicated as an "extra global tool".
      const nextExtraTools = oldExtraTools.filter(toolName => !activeFeatureTools.has(toolName))

      const allowedSet = new Set(computeLifeAllowedToolNames(state, bus.catalog))
      const previewSections = new Map((preview.sections ?? []).map(section => [section.name, section]))
      const nextDisabledPrompts = []
      for (const name of oldDisabledPrompts) {
        if (LOCKED_PROMPT_SECTIONS.has(name)) continue
        // These sections are already hidden automatically by feature/tool state.
        if (autoHiddenPrompt(name, state, allowedSet)) continue
        // Empty or absent prompt sections have nothing to disable. Keep the
        // user's explicit choice for non-empty sections (for example
        // progress-updates or harness:source).
        if (preview.available) {
          const section = previewSections.get(name)
          if (!section || typeof section.text !== 'string' || section.text.trim() === '') continue
        }
        nextDisabledPrompts.push(name)
      }

      const keptDisabledTools = new Set(nextDisabledTools)
      const keptExtraTools = new Set(nextExtraTools)
      const keptDisabledPrompts = new Set(nextDisabledPrompts)
      const removed = {
        disabledTools: oldDisabledTools.filter(name => !keptDisabledTools.has(name)),
        extraTools: oldExtraTools.filter(name => !keptExtraTools.has(name)),
        disabledPromptSections: oldDisabledPrompts.filter(name => !keptDisabledPrompts.has(name)),
      }
      const cleaned = removed.disabledTools.length + removed.extraTools.length + removed.disabledPromptSections.length
      if (cleaned > 0) {
        await commit(next => {
          next.disabledTools = nextDisabledTools
          next.extraTools = nextExtraTools
          next.disabledPromptSections = nextDisabledPrompts
        })
      }
      return { cleaned, removed }
    })
  }

  async function updateModelConfig(body) {
    const fields = [
      ['chatTemperature', 'temperature', '温度', 0, 2, false],
      ['chatTopP', 'topP', 'top P', 0, 1, false],
      ['chatContextWindow', 'contextWindow', '上下文窗口', 65536, DEFAULT_CONTEXT_WINDOW, true],
      ['chatMaxTokens', 'maxTokens', '最大输出 token', 1024, DEFAULT_MAX_TOKENS, true],
    ]
    const changes = {}
    if (Object.hasOwn(body, 'reasoningMode')) {
      const mode = body.reasoningMode === null || body.reasoningMode === '' ? 'inherit' : body.reasoningMode
      if (!REASONING_MODES.includes(mode)) {
        throw new LifeAreaError('invalid-model', '思考模式无效。', { field: 'reasoningMode' })
      }
      if (mode === 'auto' && modelProviderSetup?.autoSupported !== true) {
        throw new LifeAreaError('invalid-model', '当前 DSH 的 DeepSeek 请求扩展不可用，无法启用自动思考模式。', { field: 'reasoningMode' })
      }
      changes.chatReasoningMode = mode
    }
    for (const [stateKey, bodyKey, label, min, max, integer] of fields) {
      if (!Object.hasOwn(body, bodyKey)) continue
      const raw = body[bodyKey]
      if (raw === null || raw === undefined || raw === '') {
        changes[stateKey] = null
        continue
      }
      const number = typeof raw === 'number' ? raw : typeof raw === 'string' ? Number(raw.trim()) : Number.NaN
      if (!Number.isFinite(number) || number < min || number > max || (integer && !Number.isInteger(number))) {
        const range = integer ? `${min.toLocaleString('en-US')}–${max.toLocaleString('en-US')} 的整数` : `${min}–${max}`
        throw new LifeAreaError('invalid-model', `${label}必须是 ${range}。`, { field: bodyKey })
      }
      changes[stateKey] = number
    }
    if (Object.keys(changes).length === 0) return
    await enqueue(async () => {
      await commit(next => { Object.assign(next, changes) })
    })
    await syncAllLiveAgents()
  }

  async function updateApiKey(body) {
    const slot = body.slot === 'compact' ? 'compact' : body.slot === 'chat' ? 'chat' : ''
    if (!slot) throw new LifeAreaError('invalid-api-key', '请选择要设置的 API 密钥类型。')
    const credentials = ctx.get('credentials')
    if (!credentials || typeof credentials.set !== 'function' || typeof credentials.unset !== 'function') {
      throw new LifeAreaError('credentials-unavailable', 'DSH 凭据服务不可用，无法保存 API 密钥。')
    }
    const reference = slot === 'chat' ? CHAT_KEY_REF : COMPACT_KEY_REF
    if (body.clear === true) {
      await credentials.unset(reference)
    } else {
      const value = typeof body.value === 'string' ? body.value.trim() : ''
      if (value === '') throw new LifeAreaError('invalid-api-key', '请填写 API 密钥。')
      if (value.length > 8192 || !/^[\x21-\x7e]+$/.test(value)) {
        throw new LifeAreaError('invalid-api-key', 'API 密钥只能包含可打印 ASCII 字符，不能包含空格或换行。')
      }
      await credentials.set(reference, value)
    }
    await refreshSecretStatus()
    await syncAllLiveAgents()
  }

  async function migrateLiveLifeWorkspace() {
    for (const agent of ctx.agents.list()) {
      if (isPrimaryLifeAgent(agent)) await ensureLifeAgentWorkspace(agent)
    }
  }

  async function updateWorkspace(body) {
    const requested = typeof body.path === 'string' ? body.path.trim() : ''
    if (requested === '' || requested.length > 2048 || !path.isAbsolute(requested)) {
      throw new LifeAreaError('invalid-workspace', '请填写一个完整、已存在的文件夹路径，例如 C:\\Users\\你的名字\\Documents\\LifeArea 或 /home/you/Documents/LifeArea。')
    }
    let canonical
    try {
      const stat = await fsp.stat(requested)
      if (!stat.isDirectory()) throw new Error('not a directory')
      canonical = await fsp.realpath(requested)
    } catch {
      throw new LifeAreaError('invalid-workspace', '这个文件夹不存在，或者不是文件夹。请先创建它再填写路径。')
    }

    const currentWorkspace = await ensureWorkspace()
    const occupants = await ctx.workspaceRegistry.findByMainDirectory(canonical)
    const other = occupants.find(item => String(item.id) !== String(workspaceId))
    if (other) {
      throw new LifeAreaError('conflict', `这个文件夹已经属于另一个 DSH 工作区「${other.title}」。请换一个文件夹，以免混在一起。`)
    }

    const environment = ctx.workspaceRegistry.environments.require(currentWorkspace.defaultEnvironmentId)
    const previousResources = environment.resources
    const previousDirectory = ctx.workspaceRegistry.environments.mainDirectory(environment.id)
    let changed = false
    if (pathKey(previousDirectory) !== pathKey(canonical)) {
      await ctx.workspaceRegistry.environments.setResources(environment.id, [{ kind: 'dir', path: canonical }])
      changed = true
    }
    try {
      await enqueue(async () => {
        await commit(next => { next.workspacePath = canonical })
      })
    } catch (error) {
      if (changed) {
        try { await ctx.workspaceRegistry.environments.setResources(environment.id, previousResources) } catch {}
      }
      throw error
    }
    workspaceDir = canonical
    await migrateLiveLifeWorkspace()
    await refreshSkillCatalog()
  }

  async function updateSsh(body) {
    const handle = typeof body.handle === 'string' ? body.handle : ''
    if (handle === '' || typeof body.enabled !== 'boolean') throw new LifeAreaError('invalid-body', '无效的 SSH 主机开关。')
    const hosts = ctx.get('execHosts')?.list?.() ?? []
    if (!hosts.some(host => String(host.handle) === handle)) throw new LifeAreaError('not-found', '找不到这个 SSH 主机。')
    await enqueue(async () => {
      await commit(next => {
        const set = new Set(next.sshHosts)
        if (body.enabled) set.add(handle)
        else set.delete(handle)
        next.sshHosts = [...set]
      })
    })
    if (body.enabled && !state.sshHostDirs?.[handle]) void prepareSshHost(handle)
    await syncAllLiveAgents()
  }

  async function createSession() {
    await ensureWorkspace()
    let result
    try {
      result = await ctx.sessionController.create({ workspaceId, agentPreset: PRESET_ID })
    } catch (error) {
      throw new LifeAreaError('session-create', `无法创建生活区会话：${describeError(error)}`)
    }
    return { sessionId: String(result.sessionId), agentPreset: result.agentPreset ?? PRESET_ID }
  }

  const routeHandler = async (req, res, peer) => {
    try {
      if (peer?.principal?.kind !== 'owner') {
        sendJson(res, 403, { ok: false, error: { code: 'owner-required', message: '只有本机 DSH 所有者可以使用生活区。' } })
        return
      }
      const url = new URL(req.url ?? '/', 'http://localhost')
      let endpoint = ''
      if (url.pathname.startsWith(`${ROUTE}/`)) endpoint = url.pathname.slice(ROUTE.length + 1)
      else {
        sendJson(res, 404, { ok: false, error: { code: 'not-found', message: '未知的生活区接口。' } })
        return
      }
      if (endpoint === 'state' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, state: await buildState() })
        return
      }
      if (req.method !== 'POST') {
        sendJson(res, 405, { ok: false, error: { code: 'method-not-allowed', message: '请使用 POST。' } })
        return
      }
      const body = await readJsonBody(req)
      if (endpoint === 'prompt') {
        await updatePrompt(body)
      } else if (endpoint === 'feature') {
        await updateFeature(body)
      } else if (endpoint === 'tool') {
        await updateTool(body)
      } else if (endpoint === 'skills') {
        await updateSkills(body)
      } else if (endpoint === 'skills/refresh') {
        await enqueue(async () => { await refreshSkillCatalog() })
        notifyBus('skills')
      } else if (endpoint === 'ssh/toggle') {
        await updateSsh(body)
      } else if (endpoint === 'ssh/probe') {
        const handle = typeof body.handle === 'string' ? body.handle : ''
        const hosts = ctx.get('execHosts')?.list?.() ?? []
        if (!hosts.some(host => String(host.handle) === handle)) throw new LifeAreaError('not-found', '找不到这个 SSH 主机。')
        await prepareSshHost(handle)
      } else if (endpoint === 'mcp/save') {
        await saveMcpServer(body.server ?? body)
      } else if (endpoint === 'mcp/delete') {
        const id = typeof body.id === 'string' ? body.id : ''
        if (!state.mcpServers.some(server => server.id === id)) throw new LifeAreaError('not-found', '找不到要删除的 MCP 服务器。')
        await enqueue(async () => {
          await commit(next => { next.mcpServers = next.mcpServers.filter(server => server.id !== id) })
        })
      } else if (endpoint === 'mcp/toggle') {
        const id = typeof body.id === 'string' ? body.id : ''
        if (typeof body.enabled !== 'boolean') throw new LifeAreaError('invalid-body', 'enabled 必须是布尔值。')
        if (!state.mcpServers.some(server => server.id === id)) throw new LifeAreaError('not-found', '找不到这个 MCP 服务器。')
        await enqueue(async () => {
          await commit(next => {
            const server = next.mcpServers.find(item => item.id === id)
            server.enabled = body.enabled
            server.updatedAt = now()
          })
        })
      } else if (endpoint === 'mcp/probe') {
        const id = typeof body.id === 'string' ? body.id : ''
        const probe = await probeMcp(id)
        sendJson(res, 200, { ok: true, probe, state: await buildState() })
        return
      } else if (endpoint === 'session/new') {
        const created = await createSession()
        sendJson(res, 200, { ok: true, ...created, state: await buildState() })
        return
      } else if (endpoint === 'refresh') {
        await enqueue(async () => { await refreshSkillCatalog() })
        bus.runtime?.resync?.()
        notifyBus('skills')
      } else if (endpoint === 'cleanup') {
        const result = await cleanupRedundantSettings()
        sendJson(res, 200, { ok: true, ...result, state: await buildState() })
        return
      } else if (endpoint === 'workspace') {
        await updateWorkspace(body)
      } else if (endpoint === 'model') {
        await updateModelConfig(body)
      } else if (endpoint === 'api-key') {
        await updateApiKey(body)
      } else if (endpoint === 'credential') {
        const reference = typeof body.ref === 'string' ? body.ref.trim() : ''
        const value = typeof body.value === 'string' ? body.value : ''
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(reference)) {
          throw new LifeAreaError('invalid-body', '凭据引用需为 POSIX 环境变量式名称，例如 MCP_TOKEN。')
        }
        if (value === '') throw new LifeAreaError('invalid-body', '凭据值不能为空。')
        const credentials = ctx.get('credentials')
        if (!credentials || typeof credentials.set !== 'function') throw new LifeAreaError('credentials-unavailable', 'DSH 凭据服务不可用。')
        await credentials.set(reference, value)
      } else {
        throw new LifeAreaError('not-found', '未知的生活区接口。')
      }
      sendJson(res, 200, { ok: true, state: await buildState() })
    } catch (error) {
      if (error instanceof LifeAreaError) {
        sendJson(res, errorStatus(error), { ok: false, error: { code: error.code, message: error.message, details: error.details ?? {} } })
      } else {
        warn(`request failed: ${describeError(error)}`)
        sendJson(res, 500, { ok: false, error: { code: 'internal', message: describeError(error), details: {} } })
      }
    }
  }

  // ── startup ────────────────────────────────────────────────────────────────
  await fsp.mkdir(dataDir, { recursive: true })
  state = await loadState()
  // Also covers state written before thinking modes existed and a Host that
  // still holds an older copy of shared.js after a live source update.
  if (!REASONING_MODES.includes(state.chatReasoningMode)) state.chatReasoningMode = 'inherit'
  workspaceDir = state.workspacePath || DEFAULT_WORKSPACE_PATH
  await ensureWorkspace()
  await refreshSecretStatus()
  const packagesDir = locateDshPackages()
  if (packagesDir) {
    try {
      modelProviderSetup = await registerLifeModelProviders(ctx, {
        packagesDir,
        getState: () => state,
        getDefaultProvider: () => currentDefaultSelection()?.provider,
        isLifeSession: sessionId => {
          const live = ctx.agents.get(sessionId)
          return live ? isLifeAgent(live) : false
        },
        getTopP: () => state.chatTopP,
      })
    } catch (error) {
      warn(`could not register the life-area DeepSeek routes: ${describeError(error)}`)
    }
  } else {
    warn('could not register the life-area DeepSeek routes: DSH packages were not found')
  }
  try {
    if (packagesDir) {
      const nativeModule = await import(pathToFileURL(path.join(packagesDir, 'dsh-tool-registry-native', 'lib', 'index.js')).href)
      NativeToolRegistryClass = nativeModule.NativeToolRegistry
    }
  } catch (error) {
    warn(`could not load the dynamic native tool root: ${describeError(error)}`)
  }
  await refreshSkillCatalog()
  // The preset runtime waits for this first state publication. Set the
  // definition map before publishing so its first skill listing is complete.
  bus.skillDefinitions = skillDefinitions
  bus.mcpStatus = bus.mcpStatus ?? {}
  bus.catalog = bus.catalog ?? { featureTools: {}, mcpTools: {} }
  publishCurrent()

  const unwatchBus = subscribeBus(event => {
    if (event.type === 'state' || event.type === 'catalog' || event.type === 'sshStatus') scheduleAgentSync()
  })
  const disposeToolsChange = ctx.on('tools/change', () => scheduleAgentSync(80))
  const disposePromptFilter = ctx.on('system-prompt/assemble', async (assembly, context, next) => {
    const result = await next()
    if (context?.__lifeAreaPreviewAll === true) return result
    let lifeSession = false
    if (context?.session) {
      try { lifeSession = ctx.agentPresets.presetForSession(context.session) === PRESET_ID } catch {}
    }
    if (!lifeSession) return result
    const allowed = new Set(allowedToolNames())
    const disabled = new Set(state.disabledPromptSections ?? [])
    return {
      ...result,
      sections: result.sections.filter(section => !disabled.has(section.name) && !autoHiddenPrompt(section.name, state, allowed)),
    }
  })

  const disposeCreated = ctx.on('agent/created', async ({ agent }) => {
    try {
      let workspace = null
      try { workspace = ctx.workspaceRegistry.resolveBySession(agent.session.id) } catch {}
      // DeepSeek exports (and other programmatic creators) publish the Agent
      // before attaching the Session to a Workspace. Adopt by the recorded
      // directory too, so an import into the life-area folder becomes a life
      // Session before its first turn.
      const cwd = agent.session?.header?.cwd
      const inLifeWorkspace = Boolean(workspace && String(workspace.id) === String(workspaceId))
      const inLifeDirectory = typeof cwd === 'string' && pathKey(cwd) === pathKey(workspaceDir)
      if ((inLifeWorkspace || inLifeDirectory) && !isLifeAgent(agent)) {
        try {
          await ctx.agentPresets.select(agent, PRESET_ID)
        } catch (error) {
          warn(`could not move session ${agent.id} into life preset: ${describeError(error)}`)
        }
      }
      if (isLifeAgent(agent)) {
        syncLifeAgentModel(agent)
        ensureAgentToolRoot(agent)
        ensureAgentRequestHook(agent)
        await applySshToAgent(agent)
        await ensureLifeAgentWorkspace(agent)
      } else {
        disposeAgentRoot(String(agent.id))
        disposeAgentRequestHook(String(agent.id))
      }
    } catch (error) {
      warn(`agent setup failed: ${describeError(error)}`)
    }
  })
  const disposeDisposed = ctx.on('agent/disposed', ({ agent }) => {
    disposeAgentRoot(String(agent.id))
    disposeAgentRequestHook(String(agent.id))
  })
  const disposeExecHosts = ctx.on('exec-hosts/change', () => scheduleAgentSync(80))

  const disposeRoute = ctx.webServer.register({
    kind: 'prefix',
    path: ROUTE,
    auth: 'required',
    handler: routeHandler,
  })

  ctx.effect(() => () => {
    disposed = true
    if (restrictionTimer) clearTimeout(restrictionTimer)
    if (sshRetryTimer) clearTimeout(sshRetryTimer)
    unwatchBus()
    disposeToolsChange?.()
    disposePromptFilter?.()
    disposeCreated?.()
    disposeDisposed?.()
    disposeExecHosts?.()
    disposeRoute()
    try { modelProviderSetup?.dispose?.() } catch {}
    for (const id of [...agentRoots.keys()]) disposeAgentRoot(id)
    for (const id of [...agentRequestHooks.keys()]) disposeAgentRequestHook(id)
  }, 'life-area: lifetime')

  // Existing live life Agents (for example after plugin HMR) receive the same
  // allow-list immediately. Cold Agents are handled on agent/created.
  await syncAllLiveAgents()
  scheduleSshPreparation()
}
