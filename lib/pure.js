// dsh-plugin-fallback-continue — pure, dependency-free helpers.
//
// Extracted so unit tests can exercise the state-machine math without pulling
// in the heavy runtime deps (@deepseek-ai/dsh-typert-protocol, schemastery).

export const DEFAULTS = {
  enabled: false,
  continueText: '繼續',
  retryIntervalsMinutes: [5, 10, 15, 30, 60, 60, 60, 60],
  capEnabled: true,
  capHours: 24,
  // Rate-limit cooldown: the fixed interval used after a 429 instead of
  // stopping outright — keeps requests sparse so the provider can cool down.
  cooldownMinutes: 720,
}

/**
 * Producer-owned message-source kind this plugin stamps on every message it
 * injects (the 「繼續」 retry and the durable notices).
 *
 * Session format v4 (DSH 0.2+) requires each message `source` to name its
 * producer in `kind`; the v3 wrapper `{ kind: 'plugin', plugin }` is retired
 * and the v4 codec refuses it on BOTH write and read, failing the whole
 * session log. The released v3→v4 migration rewrites a third-party plugin's
 * old wrapper into exactly `plugin:<package>`, so new messages are written
 * directly in that shape.
 */
export const PLUGIN_SOURCE_KIND = 'plugin:dsh-plugin-fallback-continue'

/**
 * Bound one durable notice summary, mirroring DSH's own
 * `boundContextSummary`: a `notice`-form source commits a one-line account of
 * at most CONTEXT_SUMMARY_MAX_CHARS (120) characters to the log — ellipsized
 * past that — while the message content keeps the full text.
 */
export function boundNoticeSummary(text) {
  const s = typeof text === 'string' ? text : String(text)
  return s.length <= 120 ? s : s.slice(0, 119) + '…'
}

/**
 * Explain, in the session transcript, why the unattended loop stopped:
 * the elapsed time since the first failure exceeded the configured cap.
 * Kept in the pure module so the session-visible wording is testable and
 * consistent across host/client revisions.
 */
export function capStopText(capHours) {
  const h = Number(capHours)
  const hLabel = Number.isFinite(h) && h > 0 ? String(h) : '24'
  return '⛔ 自動繼續已停止：自第一次失敗起已超過上限（' + hLabel + ' 小時），此會話將不再自動送出「繼續」。若任務尚未完成，請手動送出訊息接手。'
}

/** Normalize a (possibly partial/typed-wrong) config value against defaults. */
export function normalizeConfig(c) {
  c = c || {}
  const rawIntervals = Array.isArray(c.retryIntervalsMinutes) && c.retryIntervalsMinutes.length > 0
    ? c.retryIntervalsMinutes.map((n) => Number(n)).filter((n) => Number.isFinite(n) && n > 0)
    : []
  return {
    enabled: typeof c.enabled === 'boolean' ? c.enabled : DEFAULTS.enabled,
    continueText: typeof c.continueText === 'string' && c.continueText.length > 0 ? c.continueText : DEFAULTS.continueText,
    retryIntervalsMinutes: rawIntervals.length > 0 ? rawIntervals : DEFAULTS.retryIntervalsMinutes.slice(),
    capEnabled: typeof c.capEnabled === 'boolean' ? c.capEnabled : DEFAULTS.capEnabled,
    capHours: typeof c.capHours === 'number' && c.capHours >= 0 ? c.capHours : DEFAULTS.capHours,
    cooldownMinutes: typeof c.cooldownMinutes === 'number' && c.cooldownMinutes > 0 ? c.cooldownMinutes : DEFAULTS.cooldownMinutes,
  }
}

/**
 * Resolve the retry delay (ms) for a consecutive-failure index against an
 * interval list; invalid/empty entries fall back to 60 minutes, and the index
 * clamps to the last configured value.
 */
export function intervalFor(list, failureIndex) {
  const FALLBACK = 60 * 60000 // 60 minutes, mirrors the trailing default interval
  if (!Array.isArray(list) || list.length === 0) return FALLBACK
  // Coerce the index to a non-negative integer first: fractional indexes used
  // to index an array as-is (list[0.5] === undefined) and silently fell back
  // to 60 minutes. +Infinity clamps to the LAST slot (matches the previous
  // `Math.min(Infinity, len-1)` behaviour), while negative/NaN use the first.
  const raw = Number(failureIndex)
  const base = !Number.isFinite(raw)
    ? (raw > 0 ? list.length - 1 : 0) // +Infinity -> last; -Infinity/NaN -> first
    : (raw < 0 ? 0 : Math.floor(raw))
  const idx = Math.min(base, list.length - 1)
  let mins = Number(list[idx])
  if (!Number.isFinite(mins) || mins <= 0) mins = 60
  return Math.round(mins * 60000)
}

/**
 * Whether the unattended loop has exceeded the configured time cap, given the
 * first-failure timestamp and the current time. `capHours <= 0` or
 * `capEnabled === false` means "no cap".
 */
export function overCap(failedAt, capEnabled, capHours, at) {
  if (capEnabled !== true) return false
  const hours = Number(capHours)
  if (!Number.isFinite(hours) || hours <= 0) return false
  const since = (Number(at) || Date.now()) - (Number(failedAt) || 0)
  return since >= hours * 3600000
}

/**
 * Compute the ms remaining on a counting countdown at time `at`, mirroring the
 * controller's `remaining()`. Returns `null` when the entry is `awaiting`
 * (already sent), the frozen paused remainder when paused, the whole delay
 * when the timer has not started, and 0 once the delay has elapsed.
 */
export function remainingMs(entry, at) {
  if (entry == null) return null
  if (entry.phase === 'awaiting') return null
  if (entry.paused) return entry.pausedRemainingMs != null ? entry.pausedRemainingMs : entry.remainingMs
  if (entry.startedAt == null) return entry.remainingMs
  if (entry.remainingMs == null) return null // no countdown total recorded
  const total = Number(entry.remainingMs)
  if (!Number.isFinite(total)) return null
  const rem = total - ((Number(at) || Date.now()) - entry.startedAt)
  return rem < 0 ? 0 : rem
}

/**
 * Derive the human-facing failure reason string from an error payload:
 * string, Error-like (`.message`), or `.code`, defaulting to "error".
 */
export function errorTextOf(error) {
  if (error == null) return 'error'
  if (typeof error === 'string') return error
  if (error.message) return String(error.message)
  if (error.code) return String(error.code)
  return 'error'
}

/**
 * Whether an error payload represents an API rate-limit (HTTP 429) failure.
 * Detects the machine code (`RATE_LIMIT`), the retained HTTP status, the
 * serialized `failure` facts object, or the message text — so it works whether
 * the failure arrives as a live `LlmError`/`HarnessError` or a plain object.
 */
export function isRateLimited(error) {
  if (error == null) return false
  if (typeof error === 'string') return /429|\brate.?limit\b|too many requests/i.test(error)
  if (error.code === 'RATE_LIMIT') return true
  if (error.status === 429) return true
  const f = error.failure
  if (f && (f.code === 'RATE_LIMIT' || f.status === 429)) return true
  if (typeof error.message === 'string' && /429|\brate.?limit\b|too many requests/i.test(error.message)) return true
  return false
}

/**
 * Whether an error payload is the provider's content-safety rejection (HTTP
 * 422, `input rejected by content safety screening`). Retrying cannot help:
 * the same 「繼續」 text will be screened again, so the loop must stop instead
 * of burning retries forever. The phrase is the discriminator — a bare 422
 * can be an ordinary malformed request that a later attempt might survive.
 */
export function isContentSafetyRejected(error) {
  if (error == null) return false
  const re = /content[\s_-]*safety|safety screening/i
  if (typeof error === 'string') return re.test(error)
  const parts = []
  const add = (v) => {
    if (typeof v === 'string') parts.push(v)
    else if (typeof v === 'number') parts.push(String(v))
  }
  add(error.message)
  add(error.code)
  add(error.status)
  add(error.detail)
  add(error.error)
  const f = error.failure
  if (f && typeof f === 'object') { add(f.message); add(f.code); add(f.status) }
  if (error.data && typeof error.data === 'object') { add(error.data.message); add(error.data.detail) }
  return re.test(parts.join(' '))
}

/**
 * In-session notice for a terminal content-safety rejection: explain that the
 * loop stopped (rather than silently leaving the red turn error), and that
 * manually retrying the same text will be screened again.
 */
export function contentSafetyStopText() {
  return '⛔ 自動繼續已停止：模型端以 422 拒絕了這次輸入（content safety screening）。' +
    '重送「繼續」也會被同樣的安全檢查擋下，因此不再自動重試；此會話維持失敗狀態。' +
    '請修改任務或提示內容後，手動送出訊息接手。'
}

/**
 * Format a stop timestamp as local `YYYY-MM-DD HH:mm:ss` so the user can see
 * exactly when the unattended loop stopped (e.g. a 429 halt) and judge how
 * long has passed before manually continuing.
 */
export function formatStopTime(at) {
  const ms = Number(at)
  const d = Number.isFinite(ms) ? new Date(ms) : new Date()
  const p = (n) => String(n).padStart(2, '0')
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) +
    ' ' + p(d.getHours()) + ':' + p(d.getMinutes()) + ':' + p(d.getSeconds())
}

/**
 * In-session notice explaining that the unattended loop switched into
 * rate-limit cooldown instead of stopping: the last failure was an API 429, so
 * "繼續" is sent on a long fixed interval until the provider recovers, then
 * the loop returns to the configured escalating schedule. Includes the time
 * the 429 occurred and the expected next-attempt time, so the user knows when
 * the 429 happened and when to expect progress.
 */
export function rateLimitedText(at = Date.now(), cooldownMinutes = DEFAULTS.cooldownMinutes, continueText = DEFAULTS.continueText) {
  const mins = Number(cooldownMinutes)
  const ok = Number.isFinite(mins) && mins > 0
  const minsLabel = ok ? String(mins) : String(DEFAULTS.cooldownMinutes)
  const delayMs = (ok ? mins : DEFAULTS.cooldownMinutes) * 60000
  const text = typeof continueText === 'string' && continueText.length > 0 ? continueText : DEFAULTS.continueText
  return '⚠️ 429 限流冷卻中：本次 429 發生於 ' + formatStopTime(at) + '。' +
    '為減少請求量，已改為每 ' + minsLabel + ' 分鐘自動送出「' + text + '」，' +
    '預計下次送出時間：' + formatStopTime(at + delayMs) + '。' +
    '若仍是 429 會繼續維持此間隔；回復正常後自動切回原設定的重試間隔。'
}

/**
 * Classify a `turn/end` stop-reason `kind` into an action for the loop:
 *   - 'error' | 'max-tokens' -> 'failure' (arm/continue the streak)
 *   - 'blocked'              -> 'failure' (the attempt was rejected before the
 *     turn ran — e.g. capacity/rate guards dropped the claimed input; the
 *     streak must re-arm or it would wait forever on a dead turn)
 *   - 'completed'            -> 'reset'   (streak resets)
 *   - 'aborted'              -> 'reset'   (the turn was cancelled — a human
 *     stop must end the loop; a later failure re-arms it if needed)
 *   - anything else          -> 'ignore'
 */
export function classifyStop(kind) {
  if (kind === 'error' || kind === 'max-tokens' || kind === 'blocked') return 'failure'
  if (kind === 'completed' || kind === 'aborted') return 'reset'
  return 'ignore'
}

/**
 * Whether a message was authored by the human user (`source.kind === 'user'`,
 * as stamped by the session prompt RPC). This distinguishes human input from
 * plugin/context injections, but it is NOT by itself a takeover: the prompt
 * RPC also stamps ordinary queued followups this way. The controller decides
 * takeover vs queued work from the inbox target (`next-step` = steer) at
 * insert time.
 */
export function isUserAuthored(m) {
  const src = m && m.source
  return !!(src && src.kind === 'user')
}

// ---------------------------------------------------------- queued prompts
//
// While a failure streak is active the controller holds queued prompts OUT of
// the agent inbox (so they cannot run before 「繼續」). That makes them vanish
// from the conversation UI, which is exactly why the client now renders them
// from the controller's hold list and lets the user edit them in place.

/** Concatenate the text parts of a held prompt (attachments untouched). */
export function messageTextOf(m) {
  if (m == null || !Array.isArray(m.content)) return ''
  const parts = []
  for (const part of m.content) {
    if (part && part.type === 'text' && typeof part.text === 'string') parts.push(part.text)
  }
  return parts.join('\n')
}

/** Whether a held prompt carries non-text parts (images, files, …). */
export function messageHasAttachments(m) {
  if (m == null || !Array.isArray(m.content)) return false
  return m.content.some((part) => part != null && part.type !== 'text')
}

/**
 * Replace the text of a queued prompt in place, preserving attachments and
 * their ordering. A message with several text parts is coalesced into one (the
 * first position), because the editor presents a single text box. Returns false
 * for a non-object message.
 */
export function replaceMessageText(m, text) {
  if (m == null || typeof m !== 'object' || Array.isArray(m)) return false
  const value = typeof text === 'string' ? text : String(text == null ? '' : text)
  if (!Array.isArray(m.content)) m.content = []
  const textIndexes = []
  m.content.forEach((part, index) => {
    if (part && part.type === 'text' && typeof part.text === 'string') textIndexes.push(index)
  })
  if (textIndexes.length === 0) {
    m.content.unshift({ type: 'text', text: value })
    return true
  }
  const first = textIndexes[0]
  // Remove extra text parts from the END so the first index never shifts.
  for (let i = textIndexes.length - 1; i >= 1; i--) m.content.splice(textIndexes[i], 1)
  m.content[first] = { ...m.content[first], text: value }
  return true
}

/**
 * Whether a completed `turn/end` event carries evidence that the turn really
 * did something: claimed input, model usage, or an explicit step flag.
 *
 * While queued prompts are being held, the driver still closes occasional
 * content-less boundary turns (wake/convergence artifacts with nothing left
 * to claim). Counting one of those as success would release the held prompts
 * while the task is still broken — so they must be recognized and ignored.
 * The check is deliberately over-inclusive (any plausible activity field
 * counts as content) so a harness version that omits one of them can never
 * make a REAL completed turn look empty.
 */
export function boundaryHasContent(event) {
  const data = event && event.data
  if (data == null || typeof data !== 'object') return true // unknown shape: assume content
  // A truncated (max-tokens) turn obviously did work.
  const kind = data.reason && data.reason.kind
  if (kind === 'max-tokens') return true
  // Claimed input under any plausible field name.
  for (const key of ['messages', 'claimed', 'claimedMessages', 'inputs', 'input', 'prompts']) {
    const v = data[key]
    if (Array.isArray(v) && v.length > 0) return true
    if (v != null && !Array.isArray(v) && typeof v === 'object') return true
  }
  // Step / model-call evidence.
  for (const key of ['steps', 'stepCount', 'requestCount', 'modelCalls']) {
    const v = Number(data[key])
    if (Number.isFinite(v) && v > 0) return true
  }
  if (data.hadStep === true || data.stepped === true || data.ranModel === true) return true
  // Token usage of any shape (flat or nested) implies a model call ran.
  for (const u of [data.usage, data.tokenUsage, data.usageSummary]) {
    if (u != null && typeof u === 'object') {
      for (const k of ['totalTokens', 'inputTokens', 'outputTokens', 'promptTokens', 'completionTokens', 'total_tokens', 'input_tokens', 'output_tokens']) {
        const v = Number(u[k])
        if (Number.isFinite(v) && v > 0) return true
      }
    }
  }
  return false
}
