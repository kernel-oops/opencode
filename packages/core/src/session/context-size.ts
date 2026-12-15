import type { ContentPart, LLMRequest, Media, Message, ToolEntry } from "@opencode/ai/effect"
import type { Model } from "@opencode/schema/model"
import { Token } from "../util/token.js"

export const RESERVE_MIN = 16_000
export const RESERVE_SHARE = 0.15

/** Existing automatic-compaction safe input ceiling, including its reply reserve. */
export const calculateCeiling = (limit: Model.Info["limit"], buffer: number | string | undefined) => {
  const input = limit.input ?? 0
  const window = input > 0 ? (limit.context > 0 ? Math.min(input, limit.context) : input) : limit.context
  if (window <= 0) return Number.POSITIVE_INFINITY
  const tokens = typeof buffer === "string" ? Math.round((window * Number.parseFloat(buffer)) / 100) : buffer
  if (tokens !== undefined && tokens < window) return window - tokens
  return window - Math.max(Math.floor(window * RESERVE_SHARE), window >= 2 * RESERVE_MIN ? RESERVE_MIN : 0)
}

const IMAGE_TOKEN_ESTIMATE = 1_500
const PDF_TOKEN_ESTIMATE = 2_000
// Gemini spends about 300 tokens a second on video and 32 on audio. A 1 Mbit/s video is about 167 KB of base64 a
// second, and 128 kbit/s audio about 21 KB, so each token is about 500 or 650 base64 characters. Uncompressed audio
// estimates high, which only compacts early; a request past the window fails.
const VIDEO_BASE64_PER_TOKEN = 500
const AUDIO_BASE64_PER_TOKEN = 650
export const mediaBytes = (media: Media.Asset) => {
  if (media.source.type === "base64") return media.source.data.length
  if (media.source.type === "bytes") return Math.ceil(media.source.data.byteLength / 3) * 4
  return 0
}

export const estimateRequest = (request: Pick<LLMRequest, "system" | "tools" | "messages">) =>
  request.system.reduce((sum, part) => sum + Token.estimate(part.text), 0) +
  request.tools.reduce((sum, tool) => sum + estimateTool(tool), 0) +
  request.messages.reduce((sum, message) => sum + estimateMessage(message), 0)

/** Only what providers receive; `metadata` and `native` stay local. */
const estimateTool = (tool: ToolEntry): number => {
  if (tool.type === "tool") return Token.estimate(tool.name + tool.description + JSON.stringify(tool.inputSchema))
  return (
    Token.estimate(tool.name + (tool.description ?? "")) +
    tool.tools.reduce((sum, entry) => sum + estimateTool(entry), 0)
  )
}

export const estimateMessage = (message: Message) => message.content.reduce((sum, part) => sum + estimatePart(part), 0)

export const estimatePart = (part: ContentPart): number => {
  // An encrypted native compaction has no locally measurable size.
  if (part.type === "compaction") return Token.estimate(part.text ?? "")
  if (part.type === "effort") return 0
  if (part.type === "text" || part.type === "reasoning") return Token.estimate(part.text)
  if (part.type === "media") return estimateMedia(part.media.mediaType, mediaBytes(part.media))
  if (part.type === "tool-call") return Token.estimate(part.name + (JSON.stringify(part.input) ?? ""))

  if (part.result.type === "content")
    return part.result.value.reduce(
      (sum, content) =>
        sum +
        (content.type === "text" ? Token.estimate(content.text) : estimateMedia(content.mime, content.uri.length)),
      0,
    )
  const value = part.result.value
  return Token.estimate(typeof value === "string" ? value : (JSON.stringify(value) ?? ""))
}

// Audio and video are counted by their size; a video costs at least what one frame, an image, does.
export const estimateMedia = (mime: string, base64Length: number) => {
  const type = mime.toLowerCase()
  if (type.startsWith("image/")) return IMAGE_TOKEN_ESTIMATE
  if (type === "application/pdf") return PDF_TOKEN_ESTIMATE
  if (type.startsWith("video/")) return Math.max(IMAGE_TOKEN_ESTIMATE, Math.ceil(base64Length / VIDEO_BASE64_PER_TOKEN))
  if (type.startsWith("audio/")) return Math.ceil(base64Length / AUDIO_BASE64_PER_TOKEN)
  return 0
}
