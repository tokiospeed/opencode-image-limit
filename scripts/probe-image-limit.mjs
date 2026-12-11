#!/usr/bin/env node
/**
 * probe-image-limit.mjs
 *
 * Finds how many images a provider/model accepts in a single request, by
 * sending the same prompt with 1, 2, 3, ... images until the API rejects it.
 *
 * Built for NVIDIA NIM, where too many images produce:
 *   422 {"error":{"message":"input rejected by content safety screening"}}
 *
 * Usage:
 *   NVIDIA_API_KEY=nvapi-... node scripts/probe-image-limit.mjs \
 *     --model thinkingmachines/inkling-2-small
 *
 *   NVIDIA_API_KEY=nvapi-... node scripts/probe-image-limit.mjs \
 *     --model mistralai/mistral-large-4-1t-a52b \
 *     --image ./shot-1.png --image ./shot-2.png
 *
 * Options:
 *   --model <id>       (required) provider model id, e.g. thinkingmachines/inkling-2-small
 *   --base-url <url>   default https://integrate.api.nvidia.com/v1
 *   --key <key>        API key (otherwise NVIDIA_API_KEY env var)
 *   --image <path>     image to send; repeat the flag for more (default: embedded PNG)
 *   --max <n>          highest image count to test (default 12)
 *   --timeout <sec>    per-request timeout (default 120)
 *   --keep-going       keep testing after the first rejection
 *
 * Exit codes: 0 = limit found, 1 = usage/config error, 2 = probe error.
 */

import { readFileSync } from "node:fs"
import { basename, extname } from "node:path"

// A valid 64x64 solid PNG so the probe needs no input files.
const FALLBACK_IMAGE =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAEAAAABACAIAAAAlC+aJAAAAS0lEQVR42u3PMQ0AAAwDoEqv9ErYvQQckD4XAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAYHLAB8+AWnmfUycAAAAAElFTkSuQmCC"

function usage(exitCode = 1) {
  console.error(
    [
      "Usage: NVIDIA_API_KEY=... node scripts/probe-image-limit.mjs --model <id> [options]",
      "",
      "  --model <id>       provider model id (required)",
      "  --base-url <url>   default https://integrate.api.nvidia.com/v1",
      "  --key <key>        API key (or set NVIDIA_API_KEY)",
      "  --image <path>     image file to send; repeat for more (default: embedded PNG)",
      "  --max <n>          highest image count to test (default 12)",
      "  --timeout <sec>    per-request timeout (default 120)",
      "  --keep-going       keep testing after the first rejection",
      "",
      "Example:",
      "  NVIDIA_API_KEY=nvapi-... node scripts/probe-image-limit.mjs \\",
      "    --model thinkingmachines/inkling-2-small",
    ].join("\n"),
  )
  process.exit(exitCode)
}

const opts = {
  baseUrl: "https://integrate.api.nvidia.com/v1",
  images: [],
  max: 12,
  timeout: 120,
  keepGoing: false,
  prompt: "Describe these images in one short sentence.",
}

const argv = process.argv.slice(2)
for (let i = 0; i < argv.length; i++) {
  const arg = argv[i]
  const next = () => {
    const value = argv[++i]
    if (value === undefined) usage()
    return value
  }
  if (arg === "--model") opts.model = next()
  else if (arg === "--base-url") opts.baseUrl = next()
  else if (arg === "--key") opts.key = next()
  else if (arg === "--image") opts.images.push(next())
  else if (arg === "--max") opts.max = Number(next())
  else if (arg === "--timeout") opts.timeout = Number(next())
  else if (arg === "--prompt") opts.prompt = next()
  else if (arg === "--keep-going") opts.keepGoing = true
  else if (arg === "-h" || arg === "--help") usage(0)
  else {
    console.error(`Unknown argument: ${arg}`)
    usage()
  }
}

const key = opts.key || process.env.NVIDIA_API_KEY
if (!key) {
  console.error("Missing API key: set NVIDIA_API_KEY or pass --key")
  usage()
}
if (!opts.model) {
  console.error("Missing --model")
  usage()
}
if (!Number.isFinite(opts.max) || opts.max < 1) {
  console.error("--max must be a positive number")
  usage()
}

const MIME = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif" }

function toDataUri(path) {
  const buffer = readFileSync(path)
  const mime = MIME[extname(path).toLowerCase()] || "application/octet-stream"
  return `data:${mime};base64,${buffer.toString("base64")}`
}

const images = opts.images.length > 0 ? opts.images.map(toDataUri) : [FALLBACK_IMAGE]
if (opts.images.length > 0) {
  console.log(`Using ${images.length} real image(s): ${opts.images.map((p) => basename(p)).join(", ")}`)
} else {
  console.log("Using an embedded 64x64 PNG (pass --image to probe with real screenshots)")
}

const url = `${opts.baseUrl.replace(/\/$/, "")}/chat/completions`

async function attempt(count) {
  const content = [{ type: "text", text: opts.prompt }]
  for (let i = 0; i < count; i++) {
    content.push({ type: "image_url", image_url: { url: images[i % images.length] } })
  }
  const body = {
    model: opts.model,
    messages: [{ role: "user", content }],
    max_tokens: 8,
    stream: false,
  }

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), opts.timeout * 1000)
  try {
    const response = await fetch(url, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    })
    const text = await response.text()
    return { status: response.status, text }
  } finally {
    clearTimeout(timer)
  }
}

function describe(status, text) {
  try {
    const data = JSON.parse(text)
    return data?.error?.message || data?.message || data?.detail || text.slice(0, 200)
  } catch {
    return text.slice(0, 200)
  }
}

console.log(`model: ${opts.model}`)
console.log(`endpoint: ${url}\n`)

let maxAccepted = 0
let rejected = false

for (let count = 1; count <= opts.max; count++) {
  let result
  try {
    result = await attempt(count)
  } catch (error) {
    console.error(`n=${count}: request failed -> ${error?.message || error}`)
    process.exit(2)
  }

  // 5xx = provider trouble (e.g. "content safety screening is temporarily
  // unavailable"), not an image-count limit. Retry with backoff, then abort.
  for (let retry = 0; result.status >= 500 && retry < 3; retry++) {
    console.log(`n=${count}: ${result.status} transient provider error, retrying in ${3 * (retry + 1)}s...`)
    await new Promise((resolve) => setTimeout(resolve, 3000 * (retry + 1)))
    try {
      result = await attempt(count)
    } catch (error) {
      console.error(`n=${count}: request failed -> ${error?.message || error}`)
      process.exit(2)
    }
  }

  if (result.status >= 500) {
    console.error(`n=${count}: ${result.status} provider unavailable -> ${describe(result.status, result.text)}`)
    console.error("Probe inconclusive: the provider is having a temporary problem, try again later.")
    process.exit(2)
  }

  if (result.status >= 200 && result.status < 300) {
    maxAccepted = count
    console.log(`n=${count}: ${result.status} OK`)
    continue
  }

  const message = describe(result.status, result.text)
  console.log(`n=${count}: ${result.status} REJECTED -> ${message}`)

  if (result.status === 422 || /content safety|at most \d+ image|image\(s\)/i.test(message)) {
    rejected = true
    if (!opts.keepGoing) break
  }
}

console.log("")
if (rejected) {
  console.log(`result: max accepted = ${maxAccepted} image(s) per request`)
  console.log(`        set "modelLimits": { "${opts.model}": ${maxAccepted} } in the plugin options`)
} else {
  console.log(`result: no image-count rejection up to ${opts.max} image(s); raise --max to keep probing`)
}
