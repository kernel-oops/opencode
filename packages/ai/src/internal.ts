import { internal } from "./api-internal.js"
import { AnthropicMessages } from "./protocols/anthropic-messages.js"
import { backoff, httpFailure, withBackoff } from "./route/executor.js"
import type { LanguageModel } from "./schema/index.js"

export { Api } from "./api.js"
export { Auth } from "./route/auth.js"
export { ProviderShared } from "./protocols/shared.js"
export { WebSocketTransport } from "./route/transport/index.js"
export type {
  ChannelCheckpoint,
  ChannelObservation,
  WebSocketChannelExchange,
  WebSocketChannelExecution,
  WebSocketChannelExecutor,
  WebSocketConnection,
  WebSocketConnector,
} from "./route/transport/index.js"

/** HTTP failure classification for the AI SDK bridge. */
export const RequestExecutor = { httpFailure, backoff, withBackoff }

/** Compare prepared routes without exposing the private API record or its authentication. */
export const languageBinding = (view: LanguageModel["api"]) => {
  const api = internal(view)
  const messages = AnthropicMessages.api
  return {
    name: api.name,
    protocol: api.protocol.id,
    baseURL: api.baseURL,
    metadataKey: api.metadataKey,
    query: api.query,
    path: api.path,
    transport: api.transport,
    nativeMessages:
      api.protocol === messages.protocol && api.transport === messages.transport && api.path === messages.path,
  }
}
