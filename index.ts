/**
 * opencode-image-limit
 *
 * OpenCode plugin that caps the number of images sent to a model per request.
 *
 * Why: some providers (notably NVIDIA NIM / integrate.api.nvidia.com) reject a
 * request with HTTP 422 "input rejected by content safety screening" once the
 * payload contains too many images. The limit is *per model*, not global:
 *
 *   thinkingmachines/inkling-2-small  -> max 4 images (5 = 422)
 *   mistralai/mistral-large-4-1t-a52b -> max 8 images (9 = 422)
 *   moonshotai/kimi-k3.1-pro          -> 9+ images accepted
 *
 * OpenCode sends the whole session history on every request, and image reads
 * stay in that history. Once the session accumulates one image too many, every
 * next request (continue *and* compaction) is rejected, and the session is
 * stuck forever because InvalidRequest is not retried.
 *
 * What this plugin does:
 *   - context / compaction / generate hooks: prune the oldest images from the
 *     outgoing request only, replacing them with a text placeholder. The stored
 *     history is never modified, and the newest images (e.g. the screenshot that
 *     was just read) are kept.
 *   - retry / http.response hooks (safety net): if the provider still rejects,
 *     mark the session and retry once with all images stripped, so a session can
 *     never get permanently stuck again.
 *
 * Requires an OpenCode version that exposes the V2 `ctx.session.hook` API
 * (tested on OpenCode 2.4.3).
 */

import { appendFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

type Json = any

const PLUGIN_ID = "image-limit"

/**
 * Verified per-model image limits (2026-12-04, NVIDIA NIM).
 * Override with `options.modelLimits` or the OPENCODE_MAX_IMAGES env var.
 */
const MODEL_MAX_IMAGES: Record<string, number> = {
  "thinkingmachines/inkling-2-small": 4,
  "mistral-large-4": 8,
  "mistralai/mistral-large-4-1t-a52b": 8,
  "kimi-k3.1-pro": 16,
}

/** Fallback per provider when the model is not in the table above. */
const PROVIDER_MAX_IMAGES: Record<string, number> = {
  nvidia: 8,
}

/** Unknown providers are left untouched; the safety net handles surprises. */
const DEFAULT_MAX_IMAGES = Number.POSITIVE_INFINITY

const SAFETY_PATTERN =
  /content safety screening|at most \d+ image|image\(s\) may be provided|too many images|image limit/i

/** Sessions that must send no images on their next attempt (safety net). */
const stripAllSessions = new Set<string>()

/** Plugin options from opencode.json (`plugins[].options`). */
let options: Json = {}

function envLimit(): number | undefined {
  const raw = process.env.OPENCODE_MAX_IMAGES
  if (!raw) return undefined
  const value = Number(raw)
  return Number.isFinite(value) && value >= 0 ? value : undefined
}

function table(value: Json): Record<string, number> {
  return value && typeof value === "object" ? value : {}
}

function limitFor(model?: { providerID?: string; id?: string }): number {
  const override = envLimit()
  if (override !== undefined) return override

  const modelLimits = { ...MODEL_MAX_IMAGES, ...table(options.modelLimits) }
  const providerLimits = { ...PROVIDER_MAX_IMAGES, ...table(options.providerLimits) }

  const id = model?.id
  if (id && typeof modelLimits[id] === "number") return modelLimits[id]

  const provider = model?.providerID
  if (provider && typeof providerLimits[provider] === "number") return providerLimits[provider]

  if (typeof options.maxImages === "number" && options.maxImages >= 0) return options.maxImages
  return DEFAULT_MAX_IMAGES
}

function debugEnabled(): boolean {
  return options.debug === true || process.env.OPENCODE_IMAGE_LIMIT_DEBUG === "1"
}

function writeDebug(record: Json) {
  if (!debugEnabled()) return
  try {
    const file =
      typeof options.debugFile === "string"
        ? options.debugFile
        : join(tmpdir(), "opencode-image-limit.jsonl")
    appendFileSync(file, JSON.stringify(record) + "\n")
  } catch {
    // Diagnostics must never break a request.
  }
}

function isImageElement(node: Json): boolean {
  if (!node || typeof node !== "object") return false
  const type = typeof node.type === "string" ? node.type : ""
  const mime =
    typeof node.mime === "string"
      ? node.mime
      : typeof node.mediaType === "string"
        ? node.mediaType
        : typeof node.mimeType === "string"
          ? node.mimeType
          : ""
  const uri = typeof node.uri === "string" ? node.uri : ""
  const url = typeof node.url === "string" ? node.url : ""
  const inner =
    node.image_url && typeof node.image_url === "object" && typeof node.image_url.url === "string"
      ? node.image_url.url
      : ""

  if (type === "image" || type === "image_url") return true
  if (mime.startsWith("image/")) return true
  if (uri.startsWith("data:image/")) return true
  if (url.startsWith("data:image/")) return true
  if (inner.startsWith("data:image/")) return true
  return false
}

function labelOf(node: Json): string {
  const raw =
    (typeof node?.filename === "string" && node.filename) ||
    (typeof node?.name === "string" && node.name) ||
    (typeof node?.path === "string" && node.path) ||
    (typeof node?.uri === "string" && node.uri) ||
    (typeof node?.url === "string" && node.url) ||
    (typeof node?.image_url?.url === "string" && node.image_url.url) ||
    "image"
  const parts = String(raw).split(/[\\/]/)
  return parts[parts.length - 1] || "image"
}

type Slot = {
  path: string
  label: string
  /** "attachment" = user file (removed from the files list), "part" = tool result etc. */
  kind: "attachment" | "part"
  container?: Json[]
  index?: number
  owner?: Json
}

function placeholder(label: string, cap: number): Json {
  return {
    type: "text",
    text:
      `[image omitted: ${label}] ` +
      `(older image trimmed by the image-limit OpenCode plugin so the request stays ` +
      `within the provider's ${cap}-image limit and is not rejected)`,
  }
}

/**
 * Collect every image that will be sent to the provider, oldest first.
 * Supports the payload shapes OpenCode uses:
 *   - stored assistant: { content: [{ type: "tool", result: { value: [{ type: "file", uri }] } }] }
 *   - stored user:      { files: [{ mime, url }] }
 *   - provider format:  { content: [{ type: "image_url", image_url: { url } }] }
 */
function collectSlots(messages: Json): Slot[] {
  const slots: Slot[] = []
  if (!Array.isArray(messages)) return slots

  const visitArray = (arr: Json, path: string) => {
    for (let i = 0; i < arr.length; i++) {
      const el = arr[i]
      const here = `${path}[${i}]`
      if (isImageElement(el)) {
        slots.push({ path: here, label: labelOf(el), kind: "part", container: arr, index: i })
        continue
      }
      if (!el || typeof el !== "object") continue
      // User attachments live in a `files` array; splice them out cleanly.
      if (Array.isArray(el.files)) {
        for (let j = 0; j < el.files.length; j++) {
          const file = el.files[j]
          if (!isImageElement(file)) continue
          slots.push({
            path: `${here}.files[${j}]`,
            label: labelOf(file),
            kind: "attachment",
            container: el.files,
            index: j,
            owner: el,
          })
        }
      }
      for (const key of Object.keys(el)) {
        const value = el[key]
        if (Array.isArray(value)) visitArray(value, `${here}.${key}`)
        else if (value && typeof value === "object") visitObject(value, `${here}.${key}`)
      }
    }
  }

  const visitObject = (obj: Json, path: string) => {
    for (const key of Object.keys(obj)) {
      const value = obj[key]
      if (Array.isArray(value)) visitArray(value, `${path}.${key}`)
      else if (value && typeof value === "object") visitObject(value, `${path}.${key}`)
    }
  }

  visitArray(messages, "messages")
  return slots
}

type PruneResult = {
  removed: number
  total: number
  kept: number
  cap: number
  paths: string[]
}

/**
 * Drop the oldest images until the request carries at most `cap` of them.
 * Image parts become text, user attachments are removed from `files` and the
 * owning message text gets a note.
 */
function prune(messages: Json, cap: number): PruneResult {
  const slots = collectSlots(messages)
  const total = slots.length
  const result: PruneResult = { removed: 0, total, kept: total, cap, paths: [] }
  if (total === 0 || cap >= total) return result

  const doomed = slots.slice(0, total - Math.max(0, cap))

  const removals = new Map<Json[], Set<number>>()
  const notes = new Map<Json, string[]>()

  for (const slot of doomed) {
    result.removed++
    result.paths.push(slot.path)
    if (slot.kind === "part" && slot.container && slot.index !== undefined) {
      slot.container[slot.index] = placeholder(slot.label, cap)
    } else if (slot.container && slot.index !== undefined) {
      const set = removals.get(slot.container) ?? new Set<number>()
      set.add(slot.index)
      removals.set(slot.container, set)
      if (slot.owner) {
        const list = notes.get(slot.owner) ?? []
        list.push(slot.label)
        notes.set(slot.owner, list)
      }
    }
  }

  for (const [arr, dropped] of removals) {
    const kept = arr.filter((_, index) => !dropped.has(index))
    arr.splice(0, arr.length, ...kept)
  }

  for (const [owner, labels] of notes) {
    if (typeof owner.text === "string") {
      owner.text +=
        `\n\n[image omitted: ${labels.join(", ")}] ` +
        `(trimmed by the image-limit OpenCode plugin so the request stays within ` +
        `the provider's ${cap}-image limit)`
    }
  }

  result.kept = total - result.removed
  return result
}

export default {
  id: PLUGIN_ID,
  async setup(ctx: Json) {
    if (ctx?.options && typeof ctx.options === "object") options = ctx.options

    const session = ctx?.session
    if (!session || typeof session.hook !== "function") {
      console.warn(`[${PLUGIN_ID}] ctx.session.hook is not available; plugin disabled`)
      return
    }

    const handleRequest = (kind: string, event: Json) => {
      try {
        const messages = event?.messages
        if (!Array.isArray(messages)) return

        const sessionID = String(event?.sessionID ?? "")
        const model = event?.model
        const cap = limitFor(model)
        const forceStrip = sessionID ? stripAllSessions.has(sessionID) : false
        const effectiveCap = forceStrip ? 0 : cap
        const result = prune(messages, effectiveCap)

        writeDebug({
          at: new Date().toISOString(),
          kind,
          sessionID,
          model,
          cap: Number.isFinite(cap) ? cap : "unlimited",
          forceStrip,
          messageCount: messages.length,
          images: result.total,
          removed: result.removed,
          removedPaths: result.paths,
        })

        if (result.removed > 0) {
          console.log(
            `[${PLUGIN_ID}] ${kind}: trimmed ${result.removed} image(s) ` +
              `(total ${result.total} -> ${result.kept}, cap ${effectiveCap})`,
          )
        }
      } catch (error) {
        console.error(`[${PLUGIN_ID}] failed to prune images on ${kind} hook:`, error)
      }
    }

    for (const kind of ["context", "compaction", "generate"] as const) {
      try {
        await session.hook(kind, (event: Json) => handleRequest(kind, event))
        console.log(`[${PLUGIN_ID}] hook "${kind}" registered`)
      } catch (error) {
        console.error(`[${PLUGIN_ID}] failed to register "${kind}" hook:`, error)
      }
    }

    // Safety net: turn a terminal content-safety rejection into one retry with
    // no images, and remember the session until a request succeeds.
    try {
      await session.hook("retry", (event: Json) => {
        const message = String(event?.error?.message ?? "")
        if (!SAFETY_PATTERN.test(message)) return

        const sessionID = String(event?.sessionID ?? "")
        if (sessionID) stripAllSessions.add(sessionID)

        const attempt = Number(event?.attempt ?? 1)
        if (attempt <= 3) {
          event.decision = { retry: true, delay: 0 }
          console.log(`[${PLUGIN_ID}] provider rejected the request (content safety); retrying without images`)
        } else {
          event.decision = { retry: false }
        }
      })
      console.log(`[${PLUGIN_ID}] hook "retry" registered`)
    } catch (error) {
      console.error(`[${PLUGIN_ID}] failed to register "retry" hook:`, error)
    }

    try {
      await session.hook("http.response", async (event: Json) => {
        const response = event?.response
        if (!response) return

        const status = typeof response.status === "number" ? response.status : 0
        const sessionID = String(event?.sessionID ?? "")

        if (status < 400) {
          // A successful request means the "strip images" mode is no longer needed.
          if (sessionID) stripAllSessions.delete(sessionID)
          return
        }

        try {
          const body = await response.clone().text()
          if (!SAFETY_PATTERN.test(body)) return
          if (sessionID) stripAllSessions.add(sessionID)
          console.log(`[${PLUGIN_ID}] HTTP ${status} looks like a content-safety rejection; flagging session`)
        } catch {
          // ignore unreadable bodies
        }
      })
    } catch (error) {
      console.error(`[${PLUGIN_ID}] failed to register "http.response" hook:`, error)
    }
  },
}
