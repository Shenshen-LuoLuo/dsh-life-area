/**
 * Life-area-only DeepSeek routes.
 *
 * The host's registered `deepseek-official` and `deepseek-account` routes keep
 * their own credentials and settings. Life-area conversations can instead use
 * these two routes: one for ordinary chat and one for compaction summaries.
 * Each route reads its own DSH credential record on every request.
 */
import path from 'node:path'
import { existsSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import {
  CHAT_ROUTE,
  COMPACT_ROUTE,
  CHAT_KEY_REF,
  COMPACT_KEY_REF,
  COMPACT_MODEL,
  DEFAULT_CONTEXT_WINDOW,
  DEFAULT_MAX_TOKENS,
} from './shared.js'

const COMPACT_MAX_TOKENS = 65536
// A per-request marker carried in the request options until the DeepSeek
// request extension removes it. Auto reasoning never sends this to the API.
const AUTO_REASONING_MARKER = '__DSH_LIFE_AREA_AUTO_REASONING_7C1F0A9E__'

function locatePackages() {
  const candidates = []
  if (process.resourcesPath) {
    candidates.push(path.join(process.resourcesPath, 'app.asar', 'dsh', 'node_modules', '@deepseek-ai'))
  }
  if (process.env.DSH_INSTALL_DIR) candidates.push(path.dirname(process.env.DSH_INSTALL_DIR))
  return candidates.find(candidate => existsSync(path.join(candidate, 'dsh-llm-deepseek', 'lib', 'index.js'))) ?? null
}

async function importInstalled(packagesDir, packageName) {
  const target = path.join(packagesDir, ...packageName.split('/'), 'lib', 'index.js')
  return await import(pathToFileURL(target).href)
}

function chatModels(contextWindow, maxTokens) {
  return [
    {
      id: 'deepseek-flash',
      name: 'DeepSeek-V4.1-Flash',
      contextWindow,
      maxTokens,
      systemPromptUpdate: 'in-history',
      toolUpdate: 'addition-only',
      inputModalities: ['text', 'image'],
    },
    {
      id: 'deepseek-v4-pro',
      name: 'DeepSeek-V4-Pro',
      contextWindow,
      maxTokens,
      inputModalities: ['text'],
    },
  ]
}

function compactModels() {
  return [
    {
      id: COMPACT_MODEL,
      name: 'DeepSeek-V4.1-Flash',
      contextWindow: DEFAULT_CONTEXT_WINDOW,
      maxTokens: COMPACT_MAX_TOKENS,
      systemPromptUpdate: 'in-history',
      toolUpdate: 'addition-only',
      inputModalities: ['text', 'image'],
    },
  ]
}

function accountCredential(credential, LlmError) {
  if (!credential) return undefined
  return {
    ...credential,
    onRequestError: async error => {
      if (credential.revoked?.aborted === true) {
        return new LlmError('The DeepSeek account signed out before this life-area request finished.', 'ACCOUNT_SIGN_IN_REQUIRED', { cause: error })
      }
      if (!(error instanceof LlmError)) return error
      if (error.code === 'QUOTA') {
        return new LlmError(error.message, 'ACCOUNT_QUOTA', { ...error.failure, cause: error })
      }
      if (error.failure?.status !== 401) return error
      const rejected = new LlmError('The DeepSeek account token was rejected during this life-area request.', 'ACCOUNT_TOKEN_INVALID', {
        ...error.failure,
        cause: error,
      })
      await credential.reject?.()
      return rejected
    },
  }
}

/**
 * Register the two life-area-only routes and the life-scoped top_p extension.
 *
 * @param {import('@deepseek-ai/cordis').Context} ctx
 * @param {{ getState: () => object, getDefaultProvider: () => string | undefined, isLifeSession: (id: string) => boolean, getTopP: () => number | null, packagesDir?: string | null }} options
 */
export async function registerLifeModelProviders(ctx, options) {
  if (!ctx.get('llm') || !ctx.get('deepseekAuth')) {
    throw new Error('DSH 的模型或 DeepSeek 鉴权服务不可用。')
  }
  const packagesDir = options.packagesDir || locatePackages()
  if (!packagesDir) throw new Error('找不到 DSH 的 DeepSeek 适配器。')
  const deepSeek = await importInstalled(packagesDir, 'dsh-llm-deepseek')
  const llm = await importInstalled(packagesDir, 'dsh-llm')
  const launch = await importInstalled(packagesDir, 'dsh-launch-environment')
  const { LlmError } = llm
  const environment = launch.launchEnvironmentOf(ctx)
  const anonymous = await importInstalled(packagesDir, 'dsh-anonymous-user-id')

  const chatOptions = () => {
    const state = options.getState()
    const contextWindow = state.chatContextWindow ?? DEFAULT_CONTEXT_WINDOW
    const maxTokens = state.chatMaxTokens ?? DEFAULT_MAX_TOKENS
    return deepSeek.resolveAdapterOptions({
      models: chatModels(contextWindow, maxTokens),
      maxTokens,
      defaultContextWindow: contextWindow,
      thinking: 'enabled',
    }, environment)
  }

  const compactOptions = () => deepSeek.resolveAdapterOptions({
    models: compactModels(),
    maxTokens: COMPACT_MAX_TOKENS,
    defaultContextWindow: DEFAULT_CONTEXT_WINDOW,
    thinking: 'enabled',
  }, environment)

  const authorizeApiKey = async (connection, endpoint, reference) => {
    try {
      return await ctx.deepseekAuth.authorize({
        consumer: 'dsh-life-area',
        accepts: ['api-key'],
        billing: 'api-key',
        destination: { url: endpoint },
        ...(reference
          ? {
              connections: {
                'api-key': {
                  baseURL: connection.baseURL,
                  reference,
                  owner: 'dsh-life-area',
                },
              },
            }
          : {}),
        apiKeyHeaders: ['x-api-key'],
      })
    } catch (error) {
      if (error?.code === 'INVALID_CREDENTIAL') {
        throw new LlmError(error.message, 'INVALID_CREDENTIAL', { cause: error })
      }
      throw error
    }
  }

  const resolveAuth = async (kind, connection, endpoint) => {
    const reference = kind === 'chat' ? CHAT_KEY_REF : COMPACT_KEY_REF
    // A life-area key wins for this route. When it is absent, keep the
    // caller's existing DSH DeepSeek authentication path.
    const own = await authorizeApiKey(connection, endpoint, reference)
    if (own) return own
    const provider = options.getDefaultProvider?.()
    if (provider === 'deepseek-account') {
      const credential = await ctx.deepseekAuth.authorize({
        consumer: 'dsh-life-area',
        accepts: ['account'],
        billing: 'account',
        destination: { url: endpoint },
      })
      return accountCredential(credential, LlmError)
    }
    return await authorizeApiKey(connection, endpoint, null)
  }

  const makeDependencies = kind => ({
    providerName: kind === 'chat'
      ? '生活区 · DeepSeek API（对话）'
      : '生活区 · DeepSeek API（压缩）',
    options: kind === 'chat' ? chatOptions : compactOptions,
    resolveAuth: (connection, endpoint) => resolveAuth(kind, connection, endpoint),
    missingCredential: () => new LlmError(
      kind === 'chat'
        ? '生活区对话连接还没有可用的 DeepSeek API 密钥。请在生活区“模型”页填写对话 API 密钥，或确认系统默认 DeepSeek 凭据可用。'
        : '生活区压缩连接还没有可用的 DeepSeek API 密钥。请在生活区“模型”页填写压缩 API 密钥，或确认系统默认 DeepSeek 凭据可用。',
      'MISSING_CREDENTIAL',
    ),
    ...(kind === 'chat'
      ? {
          // Keep the life-area routes usable when selected programmatically,
          // while making the chat route legible in DSH's model picker.
          discoverModels: async provider => chatOptions().models.map(model => deepSeek.catalogModelInfo(provider, model)),
        }
      : {}),
  })

  const extensions = ctx.get('deepseekLlmApiExtensions')
  let disposeTopP = null
  if (extensions && typeof extensions.register === 'function') {
    try {
      disposeTopP = extensions.register('top_p', {
        prepare(request) {
          // Ordinary conversation calls omit purpose. Keep these tuning
          // changes away from compaction, title generation and other
          // auxiliary requests.
          if (request?.purpose !== undefined) return undefined
          if (!request?.sessionId || !options.isLifeSession(String(request.sessionId))) return undefined
          // DeepSeek automatic-thinking semantics: keep thinking enabled but do not
          // send an explicit effort. The shared DeepSeek adapter always
          // serializes output_config for enabled thinking, so remove that one
          // field for an auto-marked request on this life-area route only.
          if (
            request.body
            && typeof request.body === 'object'
            && Array.isArray(request.body.stop_sequences)
            && request.body.stop_sequences.includes(AUTO_REASONING_MARKER)
          ) {
            const stops = request.body.stop_sequences.filter(stop => stop !== AUTO_REASONING_MARKER)
            if (stops.length === 0) delete request.body.stop_sequences
            else request.body.stop_sequences = stops
            if (request.body.thinking?.type === 'enabled') delete request.body.output_config
          }
          const value = options.getTopP()
          if (value === null || value === undefined) return undefined
          // Do not collide with a base field if a future DSH adapter supports
          // top_p itself. In that case the adapter's own value remains in use.
          if (request.body && Object.hasOwn(request.body, 'top_p')) return undefined
          return { value }
        },
      })
    } catch (error) {
      ctx.logger?.warn?.(`life-area: top P could not be registered: ${error instanceof Error ? error.message : String(error)}`)
    }
  } else {
    ctx.logger?.warn?.('life-area: DSH DeepSeek request extensions are unavailable; top P and automatic reasoning cannot be applied.')
  }
  const autoSupported = Boolean(disposeTopP)

  const withAutoEffort = info => {
    if (!autoSupported || !info?.reasoning || !Array.isArray(info.reasoning.efforts)) return info
    if (info.reasoning.efforts.some(effort => effort.id === 'auto')) return info
    const efforts = [...info.reasoning.efforts]
    const offAt = efforts.findIndex(effort => effort.id === 'off')
    efforts.splice(offAt >= 0 ? offAt + 1 : 0, 0, {
      id: 'auto',
      name: 'Auto',
      description: 'Let the model/provider choose how much thinking to spend.',
    })
    return { ...info, reasoning: { ...info.reasoning, efforts } }
  }

  const dispatch = (invoke, callOptions) => {
    if (callOptions.reasoningEffort !== 'auto') return invoke(callOptions)
    const markerAllowed = callOptions.purpose === undefined
    return invoke({
      ...callOptions,
      reasoningEffort: 'high',
      ...(markerAllowed ? { stop: [...(Array.isArray(callOptions.stop) ? callOptions.stop : []), AUTO_REASONING_MARKER] } : {}),
    })
  }

  // DSH's DeepSeek adapter supports a finite effort list. Subclass it only for
  // the life-area chat route so the picker can expose Auto and Off while the
          // on-wire body still follows the automatic-thinking convention.
  class LifeChatAdapter extends deepSeek.DeepSeekAdapter {
    async resolveModel(provider, model, signal) {
      return withAutoEffort(await super.resolveModel(provider, model, signal))
    }

    async prepareCall(provider, model, signal) {
      const prepared = await super.prepareCall(provider, model, signal)
      return {
        model: withAutoEffort(prepared.model),
        stream: callOptions => dispatch(prepared.stream, callOptions),
      }
    }

    stream(callOptions) {
      return dispatch(options => super.stream(options), callOptions)
    }
  }

  let anonymousUserId
  const chatDependencies = {
    ...makeDependencies('chat'),
    resolveUserId: () => anonymousUserId ??= anonymous.getOrCreateAnonymousUserId(),
    resolveAttachments: () => ctx.get('attachments'),
    resolveImageAccess: (attachments, ref) => llm.resolveImageAttachmentAccess(
      attachments,
      hostPath => ctx.get('fs')?.processPathFromHostPath(hostPath),
      ref,
    ),
    prepareExtensions: request => ctx.get('deepseekLlmApiExtensions')?.prepare(request) ?? Promise.resolve({
      fields: {},
      accept: () => Promise.resolve(),
    }),
    resolveHeaders: request => ctx.get('deepseekLlmApiExtensions')?.headers(request) ?? {},
  }

  let chatRegistration = null
  try {
    // A unique provider id per route is required: DSH adapter routes are
    // global, while the persisted model selection keeps the life-area routing
    // isolated.
    chatRegistration = ctx.llm.registerAdapter([CHAT_ROUTE], new LifeChatAdapter(chatDependencies))
    deepSeek.registerDeepSeekProvider(ctx, COMPACT_ROUTE, makeDependencies('compact'))
  } catch (error) {
    try { chatRegistration?.() } catch {}
    try { disposeTopP?.() } catch {}
    throw error
  }

  return {
    autoSupported,
    dispose() {
      try { chatRegistration?.() } catch {}
      try { disposeTopP?.() } catch {}
    },
  }
}
