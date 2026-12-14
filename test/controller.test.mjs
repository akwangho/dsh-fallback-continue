// dsh-plugin-fallback-continue — controller unit tests (node:test).
//
// Covers the queued-prompt holding behavior:
//   - prompts already queued when the streak arms (or any queued prompt
//     landing later, including user-authored followups) are stashed, never
//     claimed ahead of 「繼續」;
//   - only an explicit STEER (the prompt RPC's `steer` mode, landing in
//     next-step) is a takeover: the streak stops, held prompts are released,
//     and the steered message runs. A normal Enter while the agent is busy is
//     a queued followup, so it waits for 「繼續」 like the rest of the queue;
//   - 「繼續」 is steered with the queue empty; the held prompts stay held while
//     its result is pending and are restored (FIFO, original order) only once
//     it SUCCEEDS — so queued work never runs ahead of a task that has not
//     resumed, and never looks like it vanished;
//   - a real completed turn (and never a content-less completed boundary)
//     releases anything still held;
//   - a blocked turn re-arms the streak (no wedge) and an aborted turn stops
//     the loop;
//   - any other exit (cancel, steer takeover, pause takeover, disable, ...)
//     still releases held prompts so user input is never lost, while archive
//     keeps them dropped.

import test from 'node:test'
import assert from 'node:assert/strict'

import * as pure from '../lib/pure.js'
import { createController } from '../lib/controller.js'

// ---------------------------------------------------------------- harness

function makeMsg(text, kind = 'user') {
  return {
    id: 'm-' + text + '-' + Math.floor(Math.random() * 1e9).toString(36),
    role: 'user',
    content: [{ type: 'text', text }],
    source: { kind, plugin: kind === 'user' ? undefined : 'some-plugin' },
  }
}

// A message with no `source` at all (untyped/programmatic origin). Both these
// and ordinary user followups are queued work held by the insert listener; an
// explicit steer is the only insert that takes over.
function makeNoSourceMsg(text) {
  return {
    id: 'm0-' + text + '-' + Math.floor(Math.random() * 1e9).toString(36),
    role: 'user',
    content: [{ type: 'text', text }],
  }
}

// A minimal fake agent: an inbox with nextTurn/nextStep lists plus
// remove/append/steer/followup recording. When `ctx` is given, steer and
// followup publish `agent/inbox/inserted` synchronously — exactly like the
// real durable inbox, whose splice emits the event during the send itself.
function makeAgent(id, ctx) {
  const agent = {
    id,
    inbox: { nextTurn: [], nextStep: [] },
    session: { append(type, msg) { agent.appended.push({ type, msg }) } },
    appended: [],
    steered: [],
    followed: [],
  }
  agent.inbox.remove = (mid) => {
    for (const key of ['nextTurn', 'nextStep']) {
      const i = agent.inbox[key].findIndex((m) => m && m.id === mid)
      if (i >= 0) { agent.inbox[key].splice(i, 1); return }
    }
  }
  const publish = (m) => { if (ctx) ctx.emit('agent/inbox/inserted', { agent, message: m }) }
  agent.steer = (m) => { agent.inbox.nextStep.push(m); agent.steered.push(m); publish(m) }
  agent.followup = (m) => { agent.inbox.nextTurn.push(m); agent.followed.push(m); publish(m) }
  agent.session.id = id
  return agent
}

function makeCtx() {
  const listeners = new Map()
  const disposers = []
  const ctx = {
    agents: { get: (id) => ctx.agentMap.get(String(id)) },
    agentMap: new Map(),
    getters: {},
    get(key) { return ctx.getters[key] },
    on(event, fn) {
      if (!listeners.has(event)) listeners.set(event, [])
      listeners.get(event).push(fn)
    },
    emit(event, ...args) {
      for (const fn of listeners.get(event) || []) fn(...args)
    },
    inject() {},
    // Capture teardown callbacks so a test can stop the controller. The
    // controller arms real `setTimeout`s, and a default interval is measured in
    // MINUTES — without disposal such a timer would keep the test runner alive
    // long after the assertions passed.
    effect(cb) {
      const dispose = cb()
      if (typeof dispose === 'function') disposers.push(dispose)
      return dispose || (() => {})
    },
    dispose() {
      while (disposers.length > 0) {
        const d = disposers.pop()
        try { d() } catch (_) {}
      }
      listeners.clear()
    },
  }
  return ctx
}

function makeCtrl({ enabled = true, intervals = [0.02], getters = {} } = {}) {
  const ctx = makeCtx()
  ctx.getters = getters

  // Configuration is ordinary DSH plugin Config now (declared volatile in
  // lib/index.js), so the controller receives it the way the Loader passes it:
  // one reference per field, read with `.get()`. Mutating a field here and then
  // dispatching `loader/volatile-update` is exactly how a settings-page edit
  // reaches a running plugin — the values commit into the references WITHOUT a
  // remount, so in-flight countdowns and held queues must survive.
  const values = {
    enabled,
    continueText: pure.DEFAULTS.continueText,
    retryIntervalsMinutes: intervals,
    capEnabled: pure.DEFAULTS.capEnabled,
    capHours: pure.DEFAULTS.capHours,
    cooldownMinutes: pure.DEFAULTS.cooldownMinutes,
  }
  const refs = {}
  for (const [field, value] of Object.entries(values)) refs[field] = { get: () => values[field] }

  const ctrl = createController(ctx, { version: 'test', config: refs })
  ctx.ctrl = ctrl
  ctx.configValues = values
  ctx.setConfig = (patch) => {
    Object.assign(values, patch)
    ctx.emit('loader/volatile-update', [Object.keys(patch)])
  }
  return ctx
}

const turnEnd = (id, turn, kind, data = {}) => ({ type: 'turn/end', id, data: { turn, reason: { kind }, ...data } })

// ---------------------------------------------------------------- pure helper

test('boundaryHasContent: real work counts as content, empty boundary does not', () => {
  assert.equal(pure.boundaryHasContent(turnEnd('s', 1, 'completed', { messages: [makeMsg('x')] })), true)
  assert.equal(pure.boundaryHasContent(turnEnd('s', 1, 'completed', { steps: 2 })), true)
  assert.equal(pure.boundaryHasContent(turnEnd('s', 1, 'completed', { usage: { totalTokens: 12 } })), true)
  assert.equal(pure.boundaryHasContent(turnEnd('s', 1, 'completed', { hadStep: true })), true)
  assert.equal(pure.boundaryHasContent(turnEnd('s', 1, 'completed')), false)
  assert.equal(pure.boundaryHasContent(turnEnd('s', 1, 'completed', { messages: [] })), false)
  assert.equal(pure.boundaryHasContent(turnEnd('s', 1, 'completed', { usage: { totalTokens: 0 } })), false)
  // Unknown shapes are assumed to have content (over-inclusive on purpose).
  assert.equal(pure.boundaryHasContent(null), true)
  assert.equal(pure.boundaryHasContent({ data: 'weird' }), true)
  // Real turn/end payloads carry only { turn, reason }: an empty completed
  // boundary must read as empty so it does not release held prompts, while a
  // max-tokens boundary obviously did work.
  assert.equal(pure.boundaryHasContent({ type: 'turn/end', data: { turn: 3, reason: { kind: 'completed' } } }), false)
  assert.equal(pure.boundaryHasContent({ type: 'turn/end', data: { turn: 3, reason: { kind: 'max-tokens' } } }), true)
})

// ---------------------------------------------------------------- holding

test('a user prompt queued while counting is held, never run before 「繼續」', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)

  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error')) // arm streak
  // An untyped message arrived first and is held (kept out of the inbox).
  const old = makeNoSourceMsg('old queued')
  ctx.emit('agent/inbox/inserted', { agent, message: old })
  assert.equal(ctx.ctrl.getState().sessions[0].heldCount, 1)

  // A normal Enter while busy is a followup into next-turn. The prompt RPC
  // inserts it into the inbox BEFORE the inserted event fires — model it
  // exactly like the real harness, including a late landing after the streak
  // armed. It must be held like any queued prompt, not treated as a takeover:
  // the client may still have believed the failed turn was running.
  const typed = makeMsg('queued while the failure was landing')
  agent.followup(typed)

  assert.equal(ctx.ctrl.getState().sessions.length, 1, 'the streak keeps counting')
  assert.equal(ctx.ctrl.getState().sessions[0].heldCount, 2, 'the followup joins the hold queue')
  assert.deepEqual(agent.inbox.nextTurn, [], 'it cannot be claimed ahead of 「繼續」')
  assert.deepEqual(agent.followed, [typed], 'the only followup is the prompt RPC insertion')
  assert.equal(agent.steered.length, 0, 'no 「繼續」 is sent yet')
})

test('an explicit steer takes over: streak stops, held prompts are released', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)

  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error')) // arm streak
  const old = makeNoSourceMsg('old queued')
  ctx.emit('agent/inbox/inserted', { agent, message: old })
  assert.equal(ctx.ctrl.getState().sessions[0].heldCount, 1)

  // steer mode: the prompt RPC inserts into next-step (not next-turn).
  const steered = makeMsg('I will take it from here')
  agent.steer(steered)

  assert.equal(ctx.ctrl.getState().sessions.length, 0, 'a steer stops the streak')
  assert.deepEqual(agent.inbox.nextStep, [steered], 'the steered message stays claimable')
  assert.deepEqual(agent.inbox.nextTurn, [old], 'the previously held prompt is re-queued')
  assert.deepEqual(agent.followed, [old], 'held prompts are released on takeover')
})

test('regression: a late user followup during the countdown cannot preempt 「繼續」', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)

  // The failed turn has already armed a countdown.
  ctx.emit('session/event', agent.session, turnEnd('s1', 5, 'error'))

  // The prompt RPC lands only AFTER the failure (its admission was still in
  // flight while the client believed the turn was busy). DSH inserts it as an
  // ordinary followup into next-turn.
  const late = makeMsg('1. do the next thing')
  agent.followup(late)
  const st = ctx.ctrl.getState().sessions[0]
  assert.equal(st.phase, 'counting', 'the streak keeps counting')
  assert.equal(st.heldCount, 1, 'the late prompt is queued behind 「繼續」')

  // The followup's wake opened an empty turn; its content-less completed
  // boundary must not release the hold.
  ctx.emit('session/event', agent.session, turnEnd('s1', 6, 'completed'))
  assert.equal(ctx.ctrl.getState().sessions[0].heldCount, 1)
  assert.deepEqual(agent.inbox.nextTurn, [])

  // 「繼續」 is the only input steered; the late prompt stays held.
  ctx.ctrl.retryNow('s1')
  assert.deepEqual(agent.steered.map((m) => m.content[0].text), ['繼續'])
  assert.deepEqual(agent.inbox.nextTurn, [])

  // Once 「繼續」 succeeds, the late prompt is restored in order.
  ctx.emit('session/event', agent.session, turnEnd('s1', 7, 'completed', { usage: { totalTokens: 4 } }))
  assert.deepEqual(agent.inbox.nextTurn, [late])
})

test('a message typed while paused also takes over (pause = manual mode)', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  ctx.ctrl.pause('s1')
  assert.equal(ctx.ctrl.getState().sessions[0].paused, true)

  const typed = makeMsg('manual control')
  agent.inbox.nextTurn.push(typed)
  ctx.emit('agent/inbox/inserted', { agent, message: typed })
  assert.equal(ctx.ctrl.getState().sessions.length, 0, 'paused streak ends on typed input')
  assert.deepEqual(agent.inbox.nextTurn, [typed])
})

test('non-user (plugin) messages are not held', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))

  // Insert first (like the real harness), then notify.
  const plug = makeMsg('internal', 'plugin')
  agent.inbox.nextTurn.push(plug)
  ctx.emit('agent/inbox/inserted', { agent, message: plug })
  assert.equal(agent.inbox.nextTurn.length, 1, 'plugin messages keep normal inbox semantics')
  assert.equal(ctx.ctrl.getState().sessions[0].heldCount, 0)
})

test('inserted hold does nothing without an active streak or when disabled', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)

  // No streak: prompt stays.
  agent.inbox.nextTurn.push(makeMsg('a'))
  ctx.emit('agent/inbox/inserted', { agent, message: agent.inbox.nextTurn[0] })
  assert.equal(agent.inbox.nextTurn.length, 1)

  // Streak, but plugin disabled: prompt stays.
  ctx.setConfig({ enabled: false })
  const b = makeMsg('b')
  agent.inbox.nextTurn.push(b)
  ctx.emit('agent/inbox/inserted', { agent, message: b })
  assert.equal(agent.inbox.nextTurn.length, 2)
})

test('arming the streak sweeps already-queued prompts out of the inbox', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  const q1 = makeMsg('queued 1')
  const q2 = makeMsg('queued 2')
  agent.inbox.nextTurn.push(q1, q2)

  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  assert.deepEqual(agent.inbox.nextTurn, [], 'queue must be swept when the streak arms')
  const st = ctx.ctrl.getState().sessions[0]
  assert.equal(st.heldCount, 2, 'both prompts held (snapshot iteration must not skip)')
})

// -------------------------------------------------- inspecting/editing the hold

test('held prompts are exposed to the UI and can be edited in place', async (t) => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  t.after(() => ctx.dispose())

  const q1 = makeMsg('queued 1')
  const q2 = makeMsg('queued 2')
  agent.inbox.nextTurn.push(q1, q2)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))

  const before = ctx.ctrl.getState().sessions[0]
  assert.equal(before.heldCount, 2)
  assert.equal(typeof before.heldVersion, 'number')

  const held = ctx.ctrl.getHeld('s1')
  assert.deepEqual(held.messages, [
    { id: q1.id, text: 'queued 1', attachments: false },
    { id: q2.id, text: 'queued 2', attachments: false },
  ])

  const edited = ctx.ctrl.editHeld('s1', q1.id, 'queued 1 (edited)')
  assert.equal(edited.ok, true)
  assert.equal(edited.messages[0].text, 'queued 1 (edited)')
  // Editing is queue maintenance, not a takeover: the countdown keeps running
  // with the same hold list.
  const after = ctx.ctrl.getState().sessions[0]
  assert.equal(after.phase, 'counting')
  assert.equal(after.heldCount, 2)
  assert.ok(after.heldVersion > before.heldVersion, 'the UI is told to refetch')

  // The edited text is what gets re-queued once 「繼續」 succeeds. The edit
  // replaces the held object (a store may have frozen the original), keeping
  // its id.
  ctx.ctrl.retryNow('s1')
  assert.equal(agent.steered.length, 1)
  assert.equal(agent.steered[0].content[0].text, '繼續')
  assert.equal(agent.inbox.nextTurn.length, 0, 'the queue stays held while awaiting the result')

  ctx.emit('session/event', agent.session, turnEnd('s1', 2, 'completed', { usage: { totalTokens: 4 } }))
  assert.equal(agent.inbox.nextTurn.length, 2)
  assert.equal(agent.inbox.nextTurn[0].id, q1.id)
  assert.equal(agent.inbox.nextTurn[0].content[0].text, 'queued 1 (edited)')
  assert.equal(agent.inbox.nextTurn[1], q2)
})

test('editing a held prompt works even when the message object is frozen', async (t) => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  t.after(() => ctx.dispose())

  // DSH deep-freezes messages at a turn boundary; the held object may still
  // carry that brand. Editing must copy, not mutate, or it would throw.
  const q = makeMsg('frozen')
  Object.freeze(q.content[0])
  Object.freeze(q.content)
  Object.freeze(q)
  agent.inbox.nextTurn.push(q)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))

  const result = ctx.ctrl.editHeld('s1', q.id, 'thawed')
  assert.equal(result.ok, true)
  assert.equal(result.messages[0].text, 'thawed')

  ctx.ctrl.retryNow('s1')
  assert.equal(agent.inbox.nextTurn.length, 0, 'the queue stays held while awaiting the result')
  ctx.emit('session/event', agent.session, turnEnd('s1', 2, 'completed', { usage: { totalTokens: 2 } }))
  assert.equal(agent.inbox.nextTurn[0].id, q.id)
  assert.equal(agent.inbox.nextTurn[0].content[0].text, 'thawed')
})

test('editing a held prompt rejects empty text unless it still has an attachment', async (t) => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  t.after(() => ctx.dispose())

  const textOnly = makeMsg('text only')
  const withAttachment = {
    id: 'm-attachment',
    role: 'user',
    content: [{ type: 'image', url: 'dsh://img/1' }],
  }
  agent.inbox.nextTurn.push(textOnly, withAttachment)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))

  const empty = ctx.ctrl.editHeld('s1', textOnly.id, '   ')
  assert.equal(empty.ok, false)
  assert.equal(empty.error.code, 'empty')
  assert.equal(textOnly.content[0].text, 'text only', 'a rejected edit changes nothing')

  const attachmentOnly = ctx.ctrl.editHeld('s1', withAttachment.id, '')
  assert.equal(attachmentOnly.ok, true)
  assert.equal(attachmentOnly.messages[1].attachments, true)

  assert.equal(ctx.ctrl.getHeld('nope').messages.length, 0, 'an unknown session has no held prompts')
  assert.equal(ctx.ctrl.editHeld('s1', 'missing', 'x').ok, false)
})

test('the hold survives sending 「繼續」 and only ends when it succeeds', async (t) => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  t.after(() => ctx.dispose())

  const q = makeMsg('queued')
  agent.inbox.nextTurn.push(q)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  ctx.ctrl.retryNow('s1') // 「繼續」 sent, phase -> awaiting
  // Sending 「繼續」 does NOT release the queue any more: the interrupted task
  // has not resumed yet, so the queued prompt stays held (and editable).
  assert.equal(ctx.ctrl.getState().sessions[0].heldCount, 1)
  assert.equal(agent.inbox.nextTurn.length, 0)
  assert.deepEqual(ctx.ctrl.getHeld('s1').messages.map((m) => m.text), ['queued'])
  assert.equal(ctx.ctrl.editHeld('s1', q.id, 'same task, clarified').ok, true)

  // Once 「繼續」 succeeds the hold is over and the queue is re-queued.
  ctx.emit('session/event', agent.session, turnEnd('s1', 2, 'completed', { usage: { totalTokens: 3 } }))
  assert.equal(ctx.ctrl.getHeld('s1').messages.length, 0)
  assert.equal(ctx.ctrl.editHeld('s1', q.id, 'too late').ok, false)
  assert.equal(agent.inbox.nextTurn[0].content[0].text, 'same task, clarified')
})

// ---------------------------------------------------------------- firing

test('fire steers 「繼續」 alone and keeps the queued tasks held until it succeeds', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  const a = makeMsg('queued A')
  const b = makeMsg('queued B')
  agent.inbox.nextTurn.push(a, b)

  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  assert.equal(agent.inbox.nextTurn.length, 0, 'queue is held while the countdown runs')

  // Fire deterministically through the RPC surface instead of waiting out the
  // (short) configured countdown.
  ctx.ctrl.retryNow('s1')
  assert.equal(agent.steered.length, 1)
  assert.equal(agent.steered[0].content[0].text, '繼續')
  assert.deepEqual(agent.inbox.nextStep, [agent.steered[0]], '「繼續」 is the priority input')
  // Sending 「繼續」 only queues the retry — the task has not resumed yet, so the
  // held tasks stay out of the inbox instead of being claimed right behind it.
  assert.deepEqual(agent.inbox.nextTurn, [], 'queued tasks stay held while awaiting the result')
  assert.deepEqual(agent.followed, [], 'nothing is re-queued at send time')
  assert.equal(ctx.ctrl.getState().sessions[0].phase, 'awaiting')
  assert.equal(ctx.ctrl.getState().sessions[0].heldCount, 2, 'the queue is still held')

  // 「繼續」 succeeded (a completed turn with content): the queue comes back,
  // in its original order, for the turns after it.
  ctx.emit('session/event', agent.session, turnEnd('s1', 2, 'completed', { usage: { totalTokens: 7 } }))
  assert.deepEqual(agent.followed, [a, b], 'restored via followup, in order')
  assert.deepEqual(agent.inbox.nextTurn, [a, b], 'queued tasks restored FIFO')
  assert.equal(ctx.ctrl.getState().sessions.length, 0, 'the streak is done')
})

test('a new streak never stashes the in-flight 「繼續」 it steered', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  ctx.ctrl.retryNow('s1') // 「繼續」 sits in next-step, not yet claimed

  // Another failure while that steer is still pending: the new streak holds
  // the queue again, but must never sweep 「繼續」 itself out of next-step —
  // it IS the retry, and re-holding it would duplicate the send.
  ctx.emit('session/event', agent.session, turnEnd('s1', 2, 'error'))
  assert.deepEqual(agent.inbox.nextStep.map((m) => m.content[0].text), ['繼續'])
  assert.equal(ctx.ctrl.getState().sessions[0].heldCount, 0)
})

// ------------------------------------------------------- session format v4
// DSH 0.2+ writes session logs in format v4, whose codec REFUSES the retired
// v3 source wrapper `{ kind: 'plugin', plugin }` ("format v4 message requires a
// producer-owned source kind") on both encode and decode — one such message
// would make the whole session log fail to persist. Everything this plugin
// injects must therefore carry a v4 producer-owned source: notices name
// themselves `plugin:<package>`; the 「繼續」 steer is user-authored
// (`{ kind: 'user' }`) because DSH only advances the Session list position for
// user prompts.

test('the steered 「繼續」 is a user-authored session-format-v4 message', async (t) => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  t.after(() => ctx.dispose())

  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  ctx.ctrl.retryNow('s1')

  assert.equal(agent.steered.length, 1)
  const m = agent.steered[0]
  assert.equal(m.role, 'user')
  assert.ok(m.id && typeof m.id === 'string', 'message carries a stable id')
  assert.deepEqual(m.content, [{ type: 'text', text: '繼續' }])
  // 「繼續」 goes out on the user's behalf: DSH advances a Session's list
  // position ("Last updated") only from user-authored messages, so the steer
  // must carry the typed-prompt source kind. That is still a valid v4
  // producer-owned source, and it does NOT use the retired v3 wrapper.
  assert.deepEqual(m.source, { kind: 'user' })
  assert.equal('plugin' in m.source, false, 'no retired v3 wrapper field')
})

test('the plugin\'s own user-authored 「繼續」 does not count as a takeover', async (t) => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  t.after(() => ctx.dispose())

  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  ctx.ctrl.retryNow('s1')

  // The steer published `agent/inbox/inserted` synchronously; because the
  // message is user-authored that insert would normally stop the streak as a
  // takeover. The mark placed before sending must keep it alive.
  assert.equal(agent.steered.length, 1)
  assert.equal(ctx.ctrl.getState().sessions.length, 1, 'the streak survives its own send')
  assert.equal(ctx.ctrl.getState().sessions[0].phase, 'awaiting')

  // The later claim records the same message in the transcript; consuming the
  // mark must not turn it into a takeover either.
  const m = agent.steered[0]
  ctx.emit('session/event', agent.session, { type: 'user/message', data: m })
  assert.equal(ctx.ctrl.getState().sessions.length, 1, 'the claim is recognized as our own input')
  assert.equal(ctx.ctrl.getState().sessions[0].phase, 'awaiting')
})

test('the 429-cooldown notice is a format-v4 notice with a bounded summary', async (t) => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  // Entering cooldown arms a real (multi-hour) setTimeout. Dispose through the
  // test context so the timer is cleared EVEN IF an assertion below throws —
  // a bare trailing cancel() would be skipped on failure and hang the runner.
  t.after(() => ctx.dispose())

  ctx.emit('agent/error', { agent, turn: 1, error: { status: 429 } })

  assert.equal(agent.appended.length, 1, 'entering cooldown writes one notice')
  const { type, msg } = agent.appended[0]
  assert.equal(type, 'user/message')
  assert.equal(msg.role, 'user')
  assert.deepEqual(msg.source.kind, pure.PLUGIN_SOURCE_KIND)
  assert.deepEqual(msg.source.form, 'notice')
  assert.equal('plugin' in msg.source, false, 'no retired v3 wrapper field')
  // `notice` commits a one-line account bounded at 120 chars (DSH's
  // boundContextSummary contract) while the content keeps the full text.
  assert.ok(msg.source.summary.length <= 120, 'summary is bounded')
  assert.notEqual(msg.source.summary, msg.content[0].text, 'full text stays in the content')
  assert.ok(msg.content[0].text.length > 120, 'content is the unbounded notice text')
  assert.ok(msg.content[0].text.startsWith(msg.source.summary.slice(0, 10)))
})

// A 422 content-safety rejection is terminal: the provider screens the same
// 「繼續」 again, so re-arming the loop only burns retries and leaves the
// session looking "in progress" forever. The turn stays failed; one durable
// notice explains why the plugin stopped.
test('a content-safety 422 stops the loop instead of retrying', (t) => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  t.after(() => ctx.dispose())

  ctx.emit('session/event', agent.session, {
    type: 'turn/end',
    id: 's1',
    data: {
      turn: 1,
      reason: {
        kind: 'error',
        error: { status: 422, message: 'input rejected by content safety screening' },
      },
    },
  })

  assert.equal(ctx.ctrl.getState().sessions.length, 0, 'no countdown is armed')
  assert.equal(agent.steered.length, 0, 'no 「繼續」 is sent')
  assert.equal(agent.appended.length, 1, 'one notice explains the stop')
  const { msg } = agent.appended[0]
  assert.deepEqual(msg.source.kind, pure.PLUGIN_SOURCE_KIND)
  assert.equal(msg.source.form, 'notice')
  assert.match(msg.content[0].text, /422/)
  assert.match(msg.content[0].text, /content safety/)
  assert.match(msg.content[0].text, /不再自動重試/)

  // The stopped session stays stopped: a manual retry cannot revive it.
  ctx.ctrl.retryNow('s1')
  assert.equal(agent.steered.length, 0)
  assert.equal(ctx.ctrl.getState().sessions.length, 0)
})

test('agent/error + turn/end for one content-safety turn write exactly one notice', (t) => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  t.after(() => ctx.dispose())

  const error = { status: 422, message: 'input rejected by content safety screening' }
  ctx.emit('agent/error', { agent, turn: 7, error })
  assert.equal(ctx.ctrl.getState().sessions.length, 0, 'the early signal already stops the loop')

  ctx.emit('session/event', agent.session, {
    type: 'turn/end',
    id: 's1',
    data: { turn: 7, reason: { kind: 'error', error } },
  })

  assert.equal(agent.appended.length, 1, 'the closing turn/end does not duplicate the notice')
  assert.equal(agent.steered.length, 0)
})

test('a content-safety agent/error is not undone by a generic closing turn/end', (t) => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  t.after(() => ctx.dispose())

  ctx.emit('agent/error', {
    agent,
    turn: 9,
    error: { status: 422, message: 'input rejected by content safety screening' },
  })
  // The closing event may only retain a generic message; the terminal turn is
  // already remembered, so it must not re-arm a fresh countdown.
  ctx.emit('session/event', agent.session, {
    type: 'turn/end',
    id: 's1',
    data: { turn: 9, reason: { kind: 'error', error: { message: 'This turn failed' } } },
  })

  assert.equal(ctx.ctrl.getState().sessions.length, 0, 'the stopped turn stays stopped')
  assert.equal(agent.appended.length, 1, 'exactly one stop notice')
  assert.equal(agent.steered.length, 0, 'no 「繼續」 is sent')
})

test('a plain 422 without a content-safety message still retries', (t) => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  t.after(() => ctx.dispose())

  ctx.emit('session/event', agent.session, {
    type: 'turn/end',
    id: 's1',
    data: { turn: 1, reason: { kind: 'error', error: { status: 422, message: 'unprocessable entity' } } },
  })

  assert.equal(ctx.ctrl.getState().sessions.length, 1, 'an ordinary 422 keeps the normal retry loop')
  assert.equal(ctx.ctrl.getState().sessions[0].phase, 'counting')
  assert.equal(agent.appended.length, 0, 'no terminal notice for a retryable failure')
})

test('「繼續」 is claimed first and alone; the held tasks resume only after it succeeds', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  agent.inbox.nextTurn.push(makeMsg('queued A'), makeMsg('queued B'))
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))

  // An idle driver wakes INSIDE steer() and synchronously claims at the turn
  // boundary (all of next-step, then one next-turn — harness claim() order)
  // BEFORE fire() returns. Capture what was claimable then.
  const steer = agent.steer
  let claimedAtSteer = null
  agent.steer = (m) => {
    steer(m)
    const step = agent.inbox.nextStep.splice(0, agent.inbox.nextStep.length)
    const turn = agent.inbox.nextTurn.splice(0, 1)
    claimedAtSteer = [...step, ...turn]
  }

  ctx.ctrl.retryNow('s1')

  // The held tasks were still out of the inbox when the driver woke, so
  // 「繼續」 was the only thing claimable — nothing rides along ahead of it.
  assert.deepEqual(claimedAtSteer.map((m) => m.content[0].text), ['繼續'])
  assert.equal(agent.inbox.nextTurn.length, 0, 'and nothing is queued behind it yet')

  // The continue turn succeeded: now the held tasks are back, in original
  // order, for the turns after it.
  ctx.emit('session/event', agent.session, turnEnd('s1', 2, 'completed', { usage: { totalTokens: 6 } }))
  assert.deepEqual(agent.inbox.nextTurn.map((m) => m.content[0].text), ['queued A', 'queued B'])
  assert.equal(ctx.ctrl.getState().sessions.length, 0)
})

test('queued tasks survive the whole continue cycle and run FIFO after it succeeds', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  const a = makeMsg('queued A')
  const b = makeMsg('queued B')
  agent.inbox.nextTurn.push(a, b)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))

  // Faithful driver boundary: drains ALL of next-step, then one next-turn.
  const claimBoundary = (target) => {
    const batch = agent.inbox.nextStep.splice(0, agent.inbox.nextStep.length)
    if (target === 'next-turn') batch.push(...agent.inbox.nextTurn.splice(0, 1))
    return batch
  }
  // An idle driver wakes synchronously inside steer() and claims before
  // fire() returns.
  const steer = agent.steer
  const steeredBatch = []
  agent.steer = (m) => {
    steer(m)
    steeredBatch.push(claimBoundary('next-turn'))
  }

  ctx.ctrl.retryNow('s1')
  assert.deepEqual(steeredBatch[0].map((m) => m.content[0].text), ['繼續'], '「繼續」 is claimed alone')
  assert.deepEqual(agent.inbox.nextTurn, [], 'the held tasks are still held while awaiting')

  // The continue turn succeeded (content in the turn boundary): the queue is
  // restored, still in its original order.
  ctx.emit('session/event', agent.session, turnEnd('s1', 2, 'completed', { usage: { totalTokens: 3 } }))
  assert.deepEqual(agent.inbox.nextTurn, [a, b], 'both queued tasks are back, in original order')

  // Each following turn claims the next queued task, one per turn, FIFO — and
  // running previously-queued work is not mistaken for a user takeover.
  const first = claimBoundary('next-turn')
  assert.deepEqual(first.map((m) => m.content[0].text), ['queued A'])
  ctx.emit('session/event', agent.session, { type: 'user/message', data: first[0] })
  const second = claimBoundary('next-turn')
  assert.deepEqual(second.map((m) => m.content[0].text), ['queued B'])
  ctx.emit('session/event', agent.session, { type: 'user/message', data: second[0] })

  assert.equal(ctx.ctrl.getState().sessions.length, 0, 'no streak is revived by the restored queue')
  assert.equal(agent.inbox.nextTurn.length, 0, 'nothing is left behind or duplicated')
})

test('a mixed nextStep/nextTurn hold is restored in original claim order', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  const s = makeMsg('steered user')
  const t = makeMsg('queued user')
  agent.inbox.nextStep.push(s) // next-step is claimed before next-turn
  agent.inbox.nextTurn.push(t)

  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  ctx.ctrl.retryNow('s1')
  assert.equal(agent.inbox.nextTurn.length, 0, 'nothing is released at send time')

  ctx.emit('session/event', agent.session, turnEnd('s1', 2, 'completed', { usage: { totalTokens: 1 } }))
  assert.deepEqual(
    agent.inbox.nextTurn.map((m) => m.content[0].text),
    ['steered user', 'queued user'],
    'hold order follows the driver claim priority, so the restore is not inverted',
  )
})

test('a restored queue prompt claimed during a later streak is not a takeover', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  // A USER-typed task queued before the failure: releaseHeld re-inserts it
  // via followup, and the durable inbox publishes `agent/inbox/inserted`
  // synchronously. The restore mark must survive until the claim, or the
  // insert would stash the queue prompt right back into the hold list.
  const a = makeMsg('queued A')
  agent.inbox.nextTurn.push(a)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  ctx.ctrl.retryNow('s1')
  assert.equal(ctx.ctrl.getState().sessions[0].heldCount, 1, 'still held while awaiting')

  // 「繼續」 succeeded → the queued prompt comes back to the inbox.
  ctx.emit('session/event', agent.session, turnEnd('s1', 2, 'completed', { usage: { totalTokens: 2 } }))
  assert.deepEqual(agent.inbox.nextTurn, [a], 'task is back in the queue, in order')

  // Before the driver claims it, a NEW failure arms a new streak. Claiming the
  // restored (user-authored) prompt is queue maintenance, not the human
  // taking the wheel.
  ctx.emit('session/event', agent.session, turnEnd('s1', 3, 'error'))
  ctx.emit('session/event', agent.session, { type: 'user/message', data: a })
  assert.equal(ctx.ctrl.getState().sessions.length, 1, 'the new streak survives the restored claim')

  // Contrast: an explicit steer during the new streak is still a takeover.
  const steered = makeMsg('take over')
  agent.steer(steered)
  assert.equal(ctx.ctrl.getState().sessions.length, 0, 'an explicit steer still stops the streak')
  assert.deepEqual(agent.inbox.nextTurn, [a], 'the held queue is released to the inbox')
})

test('failure while awaiting escalates and keeps holding', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  ctx.ctrl.retryNow('s1')

  const q = makeNoSourceMsg('still queued')
  ctx.emit('agent/inbox/inserted', { agent, message: q })
  assert.equal(agent.inbox.nextTurn.length, 0)

  ctx.emit('session/event', agent.session, turnEnd('s1', 2, 'error')) // turn 2 failed
  const st = ctx.ctrl.getState().sessions[0]
  assert.equal(st.failures, 1)
  assert.equal(st.phase, 'counting')
  assert.equal(st.heldCount, 1, 'prompt stays held across escalation')
})

// ---------------------------------------------------------------- release

test('a real completed turn releases held prompts FIFO via followup', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))

  const q1 = makeNoSourceMsg('first')
  const q2 = makeNoSourceMsg('second')
  ctx.emit('agent/inbox/inserted', { agent, message: q1 })
  ctx.emit('agent/inbox/inserted', { agent, message: q2 })

  ctx.emit('session/event', agent.session, turnEnd('s1', 2, 'completed', { usage: { totalTokens: 5 } }))
  const st = ctx.ctrl.getState()
  assert.equal(st.sessions.length, 0, 'streak resets')
  assert.deepEqual(agent.followed, [q1, q2], 'FIFO release, waking the driver once per message')
  assert.deepEqual(agent.inbox.nextTurn, [q1, q2])
})

test('a content-less completed boundary does NOT release held prompts', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  ctx.emit('agent/inbox/inserted', { agent, message: makeNoSourceMsg('held') })

  ctx.emit('session/event', agent.session, turnEnd('s1', 2, 'completed')) // empty boundary
  const st = ctx.ctrl.getState()
  assert.equal(st.sessions.length, 1, 'streak must stay armed')
  assert.equal(st.sessions[0].heldCount, 1)
  assert.equal(agent.followed.length, 0)
})

test('cancel / user takeover / disable release held prompts; archive drops them', async () => {
  // cancel
  let ctx = makeCtrl()
  let agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  ctx.emit('agent/inbox/inserted', { agent, message: makeNoSourceMsg('q') })
  ctx.ctrl.cancel('s1')
  assert.equal(agent.followed.length, 1, 'cancel re-queues the prompt')
  assert.equal(ctx.ctrl.getState().sessions.length, 0)

  // user takeover (an explicit steer stops the loop and releases the queue)
  ctx = makeCtrl()
  agent = makeAgent('s2', ctx)
  ctx.agentMap.set('s2', agent)
  ctx.emit('session/event', agent.session, turnEnd('s2', 1, 'error'))
  ctx.emit('agent/inbox/inserted', { agent, message: makeNoSourceMsg('q') })
  agent.steer(makeMsg('take over'))
  assert.equal(ctx.ctrl.getState().sessions.length, 0)
  assert.equal(agent.followed.length, 1)

  // disable from the settings page
  ctx = makeCtrl()
  agent = makeAgent('s3', ctx)
  ctx.agentMap.set('s3', agent)
  ctx.emit('session/event', agent.session, turnEnd('s3', 1, 'error'))
  ctx.emit('agent/inbox/inserted', { agent, message: makeNoSourceMsg('q') })
  ctx.setConfig({ enabled: false })
  assert.equal(agent.followed.length, 1)

  // archived: dropped, not released (registry present before controller creation)
  ctx = makeCtrl({ getters: { workspaceRegistry: { archivedSessionIds: ['s4'] } } })
  agent = makeAgent('s4', ctx)
  ctx.agentMap.set('s4', agent)
  ctx.emit('session/event', agent.session, turnEnd('s4', 1, 'error'))
  ctx.emit('agent/inbox/inserted', { agent, message: makeNoSourceMsg('q') })
  ctx.emit('domain/changed')
  assert.equal(ctx.ctrl.getState().sessions.length, 0)
  assert.equal(agent.followed.length, 0, 'archived sessions keep prompts cancelled')
})

test('assistant output while holding resets the streak and releases prompts (A3)', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  ctx.emit('agent/inbox/inserted', { agent, message: makeNoSourceMsg('q') })

  ctx.emit('session/event', agent.session, { type: 'assistant/message', data: {} })
  assert.equal(ctx.ctrl.getState().sessions.length, 0)
  assert.equal(agent.followed.length, 1, 'output means the model is producing again — queue may run')
})

test('max-tokens failures also hold the queue and steer on time', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'max-tokens'))
  ctx.emit('agent/inbox/inserted', { agent, message: makeNoSourceMsg('q') })
  assert.equal(agent.inbox.nextTurn.length, 0)
  ctx.ctrl.retryNow('s1')
  assert.equal(agent.steered.length, 1)
})

test('an agent without inbox/remove falls back to old behavior without crashing', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  delete agent.inbox.remove
  ctx.agentMap.set('s1', agent)
  agent.inbox.nextTurn.push(makeMsg('q'))

  assert.doesNotThrow(() => ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error')))
  assert.equal(agent.inbox.nextTurn.length, 1, 'unholdable environment keeps the prompt pending')
  ctx.ctrl.retryNow('s1')
  assert.equal(agent.steered.length, 1, '「繼續」 still goes out')
})

test('an agent that disappears before firing stops cleanly', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  ctx.agentMap.delete('s1')
  ctx.ctrl.retryNow('s1')
  assert.equal(ctx.ctrl.getState().sessions.length, 0, 'entry removed with stop reason gone')
})

// ---------------------------------------------------------------- robustness

test('a message the inbox refuses to remove is not double-held', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  // Reports the message was NOT removed (e.g. interface drift / stale id).
  agent.inbox.remove = () => false
  const q = makeMsg('stuck')
  agent.inbox.nextTurn.push(q)

  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  const st = ctx.ctrl.getState().sessions[0]
  assert.equal(st.heldCount, 0, 'nothing is held when the inbox kept the message')
  assert.deepEqual(agent.inbox.nextTurn, [q], 'the message stays pending, not copied')
})

test('a held prompt re-inserted by the driver is not double-held', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  const q = makeMsg('queued')
  agent.inbox.nextTurn.push(q)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  assert.equal(ctx.ctrl.getState().sessions[0].heldCount, 1)

  // A pre-step failure calls returnClaims(), which durably prepends
  // `claim.pending` back to next-turn and publishes inserted again. Removal
  // and stashing are idempotent, so the prompt is not held twice (which would
  // later try to re-queue a duplicate id and be dropped).
  agent.inbox.nextTurn.push(q)
  ctx.emit('agent/inbox/inserted', { agent, message: q })
  assert.equal(ctx.ctrl.getState().sessions[0].heldCount, 1, 'still one held copy')
  assert.deepEqual(agent.inbox.nextTurn, [], 'the re-insert is removed again')

  ctx.emit('session/event', agent.session, turnEnd('s1', 2, 'completed', { usage: { totalTokens: 1 } }))
  assert.deepEqual(agent.followed, [q], 'released exactly once')
  assert.deepEqual(agent.inbox.nextTurn, [q])
})

test('a held prompt whose restore fails is retried instead of being lost', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  const q = makeMsg('queued')
  agent.inbox.nextTurn.push(q)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))

  // First re-insert fails (transient): the prompt must stay pending, not vanish.
  const followup = agent.followup
  let failNext = true
  agent.followup = (m) => {
    if (failNext) { failNext = false; throw new Error('transient send failure') }
    followup(m)
  }
  ctx.emit('session/event', agent.session, turnEnd('s1', 2, 'completed', { usage: { totalTokens: 1 } }))
  assert.deepEqual(agent.followed, [], 'the first release attempt failed')
  assert.deepEqual(agent.inbox.nextTurn, [])

  // The stopped streak keeps retrying briefly, so the prompt is not stranded.
  await new Promise((resolve) => setTimeout(resolve, 400))
  assert.deepEqual(agent.followed, [q], 'the retry re-queues the prompt')
  assert.deepEqual(agent.inbox.nextTurn, [q])
  ctx.dispose()
})

test('a burst of restores past the id cap evicts the oldest, not the whole set', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  const msgs = []
  for (let i = 0; i < 257; i++) msgs.push(makeMsg('q' + i))
  agent.inbox.nextTurn.push(...msgs)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error')) // hold all 257
  ctx.emit('session/event', agent.session, turnEnd('s1', 2, 'completed', { usage: { totalTokens: 1 } })) // release all 257 -> the restored-id set hits its cap

  // A later streak must still recognize the second-oldest id as our own
  // restore. A wholesale clear of the id set would have forgotten it and read
  // this claim as a fresh user takeover. (The re-armed streak also holds the
  // whole queue again — a restored prompt is still the user's queue.)
  ctx.emit('session/event', agent.session, turnEnd('s1', 3, 'error'))
  assert.equal(ctx.ctrl.getState().sessions[0].heldCount, 257, 'the new streak holds the queue again')
  assert.equal(agent.inbox.nextTurn.length, 0)
  ctx.emit('session/event', agent.session, { type: 'user/message', data: msgs[1] })
  assert.equal(ctx.ctrl.getState().sessions.length, 1, 'streak survives a burst restore')
})

test('changing the continue text applies to an already-armed streak', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))

  ctx.setConfig({ continueText: 'go on' })
  assert.equal(ctx.ctrl.getState().sessions[0].text, 'go on', 'state reflects the new text')
  ctx.ctrl.retryNow('s1')
  assert.equal(agent.steered[0].content[0].text, 'go on', 'the next send uses the new text')
})

// ---------------------------------------------------------------- blocked / aborted

test('a blocked turn re-arms the streak instead of wedging in awaiting', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  ctx.ctrl.retryNow('s1') // 「繼續」 sent, phase 'awaiting'
  assert.equal(ctx.ctrl.getState().sessions[0].phase, 'awaiting')

  // A pre-step guard (capacity/rate limiter) rejects the claimed 「繼續」:
  // the turn ends 'blocked' with the input dropped. The streak must re-arm.
  ctx.emit('session/event', agent.session, turnEnd('s1', 2, 'blocked'))
  const st = ctx.ctrl.getState().sessions[0]
  assert.ok(st, 'streak must re-arm after a blocked turn — ignoring it would wedge awaiting forever')
  assert.equal(st.failures, 1)
  assert.equal(st.phase, 'counting')
})

test('an aborted turn stops the streak and releases held prompts', async () => {
  const ctx = makeCtrl()
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  ctx.emit('agent/inbox/inserted', { agent, message: makeNoSourceMsg('q') })
  assert.equal(ctx.ctrl.getState().sessions[0].heldCount, 1)

  ctx.emit('session/event', agent.session, turnEnd('s1', 2, 'aborted'))
  assert.equal(ctx.ctrl.getState().sessions.length, 0, 'a cancelled turn ends the loop')
  assert.equal(agent.followed.length, 1, 'held prompts are released on abort')
})

// ------------------------------------------------- volatile Config (v1.11.0)

test('config is read from Loader references, not from a private copy', (t) => {
  // `enabled` false at construction: the loop must stay inert even though a
  // failure event arrives.
  const ctx = makeCtrl({ enabled: false })
  t.after(() => ctx.dispose())
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  assert.equal(ctx.ctrl.getState().sessions.length, 0, 'disabled plugin arms nothing')

  // Enabling must NOT retroactively arm a streak for a failure that already
  // happened: that turn is long over, and firing 「繼續」 at it now would be
  // wrong. The loop arms on the NEXT failure instead.
  ctx.setConfig({ enabled: true })
  assert.equal(ctx.ctrl.getState().sessions.length, 0, 'enabling does not resurrect an old failure')
  assert.equal(ctx.ctrl.getState().config.enabled, true, 'config reflects the committed value')

  ctx.emit('session/event', agent.session, turnEnd('s1', 2, 'error'))
  assert.equal(ctx.ctrl.getState().sessions.length, 1, 'the next failure arms the streak')
})

test('disabling through a volatile commit stops the streak and releases held prompts', (t) => {
  const ctx = makeCtrl()
  t.after(() => ctx.dispose())
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  const queued = makeNoSourceMsg('q')
  agent.inbox.nextTurn.push(queued)
  ctx.emit('agent/inbox/inserted', { agent, message: queued })
  assert.equal(agent.inbox.nextTurn.length, 0, 'queued prompt is held while the streak runs')

  ctx.setConfig({ enabled: false })
  assert.equal(ctx.ctrl.getState().sessions.length, 0, 'streak dropped')
  assert.equal(agent.followed.length, 1, 'held prompt is returned, never lost')
  assert.equal(agent.inbox.nextTurn[0].content[0].text, 'q')
})

test('an in-flight countdown survives a config edit (no remount, no reset)', (t) => {
  const ctx = makeCtrl({ intervals: [5] })
  t.after(() => ctx.dispose())
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))

  const before = ctx.ctrl.getState().sessions[0]
  assert.equal(before.failures, 0)
  assert.equal(before.remainingMs, 5 * 60000, 'first failure uses the first interval slot')

  // A volatile edit re-reads config and re-arms, but must NOT reset the streak
  // to failure #0: the escalation the user already earned is kept.
  ctx.setConfig({ continueText: 'go on' })
  const after = ctx.ctrl.getState().sessions[0]
  assert.equal(after.failures, 0, 'streak position preserved across the edit')
  assert.equal(after.text, 'go on', 'new text adopted')
  assert.ok(after.remainingMs > 0 && after.remainingMs <= 5 * 60000, 'countdown is live again')
})

test('a volatile cooldown edit is picked up by the next send', (t) => {
  const ctx = makeCtrl()
  // The default cooldown is 720 MINUTES; dispose so that timer cannot outlive
  // the test and hold the runner open.
  t.after(() => ctx.dispose())
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  ctx.emit('session/event', agent.session, {
    type: 'turn/end', id: 's1', data: { turn: 1, reason: { kind: 'error', error: { code: 'RATE_LIMIT' } } },
  })
  assert.equal(ctx.ctrl.getState().sessions[0].cooling, true)
  assert.equal(ctx.ctrl.getState().config.cooldownMinutes, 720)

  ctx.setConfig({ cooldownMinutes: 60 })
  assert.equal(ctx.ctrl.getState().config.cooldownMinutes, 60, 'config reflects the committed value')
  const entry = ctx.ctrl.getState().sessions[0]
  assert.equal(entry.remainingMs, 60 * 60000, 'the cooldown countdown uses the new interval')
})

test('a settings/document-updated event for our namespace re-reads config', (t) => {
  const ctx = makeCtrl()
  t.after(() => ctx.dispose())

  // Mutate the reference WITHOUT the Loader event, so the only thing that can
  // make the controller notice is the settings-service notification.
  ctx.configValues.continueText = 'changed underneath'
  assert.equal(ctx.ctrl.getState().config.continueText, pure.DEFAULTS.continueText, 'not observed yet')

  // Another plugin's namespace must not be mistaken for ours.
  ctx.emit('settings/document-updated', 'some-other-plugin', 3)
  assert.equal(ctx.ctrl.getState().config.continueText, pure.DEFAULTS.continueText, 'foreign namespace ignored')

  ctx.emit('settings/document-updated', 'fallback-continue', 4)
  assert.equal(ctx.ctrl.getState().config.continueText, 'changed underneath', 'our namespace re-reads config')
})

test('plain-value config (no references) is accepted, keeping the controller testable', () => {
  const ctx = makeCtx()
  const ctrl = createController(ctx, {
    version: 'test',
    config: { enabled: true, continueText: 'plain', retryIntervalsMinutes: [1], capEnabled: false, capHours: 0, cooldownMinutes: 30 },
  })
  const c = ctrl.getState().config
  assert.equal(c.enabled, true)
  assert.equal(c.continueText, 'plain')
  assert.deepEqual(c.retryIntervalsMinutes, [1])
  assert.equal(c.capEnabled, false)
  assert.equal(c.capHours, 0)
  assert.equal(c.cooldownMinutes, 30)
})

test('a throwing config reference degrades to the default instead of crashing', () => {
  const ctx = makeCtx()
  const ctrl = createController(ctx, {
    version: 'test',
    config: { enabled: { get() { throw new Error('ref exploded') } } },
  })
  assert.equal(ctrl.getState().config.enabled, pure.DEFAULTS.enabled)
})

// ---------------------------------------------------------------- archive
//
// Archiving is the user saying they no longer want that conversation, so it
// cancels the countdown instead of letting it tick on for an hour on a session
// nobody will read. dsh-workspace emits ONLY `domain/changed` for this (there is
// no `session/archived`), and the registry is consulted through a lazy lookup
// because this plugin does not inject it — so a registry that is only provided
// after mount must still cancel the loop.

// The real `domain/changed` payload for an archive: the whole new workspace
// state, with no archive-specific diff for a consumer to read.
const workspaceChange = (archivedSessionIds) => ({
  domain: 'workspace',
  table: '',
  key: '',
  operation: 'put',
  value: { initialized: true, workspaceIds: [], archivedSessionIds, pinnedSessionIds: [] },
})

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

test('archiving mid-countdown cancels it at once — the timer is really cleared', async (t) => {
  // 0.02 min = 1.2s: long enough to show the countdown is gone, short enough
  // that an uncleared timer WOULD have fired by the time we look.
  const ctx = makeCtrl({ intervals: [0.02] })
  t.after(() => ctx.dispose())
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)

  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  ctx.emit('agent/inbox/inserted', { agent, message: makeNoSourceMsg('q') })
  assert.equal(ctx.ctrl.getState().sessions[0].phase, 'counting')
  assert.equal(ctx.ctrl.getState().sessions[0].heldCount, 1)

  // The session is archived while the countdown runs.
  ctx.getters.workspaceRegistry = { archivedSessionIds: ['s1'] }
  ctx.emit('domain/changed', workspaceChange(['s1']))

  assert.equal(ctx.ctrl.getState().sessions.length, 0, 'the countdown is dropped, not just hidden')
  assert.equal(agent.followed.length, 0, 'an archived session keeps its queue cancelled')

  // The decisive assertion: the armed setTimeout is gone. Dropping the entry
  // without clearing the timer would keep 「繼續」 on its way to a dead session.
  await sleep(1400)
  assert.equal(agent.steered.length, 0, 'no 「繼續」 is sent after the archive')
})

test('archiving cancels even when workspaceRegistry arrives AFTER the plugin mounted', async (t) => {
  // The load-order regression: this plugin does not inject workspaceRegistry, so
  // it may mount before dsh-workspace provides it. Reading the service once at
  // construction is what used to disable archive detection for the whole
  // process lifetime — the countdown then ran to completion regardless.
  const ctx = makeCtrl()
  t.after(() => ctx.dispose())
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  assert.equal(ctx.getters.workspaceRegistry, undefined, 'no registry yet at mount time')

  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  assert.equal(ctx.ctrl.getState().sessions.length, 1, 'countdown is running')

  ctx.getters.workspaceRegistry = { archivedSessionIds: ['s1'] }
  ctx.emit('domain/changed', workspaceChange(['s1']))
  assert.equal(ctx.ctrl.getState().sessions.length, 0, 'the late registry still cancels the countdown')

  // A failure that arrives for an archived session must not start a new loop
  // either — same lazy read, same answer.
  ctx.emit('session/event', agent.session, turnEnd('s1', 2, 'error'))
  assert.equal(ctx.ctrl.getState().sessions.length, 0, 'an archived session never re-arms')
  assert.equal(agent.steered.length, 0)
})

test('archiving cancels a paused countdown and an already-sent 「繼續」', async (t) => {
  // Paused: the countdown is frozen but the streak is alive — archiving still
  // ends it, or it would sit there indefinitely waiting for a resume nobody
  // will give.
  let ctx = makeCtrl({ getters: { workspaceRegistry: { archivedSessionIds: [] } } })
  t.after(() => ctx.dispose())
  let agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  ctx.ctrl.pause('s1')
  assert.equal(ctx.ctrl.getState().sessions[0].paused, true)

  ctx.getters.workspaceRegistry = { archivedSessionIds: ['s1'] }
  ctx.emit('domain/changed', workspaceChange(['s1']))
  assert.equal(ctx.ctrl.getState().sessions.length, 0, 'a paused countdown is cancelled too')

  // Awaiting: 「繼續」 is already in the agent, so there is no countdown left —
  // but the streak is still waiting on a result, and an archived session has no
  // result worth waiting for.
  ctx = makeCtrl({ getters: { workspaceRegistry: { archivedSessionIds: [] } } })
  agent = makeAgent('s2', ctx)
  ctx.agentMap.set('s2', agent)
  ctx.emit('session/event', agent.session, turnEnd('s2', 1, 'error'))
  ctx.ctrl.retryNow('s2')
  assert.equal(ctx.ctrl.getState().sessions[0].phase, 'awaiting')

  ctx.getters.workspaceRegistry = { archivedSessionIds: ['s2'] }
  ctx.emit('domain/changed', workspaceChange(['s2']))
  assert.equal(ctx.ctrl.getState().sessions.length, 0, 'awaiting 「繼續」 stops on archive')
  ctx.dispose()
})

test('a workspace change from ANOTHER session leaves the countdown alone', async (t) => {
  const ctx = makeCtrl({ getters: { workspaceRegistry: { archivedSessionIds: ['s9'] } } })
  t.after(() => ctx.dispose())
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))

  ctx.emit('domain/changed', workspaceChange(['s9']))
  assert.equal(ctx.ctrl.getState().sessions.length, 1, 'only the archived session is stopped')

  // A payload with no `domain` (an older host) still gets the full sweep rather
  // than silently skipping the archive.
  ctx.emit('domain/changed', undefined)
  assert.equal(ctx.ctrl.getState().sessions.length, 1, 'a payload-less change sweeps harmlessly')

  // And a change from a different domain is not even looked at.
  ctx.emit('domain/changed', { domain: 'session', table: 'turns', key: 'k', operation: 'put', value: {} })
  assert.equal(ctx.ctrl.getState().sessions.length, 1, 'a foreign domain is ignored')
  assert.doesNotThrow(() => ctx.emit('domain/changed', 'not-an-object'))
})

test('an unreadable registry reads as "not archived" instead of throwing', async (t) => {
  // `requireState()` throws until dsh-workspace finished starting. A registry
  // that blows up must never be mistaken for an archive, or a transient startup
  // window would cancel live countdowns.
  const boom = {
    get archivedSessionIds() { throw new Error('workspace registry is not started yet') },
  }
  const ctx = makeCtrl({ getters: { workspaceRegistry: boom } })
  t.after(() => ctx.dispose())
  const agent = makeAgent('s1', ctx)
  ctx.agentMap.set('s1', agent)
  ctx.emit('session/event', agent.session, turnEnd('s1', 1, 'error'))
  assert.equal(ctx.ctrl.getState().sessions.length, 1, 'the countdown survives an unreadable registry')

  assert.doesNotThrow(() => ctx.emit('domain/changed', workspaceChange(['s1'])))
  assert.equal(ctx.ctrl.getState().sessions.length, 1)
})
