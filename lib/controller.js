// dsh-fallback-continue — host controller.
//
// Owns the unattended 「繼續」 loop: failure detection, the escalating retry
// schedule, the 429 cooldown, the cap stop, and the RPC surface consumed by
// the Typert `fallbackContinue` service in index.js.
//
// Queued-prompt holding (v1.9.0)
// ------------------------------
// The host driver claims pending next-step input plus ONE queued prompt
// atomically at every turn boundary, and any waking send against an idle
// agent opens a turn immediately. So a prompt queued behind a failed turn
// used to start a fresh turn BEFORE the countdown fired — running ahead of
// 「繼續」 and starting new work while the failed task was still unfinished.
//
// While a failure streak is active (counting OR awaiting), the controller now
// stashes queued user prompts out of the agent inbox:
//   - `agent/inbox/inserted` holds each new queued prompt (user-authored
//     followups included) the moment it lands;
//   - `holdQueueFor()` sweeps anything already pending when the streak arms
//     and again right before the steer, as a safety net;
//   - held prompts also stay held AFTER 「繼續」 is steered (v1.14.0). A
//     successful `steer` only proves the driver accepted the input; the
//     interrupted task has not resumed yet. Restoring the queue at send time
//     (the pre-1.14.0 behavior) put the prompts in next-turn while the
//     continue turn was still running, so the driver claimed them right behind
//     「繼續」 — new work started on top of a task that had not recovered.
//     They go back (FIFO, one waking `followup`) only once 「繼續」 actually
//     SUCCEEDS — assistant output, or a completed turn that carried content —
//     and on any other exit from the loop (cancel / user takeover / cap stop /
//     disable), so user input is never lost. Archived sessions keep them
//     cancelled.
//
// A message the human STEERS (the prompt RPC's `steer` mode, landing in
// `next-step`) is an explicit takeover: the streak stops (releasing everything
// held so far, FIFO) and the fresh message runs. A normal Enter while the
// agent is busy is a `followup` into `next-turn` — DSH's default
// `busyEnter: 'queue'` — so it is queued work like any other prompt: it is
// held until 「繼續」 succeeds. Treating that followup as a takeover was the
// remaining hole: a prompt whose RPC landed just after the failure armed (the
// client still believed the turn was busy) ran immediately, ahead of the
// scheduled retry. Pausing the loop remains a manual mode: a prompt that lands
// while paused takes over, because the user is clearly driving by hand.
// Cancelling the countdown is the explicit way to run the held queue now.
//
// Archive (v1.11.4)
// ------------------
// Archiving a session is the user saying they no longer want that
// conversation, so it also ends the unattended loop: dsh-workspace emits
// `domain/changed` when an id joins `archivedSessionIds`, and that sweep stops
// every streak for it — countdown, paused countdown, or 「繼續」 already awaiting
// a result — instead of letting it tick on for an hour nobody will read. The
// sweep reads the registry through a LAZY lookup, because this plugin does not
// `inject` workspaceRegistry and may well mount before it is provided: reading
// it once at construction silently disabled archive detection for the whole
// process lifetime whenever the service arrived late. Queued prompts held for
// that session are dropped too — an archived session has no queue to restore.
//
// List order (v1.12.3)
// --------------------
// 「繼續」 is steered as a user-authored message (`source.kind = 'user'`)
// because DSH advances a Session's "Last updated" position only from user
// prompts (`sessionListMetadata.lastPromptAt`, forwarded to the sidebar as
// `api-session/activity`). A plugin-sourced steer left an automatically
// continued Session mid-list. The message id is marked in `restoredIds` before
// sending, so this plugin's own input is neither a takeover nor re-held.
//
// A content-less completed turn boundary (no claimed prompt, no output, no
// usage) is treated as a scheduler artifact and does NOT reset the streak:
// boundary turns like that are exactly what the driver closes while queued
// input is being held, and counting one as success would release the held
// prompts while the task is still broken.

import {
  DEFAULTS, normalizeConfig, intervalFor, capStopText, rateLimitedText,
  overCap, remainingMs, errorTextOf, classifyStop, isRateLimited, boundaryHasContent, isUserAuthored,
  isContentSafetyRejected, contentSafetyStopText,
  messageTextOf, messageHasAttachments, replaceMessageText,
  PLUGIN_SOURCE_KIND, boundNoticeSummary,
} from './pure.js'
import { SETTINGS_NS } from './config.js'

// Re-exported so callers keep importing the namespace from one place.
export { SETTINGS_NS }

// ---- controller: owns the in-memory config + per-session streak state ----
// `deps.config` is the Loader-parsed Config (one reference per field, read with
// `.get()`) and `deps.version` the package version; both are injected by
// index.js so this module stays dependency-free and unit-testable.
export function createController(ctx, deps = {}) {
  const agents = ctx.agents
  const VERSION = String(deps.version || '0.0.0')

  // `workspaceRegistry` (the archive source of truth) is read LAZILY, on every
  // check, never captured once. This plugin's `inject` only requires `agents`,
  // so the registry is often not provided yet when `apply` runs — cordis's
  // `ctx.get` returns `undefined` in that case. Capturing that single result
  // turned a load-order race into a PERMANENT loss of archive detection: no
  // `domain/changed` subscription was ever made and `isArchived` always said
  // "no", so a countdown kept ticking for a session the user had archived. One
  // store lookup per check is cheap, and by the time anyone can archive a
  // session the service is guaranteed to be there.
  const workspaceRegistry = () => {
    try {
      return typeof ctx.get === 'function' ? ctx.get('workspaceRegistry') : undefined
    } catch (_) {
      return undefined
    }
  }

  // Live configuration source (v1.11.0) -------------------------------------
  //
  // Config is declared volatile in lib/index.js, so the Loader owns it: the
  // profile patch is the single source of truth, DSH's `settings` service
  // projects the fields into a form, and the browser half writes them through
  // `configForms`. This controller only READS. That replaces the removed
  // `settings.installSection` API, which no longer exists in DSH 0.2 and left
  // the toggle unable to survive a restart.
  //
  // Each field arrives as a cordis reference (`.get()`); a plain value is also
  // accepted so the controller stays unit-testable without a Loader.
  const configRefs = deps.config || {}
  const readField = (field) => {
    const ref = configRefs[field]
    if (ref == null) return undefined
    if (typeof ref === 'object' && typeof ref.get === 'function') {
      try {
        return ref.get()
      } catch (_) {
        return undefined
      }
    }
    return ref
  }
  const readConfig = () => normalizeConfig({
    enabled: readField('enabled'),
    continueText: readField('continueText'),
    retryIntervalsMinutes: readField('retryIntervalsMinutes'),
    capEnabled: readField('capEnabled'),
    capHours: readField('capHours'),
    cooldownMinutes: readField('cooldownMinutes'),
  })

  let config = readConfig()

  // Tell DSH's settings service that this plugin ships its own settings page,
  // so it does not ALSO auto-generate a form from the same volatile fields.
  // The service may mount after us, hence the `inject` child (the same shape
  // `@deepseek-ai/dsh-client-ui-theme` uses). Registration is skipped — not
  // fatal — when the service is absent (DSH 0.1.x); the plugin still runs, the
  // page just cannot persist through it.
  if (typeof ctx.inject === 'function') {
    ctx.inject(['settings'], (settingsCtx) => {
      const settings = settingsCtx && settingsCtx.settings
      if (!settings || typeof settings.configure !== 'function') return
      try {
        settingsCtx.effect(() => settings.configure({ auto: false }, ctx.fiber))
      } catch (err) {
        console.error('fallback-continue: settings page policy unavailable:', String(err))
      }
    })
  }

  // Re-read after any committed volatile change, then apply it to the streaks
  // already in flight so an edit from the settings page takes effect at once.
  function adoptConfig() {
    const next = readConfig()
    const previous = config
    config = next
    if (next.enabled === previous.enabled &&
      next.continueText === previous.continueText &&
      next.retryIntervalsMinutes.join(',') === previous.retryIntervalsMinutes.join(',') &&
      next.cooldownMinutes === previous.cooldownMinutes &&
      next.capEnabled === previous.capEnabled &&
      next.capHours === previous.capHours) {
      return
    }

    if (config.enabled === false) {
      for (const id of Array.from(sessions.keys())) stopEntry(id, 'disabled')
      return
    }
    for (const e of sessions.values()) {
      // A text/interval change applies to already-armed streaks too, so the
      // next send uses what the settings page currently shows.
      e.text = config.continueText
      if (e.paused || e.phase !== 'counting') continue
      // A countdown captures its total when it arms, so an edited schedule or
      // cooldown would otherwise keep counting the OLD number the user just
      // replaced. Clear the captured total and let `arm` derive it from the new
      // config, which also re-checks the cap against the new hour limit.
      if (next.retryIntervalsMinutes.join(',') !== previous.retryIntervalsMinutes.join(',') ||
        next.cooldownMinutes !== previous.cooldownMinutes ||
        next.capEnabled !== previous.capEnabled ||
        next.capHours !== previous.capHours) {
        e.remainingMs = null
      }
      arm(e)
    }
  }
  if (typeof ctx.on === 'function') {
    // Loader: volatile values were committed into the running references.
    ctx.on('loader/volatile-update', () => adoptConfig())
    // Settings service: this entry's form values or availability changed.
    ctx.on('settings/document-updated', (ns) => {
      if (ns === undefined || String(ns) === SETTINGS_NS) adoptConfig()
    })
  }

  // entry = { sessionId, failures, lastTurn, reason, text, paused, pausedRemainingMs,
  //           startedAt, failedAt, remainingMs, timerId, phase,
  //           holding, heldMessages, heldVersion }
  //   phase: 'counting' (timer armed) | 'awaiting' (sent, no timer)
  //   holding:    streak active — queued user prompts are stashed, not run
  //   heldMessages: stashed prompts, FIFO, re-queued only once 「繼續」 succeeds
  //                (or on another exit from the loop)
  //   heldVersion: bumps whenever the hold list changes (including an edit),
  //                so the UI refetches the full prompt texts without putting
  //                them in the 1/s state poll.
  const sessions = new Map()

  // Ids of messages this controller restored from its own hold queue. Their
  // re-insert (and later claim) must NOT be read as fresh user input: putting
  // a held prompt back is queue maintenance, not a takeover. Without this,
  // `agent/inbox/inserted` fires synchronously inside `releaseHeld`'s
  // `followup` and the insert listener would kill the very streak whose queue
  // it is restoring. Bounded so a never-claimed restore cannot grow it.
  const restoredIds = new Set()
  const RESTORED_IDS_CAP = 256
  function markRestored(m) {
    if (!m || m.id == null) return
    const key = String(m.id)
    if (restoredIds.has(key)) return
    // Evict the OLDEST id first (Set preserves insertion order) rather than
    // clearing the whole set: a wholesale clear could forget an id whose
    // restored message is still pending in the inbox, and its later claim would
    // then be misread as a fresh user takeover.
    if (restoredIds.size >= RESTORED_IDS_CAP) restoredIds.delete(restoredIds.values().next().value)
    restoredIds.add(key)
  }
  function isRestored(m) {
    return !!(m && m.id != null && restoredIds.has(String(m.id)))
  }
  function consumeRestored(m) {
    if (!m || m.id == null) return false
    const key = String(m.id)
    if (!restoredIds.has(key)) return false
    restoredIds.delete(key)
    return true
  }

  // Ids of 「繼續」 messages this controller steered. A user-authored queued
  // prompt MAY be legitimately re-held by a later streak (it is still the
  // user's queue), but 「繼續」 itself must never be swept out of the inbox: it
  // is the retry itself, and stashing it would make the loop send a second
  // copy while the first is trapped in the hold list.
  const ownSteerIds = new Set()
  function markOwnSteer(m) {
    if (!m || m.id == null) return
    const key = String(m.id)
    if (ownSteerIds.has(key)) return
    if (ownSteerIds.size >= RESTORED_IDS_CAP) ownSteerIds.delete(ownSteerIds.values().next().value)
    ownSteerIds.add(key)
  }
  function isOwnSteer(m) {
    return !!(m && m.id != null && ownSteerIds.has(String(m.id)))
  }
  function forgetOwnSteer(m) {
    if (m && m.id != null) ownSteerIds.delete(String(m.id))
  }

  const now = () => Date.now()

  // local alias bound to the current config's interval list
  const delayFor = (failureIndex) => intervalFor(config.retryIntervalsMinutes, failureIndex)

  function overCapAt(entry) {
    return overCap(entry.failedAt, config.capEnabled, config.capHours, now())
  }

  // Record a durable notice into the session transcript: the user must be able
  // to see WHY the unattended loop ended (cap stop, or rate-limit refusal).
  //
  // Session format v4 (DSH 0.2+) requires every message `source` to carry a
  // PRODUCER-OWNED kind; the v3 wrapper `{ kind: 'plugin', plugin }` is retired
  // and the v4 codec refuses it on both write and read ("format v4 message
  // requires a producer-owned source kind"), which would make the whole
  // session log fail to persist. Third-party producers name themselves with
  // the `plugin:<package>` kind — the exact shape the released v3→v4
  // migration rewrites old logs into.
  function recordNotice(sessionId, text) {
    try {
      const agent = agents.get(String(sessionId))
      const session = agent && agent.session
      if (session === undefined || typeof session.append !== 'function') return
      const id = 'fallback-continue-notice-' + now() + '-' + Math.floor(Math.random() * 1e9).toString(36)
      const message = {
        id,
        role: 'user',
        content: [{ type: 'text', text }],
        source: {
          kind: PLUGIN_SOURCE_KIND,
          form: 'notice',
          summary: boundNoticeSummary(text),
        },
      }
      session.append('user/message', message, { surfaceOp: 'append' })
    } catch (_) {}
  }

  function recordCapStop(entry) {
    recordNotice(entry.sessionId, capStopText(config.capHours))
  }

  // Cap stop: write the in-session record first, then drop the entry.
  function capStop(entry) {
    recordCapStop(entry)
    stopEntry(entry.sessionId, 'cap')
  }

  // Rate-limit (HTTP 429) cooldown: instead of stopping outright, arm the
  // continue loop on a long fixed interval (config.cooldownMinutes, default
  // 720) so requests stay sparse while the provider cools down. Consecutive
  // 429s keep this interval; a non-429 failure or success reverts to the
  // normal escalating schedule. A notice with the 429 time + next-attempt
  // time is written once, when the session enters cooldown.
  function onRateLimited(sessionId, turn) {
    const id = String(sessionId)
    if (isArchived(id)) return
    let entry = sessions.get(id)
    if (entry) {
      if (turn != null && entry.lastTurn === turn) return
      if (!entry.cooling) recordNotice(id, rateLimitedText(now(), config.cooldownMinutes, config.continueText))
      entry.cooling = true
      entry.failures += 1
      entry.lastTurn = turn != null ? turn : entry.lastTurn
      entry.reason = 'rate-limit (429)'
      entry.paused = false
      entry.pausedRemainingMs = null
      entry.phase = 'counting'
      entry.remainingMs = cooldownDelayMs()
      entry.startedAt = null
      clearTimer(entry)
      arm(entry)
      return
    }
    entry = {
      sessionId: id,
      failures: 0,
      lastTurn: turn != null ? turn : null,
      reason: 'rate-limit (429)',
      text: config.continueText,
      paused: false,
      pausedRemainingMs: null,
      startedAt: null,
      failedAt: now(),
      remainingMs: cooldownDelayMs(),
      timerId: null,
      stopped: false,
      stopReason: null,
      phase: 'counting',
      cooling: true,
      holding: false,
      heldMessages: [],
      heldVersion: 0,
    }
    sessions.set(id, entry)
    recordNotice(id, rateLimitedText(now(), config.cooldownMinutes, config.continueText))
    arm(entry)
  }

  function cooldownDelayMs() {
    return Math.round(Number(config.cooldownMinutes > 0 ? config.cooldownMinutes : DEFAULTS.cooldownMinutes) * 60000)
  }

  // Terminal content-safety rejection (HTTP 422, "input rejected by content
  // safety screening"): retrying 「繼續」 cannot succeed because the provider
  // screens the same input again, so stop instead of burning the schedule.
  //
  // Both failure signals (`agent/error` mid-turn, `turn/end` at its close)
  // carry the same turn, and either may arrive first. Whichever is first stops
  // the loop and writes the notice; the turn is then remembered as terminal so
  // the other signal neither duplicates the notice nor re-arms a countdown —
  // including when the closing event carries only a generic error message.
  const terminalTurns = new Map()
  const TERMINAL_TURNS_CAP = 256
  const terminalKey = (id, turn) => (turn == null ? null : String(id) + ':' + String(turn))
  function isTerminalTurn(id, turn) {
    const key = terminalKey(id, turn)
    return key !== null && terminalTurns.has(key)
  }
  function rememberTerminalTurn(id, turn) {
    const key = terminalKey(id, turn)
    if (key === null) return null
    let record = terminalTurns.get(key)
    if (record === undefined) {
      if (terminalTurns.size >= TERMINAL_TURNS_CAP) terminalTurns.delete(terminalTurns.keys().next().value)
      record = { notified: false }
      terminalTurns.set(key, record)
    }
    return record
  }

  function onContentSafetyReject(sessionId, turn, notify) {
    const id = String(sessionId)
    if (isArchived(id)) return
    const record = rememberTerminalTurn(id, turn)
    if (notify && (record === null || !record.notified)) {
      recordNotice(id, contentSafetyStopText())
      if (record !== null) record.notified = true
    }
    stopEntry(id, 'content-safety')
  }

  // Effective next delay: cooldown interval while rate-limited, else the
  // escalating schedule slot for the current consecutive-failure count.
  function nextDelayFor(entry) {
    return entry.cooling ? cooldownDelayMs() : delayFor(entry.failures)
  }

  const remaining = (entry) => remainingMs(entry, now())

  function clearTimer(entry) {
    if (entry.timerId != null) {
      clearTimeout(entry.timerId)
      entry.timerId = null
    }
  }

  function stopEntry(sessionId, why) {
    const e = sessions.get(sessionId)
    if (!e) return
    clearTimer(e)
    e.stopped = true
    e.stopReason = why
    sessions.delete(sessionId)
    // Never lose user prompts to the loop's bookkeeping: unless the session
    // itself is archived, put any held prompts back before dropping the entry
    // (for 'completed' this is the designed release point — the failed task
    // has been continued successfully, so queued work may finally run).
    // Release is the ONLY moment the queue wakes the driver now, so a
    // transient re-insert failure is retried instead of stranding the prompt
    // in a stopped entry nobody looks at again.
    if (why !== 'archived') {
      if (releaseHeld(e) > 0) scheduleReleaseRetry(e)
    }
  }

  // A1 — a session hidden by "archive" must stop its streak. Archiving is the
  // user saying they no longer want that conversation, so a countdown that
  // keeps ticking (or a 「繼續」 left waiting on a result) has nothing left to
  // serve. Held prompts go with it: the archived session is not coming back, so
  // re-queueing its prompts into a session nobody will open would be noise.
  function isArchived(id) {
    const registry = workspaceRegistry()
    if (!registry) return false
    try {
      const set = registry.archivedSessionIds
      return Array.isArray(set) && set.some((x) => String(x) === id)
    } catch (_) {
      // `requireState()` throws until the registry finished starting; an
      // unreadable registry must never read as "archived".
      return false
    }
  }

  // ---------------- queued-prompt holding ----------------

  // Hold only real user prompts (and untyped messages). Plugin notices and
  // other plugins' internal injections keep their normal inbox semantics —
  // this also exempts this plugin's own 「繼續」 steer and transcript notices.
  function isHoldable(m) {
    const src = m && m.source
    if (src && src.kind !== 'user') return false
    return true
  }

  // Read `inbox.nextTurn` / `inbox.nextStep` whether they are methods or
  // array properties (defensive against interface drift).
  function pendingOf(inbox, key) {
    try {
      const v = inbox[key]
      if (typeof v === 'function') return v.call(inbox)
      if (Array.isArray(v)) return v
    } catch (_) {}
    return null
  }

  // The UI renders the held queue from this list (it is no longer in the
  // inbox, so the conversation itself cannot show it). Version bumps let the
  // client refetch after an edit without polling every prompt's full text.
  function bumpHeld(entry) {
    entry.heldVersion = (entry.heldVersion || 0) + 1
  }

  // Serialize only what the queue editor needs. Attachments stay on the held
  // message itself; the text is what the editor replaces.
  function heldSnapshot(entry) {
    const list = Array.isArray(entry.heldMessages) ? entry.heldMessages : []
    const messages = []
    for (const m of list) {
      if (m == null || typeof m !== 'object' || m.id == null) continue
      messages.push({
        id: String(m.id),
        text: messageTextOf(m),
        attachments: messageHasAttachments(m),
      })
    }
    return messages
  }

  // Which pending list currently holds a just-inserted message. The real
  // driver splices the message into the inbox BEFORE publishing
  // `agent/inbox/inserted`, so the target is observable synchronously:
  // `next-step` is an explicit steer (takeover), `next-turn` an ordinary
  // followup (queued work).
  function insertedQueueOf(agent, message) {
    const inbox = agent && agent.inbox
    if (!inbox || message == null || message.id == null) return null
    for (const key of ['nextStep', 'nextTurn']) {
      const list = pendingOf(inbox, key)
      if (!Array.isArray(list)) continue
      if (list.some((m) => m != null && m.id != null && String(m.id) === String(message.id))) return key
    }
    return null
  }

  // Whether this exact prompt is already in the hold list. A message can be
  // re-inserted durably behind our back (notably the driver's
  // `returnClaims()` after a pre-step failure prepends `claim.pending` back to
  // next-turn), so removal and stashing must be idempotent by id.
  function isHeld(entry, m) {
    if (m == null || m.id == null || !Array.isArray(entry.heldMessages)) return false
    return entry.heldMessages.some((h) => h != null && h.id != null && String(h.id) === String(m.id))
  }

  // Stash one message out of the inbox and into the hold list. Returns false
  // when the inbox reports it is no longer pending (already claimed) or
  // exposes no remove API — the caller then leaves the message alone rather
  // than keeping a copy that is still runnable.
  function holdOne(entry, inbox, m) {
    if (!inbox || typeof inbox.remove !== 'function') return false
    const removed = inbox.remove(m.id)
    if (removed === false) return false
    if (!isHeld(entry, m)) {
      entry.heldMessages.push(m)
      bumpHeld(entry)
    }
    return true
  }

  // Stash every pending user prompt out of the agent inbox while the streak is
  // active. Sweep `nextStep` BEFORE `nextTurn` so the hold list matches the
  // driver's claim priority (claim drains all of next-step, then one
  // next-turn); releaseHeld re-queues in hold order, so a mixed hold comes
  // back in its original claim order instead of inverted. Best-effort: if the
  // remove API is unavailable the prompt simply keeps the old behavior.
  function holdQueueFor(entry) {
    const agent = agents.get(entry.sessionId)
    const inbox = agent && agent.inbox
    if (!inbox) return
    try {
      for (const key of ['nextStep', 'nextTurn']) {
        const list = pendingOf(inbox, key)
        if (!Array.isArray(list)) continue
        // Iterate a snapshot: inbox.remove() splices the live array, and
        // mutating it mid-iteration would skip every second prompt.
        for (const m of list.slice()) {
          if (m == null || typeof m !== 'object' || !isHoldable(m)) continue
          // Never re-hold this plugin's own 「繼續」: it is the retry itself.
          // Held prompts being restored by a LATER streak, on the other hand,
          // are still the user's queue and are held like any other prompt.
          if (isOwnSteer(m)) continue
          // Honor a boolean result: if the inbox reports it did NOT remove the
          // message, do not stash a copy anyway — a message left pending AND
          // held would later fail its duplicate-id re-insert and be dropped.
          // (An older interface may return undefined; treat that as success.)
          holdOne(entry, inbox, m)
        }
      }
    } catch (_) {}
  }

  // Put held prompts back (FIFO) and wake the driver. `followup` is the waking
  // next-turn send, so one call per message re-queues and wakes.
  //
  // This runs ONLY when the streak ends (「繼續」 succeeded, or the loop stopped
  // any other way) — never right after the steer, so queued work cannot start
  // before the interrupted task has actually resumed. Best-effort: a disposed
  // agent simply drops them. Each restored message is marked first: the
  // re-insert fires `agent/inbox/inserted` synchronously, and the restore must
  // not be mistaken for fresh input.
  //
  // A prompt whose re-insert FAILED is kept (at the FRONT, preserving FIFO) and
  // the caller retries it, instead of vanishing from both the inbox and the
  // hold list — the loop must never lose user input to a transient send error.
  // Returns how many messages are still held.
  function releaseHeld(entry) {
    const held = Array.isArray(entry.heldMessages) ? entry.heldMessages.splice(0, entry.heldMessages.length) : []
    if (held.length === 0) return 0
    const agent = agents.get(entry.sessionId)
    if (agent === undefined) return 0
    const kept = []
    for (const m of held) {
      markRestored(m)
      let restored = false
      try {
        if (typeof agent.followup === 'function') { agent.followup(m); restored = true }
        else if (typeof agent.steer === 'function') { agent.steer(m); restored = true }
      } catch (_) {}
      if (!restored) kept.push(m)
    }
    if (kept.length > 0 && Array.isArray(entry.heldMessages)) entry.heldMessages.unshift(...kept)
    bumpHeld(entry)
    return Array.isArray(entry.heldMessages) ? entry.heldMessages.length : 0
  }

  // A restore that threw is retried a few times: release now happens exactly
  // once, at the end of a streak, so leaving the leftovers in memory would
  // silently drop the user's prompts. The entry is already out of `sessions`,
  // hence the captured timer id (cleared with the plugin) rather than a timer
  // owned by the streak.
  const RELEASE_RETRY_MS = 250
  const RELEASE_RETRY_MAX = 6
  const releaseTimers = new Set()
  function scheduleReleaseRetry(entry) {
    if (entry.releaseTimerId != null) return
    if ((entry.releaseTries || 0) >= RELEASE_RETRY_MAX) return
    entry.releaseTries = (entry.releaseTries || 0) + 1
    const timerId = setTimeout(() => {
      releaseTimers.delete(timerId)
      entry.releaseTimerId = null
      if (!Array.isArray(entry.heldMessages) || entry.heldMessages.length === 0) return
      if (releaseHeld(entry) > 0) scheduleReleaseRetry(entry)
    }, RELEASE_RETRY_MS)
    // A `dsh web` full stop must not leave a timer behind; unref keeps it from
    // holding the process open on its own in a short-lived host.
    if (timerId && typeof timerId.unref === 'function') timerId.unref()
    entry.releaseTimerId = timerId
    releaseTimers.add(timerId)
  }
  function clearReleaseTimers() {
    for (const id of releaseTimers) clearTimeout(id)
    releaseTimers.clear()
  }

  // Hold queued prompts the moment they land in an inbox whose session has an
  // active streak (counting OR awaiting) — otherwise they would be claimed at
  // the next turn boundary ahead of 「繼續」.
  //
  // EXCEPT an explicit steer (`next-step`, the prompt RPC's `steer` mode): that
  // is the human taking the wheel. The streak stops (releasing everything held
  // so far, FIFO) and the steered message stays in the inbox, claimed and run
  // immediately. A normal followup user prompt (`next-turn`) is queued work,
  // not a takeover: it is held exactly like a source-less/prompt queue entry.
  // The same is true while paused: pause is a manual mode, so input that lands
  // then may run. Cancelling the countdown is the explicit "run my queue now"
  // action and releases everything held.
  function onInboxInserted(payload) {
    if (!config.enabled) return
    const agent = payload && payload.agent
    const id = agent && agent.id
    if (!id) return
    const entry = sessions.get(String(id))
    if (!entry) return
    const m = payload.message
    if (m == null || typeof m !== 'object') return
    if (isRestored(m)) return // our own queue restore: neither hold nor takeover
    try {
      const inbox = agent.inbox
      if (isUserAuthored(m)) {
        if (entry.paused || insertedQueueOf(agent, m) === 'nextStep') {
          stopEntry(String(id), 'user-takeover')
          return
        }
        holdOne(entry, inbox, m)
        return
      }
      if (!isHoldable(m)) return
      holdOne(entry, inbox, m)
    } catch (_) {}
  }

  function arm(entry) {
    if (!config.enabled) { clearTimer(entry); return }
    if (entry.paused) { clearTimer(entry); return }
    if (entry.phase !== 'counting') return
    if (overCapAt(entry)) { capStop(entry); return }
    if (isArchived(entry.sessionId)) { stopEntry(entry.sessionId, 'archived'); return }
    // While armed, queued prompts must not run before 「繼續」: stash them.
    entry.holding = true
    holdQueueFor(entry)
    const delay = entry.remainingMs != null ? entry.remainingMs : nextDelayFor(entry)
    entry.remainingMs = delay
    entry.startedAt = now()
    clearTimer(entry)
    entry.timerId = setTimeout(() => fire(entry), delay)
  }

  function fire(entry) {
    if (entry.stopped || !sessions.has(entry.sessionId)) return
    if (entry.paused) return
    if (entry.phase !== 'counting') return
    if (overCapAt(entry)) { capStop(entry); return }
    if (isArchived(entry.sessionId)) { stopEntry(entry.sessionId, 'archived'); return }
    const agent = agents.get(entry.sessionId)
    if (agent === undefined || typeof agent.steer !== 'function') {
      stopEntry(entry.sessionId, 'gone')
      return
    }
    // Final sweep: catch anything that slipped past the inserted-event hold,
    // so the steer below is the only waking input the driver can claim.
    holdQueueFor(entry)
    const text = config.continueText || entry.text
    const message = makeUserMessage(text)
    // Mark our own send before it lands: the durable inbox publishes
    // `agent/inbox/inserted` synchronously, and the message is user-authored
    // (`source.kind === 'user'`), which is normally a takeover signal. The mark
    // keeps both that insert and the later claim from stopping the very streak
    // this message continues.
    markRestored(message)
    markOwnSteer(message)
    try {
      // Use steering (next-step inbox) so 「繼續」 is treated as priority input:
      // an idle driver starts its turn with this steering, and — with every
      // queued prompt held back — nothing else can be claimed alongside it.
      agent.steer(message)
    } catch (err) {
      restoredIds.delete(String(message.id))
      forgetOwnSteer(message)
      stopEntry(entry.sessionId, 'send-failed')
      return
    }
    // Sent: stop timing. Wait for the next failure (escalate) or success (reset).
    clearTimer(entry)
    entry.phase = 'awaiting'
    entry.startedAt = null
    entry.remainingMs = null
    // The queue stays HELD (v1.14.0). A successful `steer` only proves the
    // driver accepted the input; the interrupted task has not resumed yet.
    // Releasing the prompts here — the pre-1.14.0 behavior — put them into
    // next-turn while the continue turn was still starting, so the driver
    // claimed them right behind 「繼續」 and new work ran on top of a task that
    // had not recovered. `stopEntry` releases them on the success paths
    // ('output' / 'completed' with content) and on every other exit, so user
    // input is never lost.
  }

  function makeUserMessage(text) {
    const id = 'fallback-continue-' + now() + '-' + Math.floor(Math.random() * 1e9).toString(36)
    return {
      id,
      role: 'user',
      content: [{ type: 'text', text: String(text) }],
      // 「繼續」 is sent ON THE USER'S BEHALF, so it carries the same `user`
      // source kind as a typed prompt (still a valid v4 producer-owned source;
      // announcements/notices keep the plugin kind — see recordNotice).
      //
      // This is also what makes the sidebar sort right: DSH advances a
      // Session's list position only from user-authored messages
      // (`sessionListMetadata.lastPromptAt` and the forwarded
      // `api-session/activity` notification both key off `source.kind ===
      // 'user'`). A plugin-sourced steer would leave an automatically
      // continued Session stranded mid-list under "Last updated" even though
      // it just received new input. `fire()` marks this message as its own
      // before steering, so neither the inbox insert nor the later claim is
      // mistaken for a fresh user takeover.
      source: { kind: 'user' },
    }
  }

  // failure signals dedup by turn number: `agent/error` fires mid-turn and
  // `turn/end` fires at its close, both carrying the same `turn`.
  function onFailure(sessionId, turn, reason, errorText) {
    const id = String(sessionId)
    if (isArchived(id)) return
    let entry = sessions.get(id)
    if (entry) {
      if (turn != null && entry.lastTurn === turn) return
      entry.cooling = false // a non-429 failure leaves cooldown: back to the normal schedule
      entry.failures += 1
      entry.lastTurn = turn != null ? turn : entry.lastTurn
      entry.reason = errorText || reason || entry.reason || 'error'
      entry.paused = false
      entry.pausedRemainingMs = null
      entry.phase = 'counting'
      entry.remainingMs = delayFor(entry.failures)
      entry.startedAt = null
      clearTimer(entry)
      arm(entry)
      return
    }
    entry = {
      sessionId: id,
      failures: 0,
      lastTurn: turn != null ? turn : null,
      reason: errorText || reason || 'error',
      text: config.continueText,
      paused: false,
      pausedRemainingMs: null,
      startedAt: null,
      failedAt: now(),
      remainingMs: delayFor(0),
      timerId: null,
      stopped: false,
      stopReason: null,
      phase: 'counting',
      cooling: false,
      holding: false,
      heldMessages: [],
      heldVersion: 0,
    }
    sessions.set(id, entry)
    arm(entry)
  }

  // ---- events ----
  ctx.on('session/event', (session, event) => {
    if (!config.enabled) return
    if (!event || event.type !== 'turn/end') return
    const reason = event.data && event.data.reason
    const id = session && session.id
    if (!reason || !id) return
    const turn = event.data.turn
    // A turn already marked terminal by an earlier content-safety signal must
    // never re-arm here, even if this closing event lost the error details.
    if (isTerminalTurn(id, turn) || isContentSafetyRejected(reason.error)) {
      onContentSafetyReject(id, turn, true)
      return
    }
    const action = classifyStop(reason.kind)
    if (action === 'failure') {
      // API 429 (rate limit) switches the streak to cooldown mode: a long
      // fixed interval instead of the escalating schedule, so the provider
      // can cool down while the loop keeps making sparse progress.
      if (isRateLimited(reason.error)) {
        onRateLimited(id, turn)
        return
      }
      onFailure(id, turn, reason.kind, errorTextOf(reason.error || reason.kind))
    } else if (action === 'reset') {
      const entry = sessions.get(String(id))
      // Only 'completed' needs the empty-boundary guard: a content-less
      // completed boundary (nothing claimed, no output, no usage) is a
      // scheduler artifact, not a success, so keep waiting. An 'aborted'
      // turn is always a real cancellation — always stop, no guard.
      if (reason.kind === 'completed' && entry && entry.holding && !boundaryHasContent(event)) return
      stopEntry(String(id), reason.kind === 'completed' ? 'completed' : String(reason.kind))
    }
  })

  // A3 — "有輸出一律歸零": any assistant message (LLM output) resets the
  // streak, even if the surrounding turn later ends in error without output.
  ctx.on('session/event', (session, event) => {
    if (!config.enabled) return
    if (!event || event.type !== 'assistant/message') return
    const id = session && session.id
    if (id) stopEntry(String(id), 'output')
  })

  ctx.on('agent/error', (payload) => {
    if (!config.enabled) return
    const agent = payload && payload.agent
    const id = agent && agent.id
    if (!id) return
    if (isTerminalTurn(id, payload.turn)) return
    if (isContentSafetyRejected(payload.error)) {
      // Stop immediately and record why: no countdown may survive even if the
      // closing `turn/end` never arrives. The turn is remembered, so that
      // event (and a repeated agent/error) cannot duplicate the notice or
      // re-arm the loop.
      onContentSafetyReject(id, payload.turn, true)
      return
    }
    if (isRateLimited(payload.error)) {
      onRateLimited(id, payload.turn)
      return
    }
    onFailure(id, payload.turn, 'error', errorTextOf(payload.error))
  })

  // Queue-hold: user prompts landing in a streak-active agent's inbox are
  // stashed immediately (see onInboxInserted above).
  ctx.on('agent/inbox/inserted', onInboxInserted)

  // Claimed user messages only consume this plugin's own marks. A takeover is
  // decided at INSERT time (a steer into next-step, or input while paused);
  // a user-authored followup is queued work that was held at insert. Stopping
  // the streak here as well would release every held prompt the moment a
  // queued followup is claimed, which is exactly the "queued prompt ran before
  // 「繼續」" bug this listener used to cause.
  ctx.on('session/event', (session, event) => {
    if (!event || event.type !== 'user/message') return
    const msg = event.data
    if (msg == null || typeof msg !== 'object') return
    // Consume the restore mark for EVERY claimed message, including source-less
    // ones: leaving it set would leak into the bounded id set and evict marks
    // for messages that are still pending.
    consumeRestored(msg)
    forgetOwnSteer(msg)
  })

  ctx.on('agent/disposed', (payload) => {
    const agent = payload && payload.agent
    const id = agent && agent.id
    if (id) stopEntry(String(id), 'disposed')
  })

  ctx.on('api-session/removed', (sessionId) => {
    stopEntry(String(sessionId), 'removed')
  })

  // A1 — clear streaks for sessions that became archived (workspace write).
  //
  // `domain/changed` is the ONLY event dsh-workspace emits when a session is
  // archived (there is no `session/archived`), it fires after the durable write
  // commits, and its payload is the whole new workspace state rather than an
  // archive-specific diff — so a consumer has to diff the ids itself, which is
  // what the `isArchived` sweep below does.
  //
  // Never gated on the registry being available right now: the service may only
  // be provided after this plugin mounted, and skipping the subscription in that
  // case is exactly what used to let a countdown survive an archive. A workspace
  // change unrelated to archiving is cheap to ignore, and changes carrying no
  // `domain` (older hosts) still get the full sweep.
  if (typeof ctx.on === 'function') {
    ctx.on('domain/changed', (change) => {
      if (change && typeof change.domain === 'string' && change.domain !== 'workspace') return
      for (const id of Array.from(sessions.keys())) {
        if (isArchived(id)) stopEntry(id, 'archived')
      }
    })
  }

  // Own the in-flight timers: cleared when the plugin stops.
  ctx.effect(() => () => {
    for (const id of Array.from(sessions.keys())) stopEntry(id, 'unload')
    clearReleaseTimers()
  })

  // ---- RPC surface ----
  function publicEntry(e) {
    return {
      sessionId: e.sessionId,
      failures: e.failures,
      reason: e.reason,
      text: e.text,
      paused: !!e.paused,
      phase: e.phase,
      remainingMs: remaining(e),
      failedAt: e.failedAt,
      cooling: !!e.cooling,
      heldCount: Array.isArray(e.heldMessages) ? e.heldMessages.length : 0,
      heldVersion: e.heldVersion || 0,
    }
  }

  function snapshotConfig() {
    return {
      enabled: config.enabled,
      continueText: config.continueText,
      retryIntervalsMinutes: config.retryIntervalsMinutes.slice(),
      capEnabled: config.capEnabled,
      capHours: config.capHours,
      cooldownMinutes: config.cooldownMinutes,
    }
  }

  function snapshot() {
    return { version: VERSION, config: snapshotConfig(), sessions: Array.from(sessions.values()).map(publicEntry) }
  }

  return {
    getState() {
      return snapshot()
    },
    // Full texts of the prompts currently held out of the inbox. Kept out of
    // `getState()` (which every client polls once a second) so a long queued
    // prompt is not re-serialized on each tick; the client asks for it when it
    // has a queue to render and again after each edit.
    getHeld(sessionId) {
      const e = sessions.get(String(sessionId))
      return { ok: true, messages: e ? heldSnapshot(e) : [] }
    },
    // Edit one held prompt in place. This is queue maintenance, NOT a user
    // takeover: the streak, its countdown and the hold all survive. The edited
    // text is what gets re-queued once 「繼續」 succeeds.
    editHeld(sessionId, messageId, text) {
      const id = String(sessionId)
      const e = sessions.get(id)
      if (!e || !Array.isArray(e.heldMessages)) {
        return { ok: false, error: { code: 'not-held', message: 'this session has no held prompts' } }
      }
      const index = e.heldMessages.findIndex((m) => m && m.id != null && String(m.id) === String(messageId))
      if (index < 0) {
        return { ok: false, error: { code: 'not-found', message: 'this prompt is not in the held queue' } }
      }
      const m = e.heldMessages[index]
      const next = typeof text === 'string' ? text : String(text == null ? '' : text)
      // An empty text box may only be saved when the prompt still carries an
      // attachment; an empty prompt would otherwise be re-queued and claimed.
      if (next.trim().length === 0 && !messageHasAttachments(m)) {
        return { ok: false, error: { code: 'empty', message: 'the prompt text cannot be empty' } }
      }
      // Edit a shallow copy rather than the object the inbox handed us: a
      // store may have frozen it (DSH deep-freezes messages at a turn
      // boundary), and mutating a frozen object would throw. The copy keeps
      // the same id and source, so re-queueing it is indistinguishable.
      const edited = { ...m, content: Array.isArray(m.content) ? m.content.slice() : [] }
      if (!replaceMessageText(edited, next)) {
        return { ok: false, error: { code: 'invalid-message', message: 'this prompt cannot be edited' } }
      }
      e.heldMessages[index] = edited
      bumpHeld(e)
      return { ok: true, messages: heldSnapshot(e) }
    },
    pause(sessionId) {
      const id = String(sessionId)
      const e = sessions.get(id)
      if (!e) return { ok: true }
      if (e.paused) return { ok: true }
      if (e.phase !== 'counting') return { ok: true }
      clearTimer(e)
      e.pausedRemainingMs = remaining(e)
      e.paused = true
      return { ok: true }
    },
    resume(sessionId) {
      const id = String(sessionId)
      const e = sessions.get(id)
      if (!e) return { ok: true }
      if (!e.paused) return { ok: true }
      e.paused = false
      e.remainingMs = e.pausedRemainingMs != null ? e.pausedRemainingMs : nextDelayFor(e)
      e.pausedRemainingMs = null
      e.startedAt = null
      e.phase = 'counting'
      arm(e)
      return { ok: true }
    },
    retryNow(sessionId) {
      const id = String(sessionId)
      const e = sessions.get(id)
      if (!e) return { ok: true }
      if (e.phase !== 'counting') return { ok: true }
      clearTimer(e)
      e.paused = false
      e.pausedRemainingMs = null
      e.startedAt = null
      fire(e)
      return { ok: true }
    },
    cancel(sessionId) {
      const id = String(sessionId)
      const e = sessions.get(id)
      if (!e) return { ok: true }
      stopEntry(id, 'cancelled')
      return { ok: true }
    },
  }
}
