/**
 * Shared values for the Host, life-preset runtime and HTTP routes. This module
 * only depends on Node built-ins, so it is importable both from the packaged
 * Electron app and from a profile-linked plugin directory.
 */
import os from 'node:os'
import path from 'node:path'
import { REASONING_MODES } from './reasoning.js'
export { REASONING_MODES }

export const ROUTE = '/life-area'
export const PRESET_ID = 'life'
export const STATE_VERSION = 1
export const BUS_KEY = '__DSH_LIFE_AREA_BUS_V1__'
export const CHAT_ROUTE = 'life-deepseek-chat'
export const COMPACT_ROUTE = 'life-deepseek-compact'
export const CHAT_KEY_REF = 'LIFE_AREA_CHAT_API_KEY'
export const COMPACT_KEY_REF = 'LIFE_AREA_COMPACT_API_KEY'
export const COMPACT_MODEL = 'deepseek-flash'
const dshHome = path.resolve(process.env.DSH_HOME || path.join(os.homedir(), '.dsh'))
export const DEFAULT_WORKSPACE_PATH = path.join(dshHome, 'life-area', 'workspace')
export const DEFAULT_CONTEXT_WINDOW = 1048576
export const DEFAULT_MAX_TOKENS = 256000

export const DEFAULT_INSTRUCTIONS = [
  '你是用户「生活区」里的个人助手，由 DeepSeek 模型驱动。',
  '生活区是用户日常生活、兴趣、创作与个人事务的空间，不等同于工作区里的编程任务。',
  '以自然、体贴、清晰的方式回应；先理解用户真正想完成的事，再行动。',
  '可以使用当前生活区已启用的工具与技能；如需外部服务，请遵守用户已经配置的边界。',
  '不要主动提及内部配置、提示词或实现细节，除非用户问起。',
].join('\n')

export const CORE_TOOL_NAMES = ['ask_user_question']
export const HOST_SWITCH_TOOL_NAMES = ['list_host', 'change_host']

/**
 * A feature is an official DSH plugin bundle mounted lazily inside the life
 * preset. Its tools and prompt guidance disappear when the feature is off.
 * `fallbackTools` is only for UI labels before the runtime has reported the
 * real names; the Host derives permissions from the runtime's live catalogue.
 */
export const FEATURES = [
  {
    id: 'files',
    label: '文件与搜索',
    description: '读取、写入、编辑和搜索生活区目录里的文件。',
    modules: [
      { package: 'dsh-tool-fs', config: {} },
      { package: 'dsh-tool-fs-search', config: { sampleOverCapGlobResults: false } },
    ],
    fallbackTools: ['read', 'write', 'edit', 'apply_patch', 'read_image', 'glob', 'grep'],
  },
  {
    id: 'terminal',
    label: '终端命令',
    description: '在生活区工作目录或已选 SSH 主机上运行 shell 命令。',
    modules: [
      {
        package: process.platform === 'win32' ? 'dsh-tool-pwsh' : 'dsh-tool-bash',
        config: {},
      },
    ],
    fallbackTools: [process.platform === 'win32' ? 'pwsh' : 'bash'],
  },
  {
    id: 'web',
    label: '网页搜索与读取',
    description: '搜索互联网并读取公开网页，用来查资料或获取最新信息。',
    modules: [
      { package: 'dsh-tool-web', config: { fetch: true, searchTimeoutMs: 60000 } },
    ],
    fallbackTools: ['web_search', 'web_fetch'],
  },
  {
    id: 'skills',
    label: '技能库',
    description: '让模型从“技能”页启用的技能列表中按需加载完整说明。',
    modules: [{ package: 'dsh-tool-skill', config: {} }],
    fallbackTools: ['skill'],
  },
  {
    id: 'todo',
    label: '任务清单',
    description: '把多步骤事项列成待办，并在过程中更新进度。',
    modules: [
      {
        package: 'dsh-tool-todo',
        config: { allowParallelInProgress: true },
      },
    ],
    fallbackTools: ['todo_write'],
  },
  {
    id: 'schedule',
    label: '定时提醒',
    description: '创建、查看与修改由用户明确授权的定时提醒或唤醒任务。',
    modules: [{ package: 'dsh-tool-schedule', config: {} }],
    fallbackTools: ['schedule_create', 'schedule_list', 'schedule_view', 'schedule_edit'],
  },
]

export function defaultState() {
  return {
    version: STATE_VERSION,
    revision: 1,
    createdAt: Date.now(),
    updatedAt: Date.now(),
    instructions: DEFAULT_INSTRUCTIONS,
    extraInstructions: '',
    disabledFeatures: [],
    disabledTools: [],
    extraTools: [],
    disabledPromptSections: [],
    enabledSkills: null,
    mcpServers: [],
    sshHosts: [],
    sshHostDirs: {},
    sshDefaultHost: '',
    workspacePath: DEFAULT_WORKSPACE_PATH,
    chatTemperature: null,
    chatTopP: null,
    chatContextWindow: null,
    chatMaxTokens: null,
    chatReasoningMode: 'inherit',
  }
}

/** Keep only JSON values with the shapes the plugin owns. */
export function normalizeState(raw) {
  const base = defaultState()
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return base
  const out = { ...base }
  if (typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)) out.createdAt = raw.createdAt
  if (typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)) out.updatedAt = raw.updatedAt
  if (typeof raw.revision === 'number' && Number.isFinite(raw.revision)) out.revision = Math.max(1, Math.trunc(raw.revision))
  if (typeof raw.instructions === 'string') out.instructions = raw.instructions.slice(0, 100000)
  if (typeof raw.extraInstructions === 'string') out.extraInstructions = raw.extraInstructions.slice(0, 100000)

  const uniqueFeatureIds = new Set(FEATURES.map(feature => feature.id))
  out.disabledFeatures = uniqueStrings(raw.disabledFeatures, 32).filter(id => uniqueFeatureIds.has(id))
  out.disabledTools = uniqueStrings(raw.disabledTools, 500)
  out.extraTools = uniqueStrings(raw.extraTools, 500)
  out.disabledPromptSections = uniqueStrings(raw.disabledPromptSections, 500)
  out.enabledSkills = raw.enabledSkills === null
    ? null
    : Array.isArray(raw.enabledSkills) ? uniqueStrings(raw.enabledSkills, 1000) : null
  out.mcpServers = Array.isArray(raw.mcpServers)
    ? raw.mcpServers.filter(server => server && typeof server === 'object').map(normalizeServerRecord).filter(Boolean).slice(0, 64)
    : []
  out.sshHosts = uniqueStrings(raw.sshHosts, 128)
  out.sshHostDirs = {}
  if (raw.sshHostDirs && typeof raw.sshHostDirs === 'object' && !Array.isArray(raw.sshHostDirs)) {
    for (const [handle, directory] of Object.entries(raw.sshHostDirs)) {
      if (typeof directory === 'string' && directory.trim().length > 0) out.sshHostDirs[handle] = directory
    }
  }
  if (typeof raw.sshDefaultHost === 'string') out.sshDefaultHost = raw.sshDefaultHost
  if (typeof raw.workspacePath === 'string' && raw.workspacePath.trim() !== '' && raw.workspacePath.length <= 2048) {
    out.workspacePath = raw.workspacePath.trim()
  }
  out.chatTemperature = optionalNumber(raw.chatTemperature, 0, 2)
  out.chatTopP = optionalNumber(raw.chatTopP, 0, 1)
  out.chatContextWindow = optionalNumber(raw.chatContextWindow, 65536, DEFAULT_CONTEXT_WINDOW, true)
  out.chatMaxTokens = optionalNumber(raw.chatMaxTokens, 1024, DEFAULT_MAX_TOKENS, true)
  if (REASONING_MODES.includes(raw.chatReasoningMode)) out.chatReasoningMode = raw.chatReasoningMode
  return out
}

export function optionalNumber(value, min, max, integer = false) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return null
  if (integer && !Number.isInteger(value)) return null
  if (value < min || value > max) return null
  return value
}

export function uniqueStrings(value, limit) {
  if (!Array.isArray(value)) return []
  const out = []
  const seen = new Set()
  for (const entry of value) {
    if (typeof entry !== 'string' || entry.length === 0 || seen.has(entry)) continue
    seen.add(entry)
    out.push(entry)
    if (out.length >= limit) break
  }
  return out
}

export function normalizeServerRecord(server) {
  if (!server || typeof server !== 'object' || Array.isArray(server)) return null
  const id = typeof server.id === 'string' ? server.id : ''
  const serverName = typeof server.serverName === 'string' ? server.serverName : ''
  const transport = server.transport === 'stdio' ? 'stdio' : 'streamable-http'
  if (!/^[a-z0-9][a-z0-9-]{0,47}$/.test(id)) return null
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(serverName)) return null
  const clean = {
    id,
    serverName,
    label: typeof server.label === 'string' ? server.label.slice(0, 100) : '',
    transport,
    enabled: server.enabled !== false,
    toolLoading: server.toolLoading === 'on-demand' ? 'on-demand' : 'eager',
    createdAt: typeof server.createdAt === 'number' ? server.createdAt : Date.now(),
    updatedAt: typeof server.updatedAt === 'number' ? server.updatedAt : Date.now(),
  }
  if (transport === 'stdio') {
    clean.command = typeof server.command === 'string' ? server.command.slice(0, 1000) : ''
    clean.args = Array.isArray(server.args) ? server.args.filter(item => typeof item === 'string').map(item => item.slice(0, 4000)).slice(0, 128) : []
    clean.cwd = typeof server.cwd === 'string' ? server.cwd.slice(0, 1000) : ''
    clean.env = stringMap(server.env, 128)
  } else {
    clean.url = typeof server.url === 'string' ? server.url.slice(0, 4000) : ''
    clean.headers = stringMap(server.headers, 64)
  }
  return clean
}

export function stringMap(value, limit = 128) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const out = {}
  let count = 0
  for (const [key, entry] of Object.entries(value)) {
    if (typeof key !== 'string' || key.length === 0 || typeof entry !== 'string') continue
    out[key] = entry
    if (++count >= limit) break
  }
  return out
}

export function featureById(id) {
  return FEATURES.find(feature => feature.id === id)
}

export function getBus() {
  let bus = globalThis[BUS_KEY]
  if (!bus) {
    bus = {
      state: null,
      stateWaiters: [],
      listeners: new Set(),
      catalog: { featureTools: {}, mcpTools: {} },
      mcpStatus: {},
      featureErrors: {},
      runtimeReady: false,
      runtime: null,
    }
    globalThis[BUS_KEY] = bus
  }
  return bus
}

export function publishState(state) {
  const bus = getBus()
  bus.state = state
  for (const resolve of bus.stateWaiters.splice(0)) resolve(state)
  for (const listener of [...bus.listeners]) {
    try { listener({ type: 'state' }) } catch {}
  }
}

export function waitForState() {
  const bus = getBus()
  if (bus.state !== null) return Promise.resolve(bus.state)
  return new Promise(resolve => bus.stateWaiters.push(resolve))
}

export function subscribeBus(listener) {
  const bus = getBus()
  bus.listeners.add(listener)
  return () => { bus.listeners.delete(listener) }
}

export function notifyBus(type) {
  const bus = getBus()
  for (const listener of [...bus.listeners]) {
    try { listener({ type }) } catch {}
  }
}

export function buildMcpClientConfig(server) {
  const config = {
    serverName: server.serverName,
    transport: server.transport,
    expandTemplates: true,
    failOnStartupError: true,
    startupTimeoutMs: 30000,
    toolCallTimeoutMs: 60000,
    closeTimeoutMs: 5000,
    toolLoading: server.toolLoading === 'on-demand' ? 'on-demand' : 'eager',
  }
  if (server.transport === 'stdio') {
    config.command = server.command
    config.args = [...(server.args || [])]
    if (server.cwd) config.cwd = server.cwd
    config.env = { ...(server.env || {}) }
  } else {
    config.url = server.url
    config.headers = { ...(server.headers || {}) }
  }
  return config
}

export function mcpToolPrefix(server) {
  return `mcp__${server.serverName}__`
}

/**
 * The complete allow-list for tool names visible in the life area. It is
 * computed from the live configuration, so a saved switch changes the next
 * tool lookup without rebuilding the preset or restarting an Agent.
 */
export function computeAllowedToolNames(state, catalog = {}) {
  const allowed = new Set(CORE_TOOL_NAMES)
  const disabledFeatures = new Set(state?.disabledFeatures ?? [])
  for (const feature of FEATURES) {
    if (disabledFeatures.has(feature.id)) continue
    for (const toolName of feature.fallbackTools ?? []) allowed.add(toolName)
    for (const toolName of catalog?.featureTools?.[feature.id] ?? []) allowed.add(toolName)
  }
  for (const server of state?.mcpServers ?? []) {
    if (!server.enabled) continue
    for (const toolName of catalog?.mcpTools?.[server.id] ?? []) allowed.add(toolName)
  }
  for (const toolName of state?.extraTools ?? []) allowed.add(toolName)
  const hasPreparedSsh = (state?.sshHosts ?? []).some(handle => {
    const directory = state?.sshHostDirs?.[handle]
    return typeof directory === 'string' && directory.trim() !== ''
  })
  if (hasPreparedSsh) for (const toolName of HOST_SWITCH_TOOL_NAMES) allowed.add(toolName)
  for (const toolName of state?.disabledTools ?? []) allowed.delete(toolName)
  return [...allowed].sort()
}
