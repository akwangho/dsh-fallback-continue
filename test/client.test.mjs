// dsh-plugin-fallback-continue — client half smoke/regression tests.
//
// The browser half is a `window.__ModuleLoader__` bundle with no bundler, so it
// cannot be imported as a module. This harness evaluates the real source with a
// stub `window` + `require('react')`, drives `apply()` against a fake slots
// service, and renders the REAL registered Pill component. It locks in the
// DSH 0.2 sessions-store contract: `SessionListState` has no `current` field,
// the active conversation is the row retained by `mainView`. When the pill
// resolved `s.current` it rendered nothing, so retry pause/cancel was only
// reachable from the settings page.

import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'

const CLIENT_SRC = readFileSync(new URL('../lib/client.js', import.meta.url), 'utf8')

function makeReact() {
  return {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    useState(init) { return [init, () => {}] },
    // Effects run synchronously so one render is enough to wire the poll.
    useEffect(effect) { effect(); return undefined },
    useRef(value) { return { current: value } },
    useMemo(factory) { return factory() },
    useLayoutEffect() {},
  }
}

// A React stub whose useState/useRef actually persist per component, so a
// functional component can be rendered repeatedly against evolving module
// state — enough to drive the settings page's draft-merge logic.
function makeStatefulReact() {
  const store = new Map()
  let index = 0
  const slot = () => {
    index += 1
    return index
  }
  return {
    createElement(type, props, ...children) {
      return { type, props: props || {}, children }
    },
    beginRender() { index = 0 },
    useState(init) {
      const i = slot()
      if (!store.has(i)) store.set(i, { value: typeof init === 'function' ? init() : init })
      const cell = store.get(i)
      return [cell.value, (update) => { cell.value = typeof update === 'function' ? update(cell.value) : update }]
    },
    useRef(init) {
      const i = slot()
      if (!store.has(i)) store.set(i, { current: init })
      return store.get(i)
    },
    useEffect(effect) { effect(); return undefined },
    useMemo(factory) { return factory() },
    useLayoutEffect() {},
  }
}

// Load the real bundle and capture its factory definition.
function loadBundle(react) {
  let definition = null
  const window = { __ModuleLoader__: { load(def) { definition = def } } }
  const React = react || makeReact()
  const require = (name) => {
    if (name === 'react') return React
    throw new Error('unexpected require: ' + name)
  }
  // eslint-disable-next-line no-new-func
  new Function('window', CLIENT_SRC)(window)
  assert.ok(definition, 'the bundle must call window.__ModuleLoader__.load')
  return { exports: definition.factory(require), React }
}

// Minimal host services `apply()` injects, capturing slot registrations.
// `methods` overrides individual `fallbackContinue/*` endpoints; anything else
// (notably `getState`) falls back to `getState()`.
function makeCtx({ getState, methods }) {
  const registered = []
  const ctx = {
    get(name) {
      if (name === 'connection') return {
        rpc: {
          call: async (_root, endpoint, payload) => {
            const method = String(endpoint).replace(/^fallbackContinue\//, '')
            const handler = methods && methods[method]
            if (handler) return { ok: true, value: await handler((payload && payload.args) || {}) }
            return { ok: true, value: getState() }
          },
        },
      }
      if (name === 'configForms') return {
        get: () => ({
          subscribe() {},
          getSnapshot: () => ({
            status: 'ready',
            value: { enabled: true, continueText: '繼續', retryIntervalsMinutes: [5], capEnabled: true, capHours: 24, cooldownMinutes: 720 },
            writable: true,
          }),
        }),
      }
      if (name === 'slots') return {
        inject(slot, callback) { callback() },
        register(options, component) { registered.push({ options, component }) },
      }
      return undefined
    },
    effect(fn) { return fn() },
    on() {},
  }
  return { ctx, registered }
}

const TICK = () => new Promise((resolve) => setTimeout(resolve, 0))

test('the floating pill renders for the main-view session in DSH 0.2', async (t) => {
  // subscribePoll arms a real interval; stub it so the test process can exit.
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  globalThis.setInterval = () => 0
  globalThis.clearInterval = () => {}
  t.after(() => {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  })

  const { exports, React } = loadBundle()
  assert.equal(typeof exports.apply, 'function')
  // 'remote' is deliberately NOT injected: every host call rides the raw
  // connection.rpc string endpoint, and an unused hard service dependency
  // would fail the mount on a build that does not provide it.
  assert.deepEqual(exports.inject, ['slots', 'connection', 'configForms'])

  const { ctx, registered } = makeCtx({
    getState: () => ({
      version: 'test',
      config: { enabled: true, continueText: '繼續', retryIntervalsMinutes: [5], capEnabled: true, capHours: 24, cooldownMinutes: 720 },
      sessions: [{ sessionId: 's1', failures: 0, phase: 'counting', remainingMs: 65000, paused: false, heldCount: 0, text: '繼續' }],
    }),
  })
  exports.apply(ctx)

  const pill = registered.find((r) => r.options.id === 'fallback-continue-pill')
  assert.ok(pill, 'the pill must register into shell.overlay')

  // DSH 0.2 session-list snapshot: NO `current`; the open session is the row
  // retained by the main view.
  const listState = {
    ids: ['s1', 's2'],
    byId: {
      s1: { id: 's1', displayTitle: 'open', blank: false, retainedBy: { mainView: 1 } },
      s2: { id: 's2', displayTitle: 'other', blank: false, retainedBy: {} },
    },
  }
  const useSessions = (selector) => selector(listState)

  // First render wires the poll; the RPC resolves on the next tick.
  pill.component({ useSessions })
  await TICK()
  await TICK()
  const tree = pill.component({ useSessions })

  assert.ok(tree, 'the pill must render while its session retries')
  assert.match(JSON.stringify(tree), /fbc-pill/)
  assert.match(JSON.stringify(tree.children), /⏳/)
  assert.match(JSON.stringify(tree.children), /繼續/)
})

test('the current-session selector prefers the legacy `current` field when present', async (t) => {
  const realSetInterval = globalThis.setInterval
  globalThis.setInterval = () => 0
  globalThis.clearInterval = () => {}
  t.after(() => { globalThis.setInterval = realSetInterval })

  const { exports } = loadBundle()
  const { ctx, registered } = makeCtx({
    getState: () => ({
      version: 'test',
      sessions: [{ sessionId: 's9', failures: 0, phase: 'awaiting', remainingMs: null, paused: false, heldCount: 0, text: '繼續' }],
    }),
  })
  exports.apply(ctx)
  const pill = registered.find((r) => r.options.id === 'fallback-continue-pill')

  // Legacy host shape: `current` is a plain id.
  const useSessions = (selector) => selector({ current: 's9', byId: { s9: { id: 's9', retainedBy: {} } } })
  pill.component({ useSessions })
  await TICK()
  await TICK()
  const tree = pill.component({ useSessions })
  assert.ok(tree, 'legacy current still resolves the session')
  assert.match(JSON.stringify(tree.children), /已送出/)
})

// ------------------------------------------------------- settings draft merge
//
// The draft is controlled by the Host form, but a text field keeps a local
// copy until Save. Regression: every snapshot change used to reset the WHOLE
// draft, so saving one field (or any host-side commit) silently wiped what
// the user was typing in another field.

test('a snapshot change adopts clean fields but never wipes a field being edited', async (t) => {
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  globalThis.setInterval = () => 0
  globalThis.clearInterval = () => {}
  t.after(() => {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  })

  const React = makeStatefulReact()
  const { exports } = loadBundle(React)

  const v1 = { enabled: true, continueText: '繼續', retryIntervalsMinutes: [5, 10], capEnabled: true, capHours: 24, cooldownMinutes: 720 }
  let snapshot = { status: 'ready', value: { ...v1 }, writable: true }
  let listener = null
  const form = {
    subscribe(l) { listener = l; return () => { listener = null } },
    getSnapshot: () => snapshot,
    set: async () => true,
  }
  const registered = []
  const ctx = {
    get(name) {
      if (name === 'connection') {
        return { rpc: { call: async () => ({ ok: true, value: { version: 'test', config: { ...v1 }, sessions: [] } }) } }
      }
      if (name === 'configForms') return { get: () => form }
      if (name === 'slots') {
        return { inject(slot, cb) { cb() }, register(o, c) { registered.push({ options: o, component: c }) } }
      }
      return undefined
    },
    effect(fn) { return fn() },
    on() {},
  }
  exports.apply(ctx)
  const page = registered.find((r) => r.options.id === 'fallback-continue')
  assert.ok(page, 'the settings section must register')

  const findInput = (tree, match) => {
    const walk = (node) => {
      if (node == null || typeof node !== 'object') return null
      if (node.type === 'input' && match(node)) return node
      for (const child of node.children || []) {
        const hit = walk(child)
        if (hit) return hit
      }
      return null
    }
    return walk(tree)
  }

  // First render wires the poll; the RPC resolves on the next tick.
  React.beginRender()
  page.component({})
  await TICK()
  await TICK()

  React.beginRender()
  let tree = page.component({})
  const intervals = findInput(tree, (n) => n.props.value === '5,10')
  assert.ok(intervals, 'the intervals input renders the Host value')

  // The user types a new schedule (a local, unsaved edit)…
  intervals.props.onChange({ target: { value: '9,9' } })

  // …and the Host then commits a change to a DIFFERENT field (the toggle).
  snapshot = { status: 'ready', value: { ...v1, enabled: false }, writable: true }
  assert.ok(listener, 'the settings form subscription is wired')
  listener()
  // The stub runs effects during render; one pass applies the merge, the
  // next renders the merged draft (real React defers this automatically).
  React.beginRender()
  page.component({})
  React.beginRender()
  tree = page.component({})

  assert.ok(findInput(tree, (n) => n.props.value === '9,9'),
    'the unsaved intervals edit survives the snapshot change')
  const enabled = findInput(tree, (n) => n.props.type === 'checkbox')
  assert.equal(enabled.props.checked, false, 'the clean enabled field adopts the Host value')

  // Once the Host confirms the edited value, the field is clean again and
  // later snapshots keep adopting the other fields.
  snapshot = { status: 'ready', value: { ...v1, enabled: false, retryIntervalsMinutes: [9, 9] }, writable: true }
  listener()
  React.beginRender()
  page.component({})
  React.beginRender()
  tree = page.component({})
  assert.ok(findInput(tree, (n) => n.props.value === '9,9'), 'the confirmed value stays')

  snapshot = { status: 'ready', value: { ...v1, enabled: true, retryIntervalsMinutes: [9, 9] }, writable: true }
  listener()
  React.beginRender()
  page.component({})
  React.beginRender()
  tree = page.component({})
  assert.ok(findInput(tree, (n) => n.props.value === '9,9'), 'the confirmed value still renders')
  assert.equal(findInput(tree, (n) => n.props.type === 'checkbox').props.checked, true,
    'a later snapshot still adopts clean fields')
})

// --------------------------------------------------- session-row badge seats
//
// Regression: a Session counting down to an automatic 「繼續」 looked exactly
// like a finished one in the sidebar — only the bright green "done" dot, with
// no way to tell the two apart without opening the Session. The old badge was
// attached by matching the row's title text, which DSH 0.2 broke because the
// title is no longer a direct child of the `[role=treeitem]` row. The shipped
// `sidebar.session.row.trailing` / `.hover` seats now own the marker, so every
// listed Session (focused or not) can show the countdown.

test('the sidebar row seats render the countdown marker for every listed session', async (t) => {
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  globalThis.setInterval = () => 0
  globalThis.clearInterval = () => {}
  t.after(() => {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  })

  const { exports } = loadBundle()
  const { ctx, registered } = makeCtx({
    getState: () => ({
      version: 'test',
      config: { enabled: true, continueText: '繼續', retryIntervalsMinutes: [5], capEnabled: true, capHours: 24, cooldownMinutes: 720 },
      sessions: [
        { sessionId: 's1', failures: 1, phase: 'counting', remainingMs: 65000, paused: false, heldCount: 0, text: '繼續' },
        { sessionId: 's2', failures: 0, phase: 'awaiting', remainingMs: null, paused: false, heldCount: 0, text: '繼續' },
      ],
    }),
  })
  exports.apply(ctx)

  const trailing = registered.find((r) => r.options.name === 'sidebar.session.row.trailing')
  const hover = registered.find((r) => r.options.name === 'sidebar.session.row.hover')
  assert.ok(trailing, 'the badge must register into the per-row trailing seat')
  assert.ok(hover, 'the hover card must repeat the countdown')
  assert.equal(trailing.options.name, 'sidebar.session.row.trailing')
  assert.equal(hover.options.name, 'sidebar.session.row.hover')

  // First render wires the poll; the RPC resolves on the next tick.
  assert.equal(trailing.component({ sessionId: 's1' }), null,
    'nothing renders before the host state arrives')
  await TICK()
  await TICK()

  const counting = trailing.component({ sessionId: 's1' })
  assert.ok(counting, 'a counting session renders a marker')
  assert.equal(counting.props.role, 'img')
  assert.match(counting.props.className, /fbc-session-badge/)
  assert.doesNotMatch(counting.props.className, /fbc-session-badge-await/)
  assert.equal(counting.children[0], '⏳')
  assert.match(counting.props['aria-label'], /正等待自動送出/)
  assert.match(counting.props['aria-label'], /1:05/)
  assert.match(counting.props['aria-label'], /#2/)

  // A session outside the fallback wait list renders nothing in its row.
  assert.equal(trailing.component({ sessionId: 's3' }), null)

  const awaiting = trailing.component({ sessionId: 's2' })
  assert.ok(awaiting)
  assert.match(awaiting.props.className, /fbc-session-badge-await/)
  assert.equal(awaiting.children[0], '✓')
  assert.match(awaiting.props['aria-label'], /已送出「繼續」/)

  const card = hover.component({ sessionId: 's1' })
  assert.ok(card, 'the hover card carries the same detail while the row icon is hidden')
  assert.match(JSON.stringify(card), /fbc-hover-status/)
  assert.match(JSON.stringify(card), /⏳/)

  // The row's native "done" dot is suppressed while the countdown badge is
  // present; otherwise the green light and the hourglass contradict each other.
  assert.match(CLIENT_SRC, /'\[role="treeitem"\]\[data-fbc-waiting\] > span:first-child \{ visibility: hidden; \}'/)
  assert.match(CLIENT_SRC, /row\.setAttribute\('data-fbc-waiting', ''\)/)
  assert.match(CLIENT_SRC, /row\.removeAttribute\('data-fbc-waiting'\)/)
})

// ------------------------------------------------- held queue (v1.13.0)
//
// While the countdown runs the host holds queued prompts out of the agent
// inbox, so the conversation showed an hourglass and no trace of the queue.
// The composer dock now brings the queue back where it belongs and lets the
// user edit a prompt without stopping the streak.

const findNode = (tree, match) => {
  const walk = (node) => {
    if (Array.isArray(node)) {
      for (const child of node) {
        const hit = walk(child)
        if (hit) return hit
      }
      return null
    }
    if (node == null || typeof node !== 'object') return null
    if (match(node)) return node
    for (const child of node.children || []) {
      const hit = walk(child)
      if (hit) return hit
    }
    return null
  }
  return walk(tree)
}

test('the composer dock lists held prompts and edits them in place', async (t) => {
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  globalThis.setInterval = () => 0
  globalThis.clearInterval = () => {}
  t.after(() => {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  })

  const React = makeStatefulReact()
  const { exports } = loadBundle(React)

  let held = [
    { id: 'm1', text: 'queued one', attachments: false },
    { id: 'm2', text: 'queued two', attachments: true },
  ]
  const calls = []
  const { ctx, registered } = makeCtx({
    getState: () => ({
      version: 'test',
      config: { enabled: true, continueText: '繼續', retryIntervalsMinutes: [5], capEnabled: true, capHours: 24, cooldownMinutes: 720 },
      sessions: [{ sessionId: 's1', failures: 0, phase: 'counting', remainingMs: 65000, paused: false, heldCount: held.length, heldVersion: 1, text: '繼續' }],
    }),
    methods: {
      getHeld: async (args) => {
        calls.push(['getHeld', args])
        return { ok: true, messages: held }
      },
      editHeld: async (args) => {
        calls.push(['editHeld', args])
        held = held.map((m) => (m.id === args.messageId ? { ...m, text: args.text } : m))
        return { ok: true, messages: held }
      },
    },
  })
  exports.apply(ctx)

  const dock = registered.find((r) => r.options.name === 'conversation.composer.dock')
  assert.ok(dock, 'the held queue registers above the composer')
  assert.equal(dock.options.name, 'conversation.composer.dock')

  // First render wires the poll; the RPC resolves on the next tick. The second
  // render sees the host state (heldCount > 0) and asks for the held texts, so
  // one more tick is needed before they can be rendered.
  React.beginRender()
  dock.component({ sessionId: 's1' })
  await TICK()
  await TICK()
  React.beginRender()
  dock.component({ sessionId: 's1' })
  await TICK()
  await TICK()

  React.beginRender()
  let tree = dock.component({ sessionId: 's1' })
  assert.ok(tree, 'the dock renders while prompts are held')
  assert.match(JSON.stringify(tree), /排隊提示詞/)
  assert.match(JSON.stringify(tree), /queued one/)
  assert.match(JSON.stringify(tree), /queued two/)
  assert.match(JSON.stringify(tree), /含附件/)
  assert.ok(calls.some((c) => c[0] === 'getHeld' && c[1].sessionId === 's1'))

  // Open the editor for the first prompt.
  const editButton = findNode(tree, (n) => n.type === 'button' && n.children[0] === '編輯')
  assert.ok(editButton, 'each held prompt offers an edit button')
  React.beginRender()
  editButton.props.onClick()
  React.beginRender()
  tree = dock.component({ sessionId: 's1' })
  const textarea = findNode(tree, (n) => n.type === 'textarea')
  assert.ok(textarea, 'editing a prompt shows a textarea')
  assert.equal(textarea.props.value, 'queued one')

  React.beginRender()
  textarea.props.onChange({ target: { value: 'queued one (edited)' } })
  React.beginRender()
  tree = dock.component({ sessionId: 's1' })
  const saveButton = findNode(tree, (n) => n.type === 'button' && n.children[0] === '儲存')
  assert.ok(saveButton, 'the editor offers Save')

  React.beginRender()
  saveButton.props.onClick()
  await TICK()
  await TICK()

  const editCall = calls.find((c) => c[0] === 'editHeld')
  assert.deepEqual(editCall[1], { sessionId: 's1', messageId: 'm1', text: 'queued one (edited)' })

  React.beginRender()
  tree = dock.component({ sessionId: 's1' })
  assert.match(JSON.stringify(tree), /queued one \(edited\)/, 'the edited text is shown')
})

test('the floating pill advertises how many prompts are held back', async (t) => {
  const realSetInterval = globalThis.setInterval
  const realClearInterval = globalThis.clearInterval
  globalThis.setInterval = () => 0
  globalThis.clearInterval = () => {}
  t.after(() => {
    globalThis.setInterval = realSetInterval
    globalThis.clearInterval = realClearInterval
  })

  const { exports } = loadBundle()
  const { ctx, registered } = makeCtx({
    getState: () => ({
      version: 'test',
      config: { enabled: true, continueText: '繼續', retryIntervalsMinutes: [5], capEnabled: true, capHours: 24, cooldownMinutes: 720 },
      sessions: [{ sessionId: 's1', failures: 0, phase: 'counting', remainingMs: 65000, paused: false, heldCount: 2, heldVersion: 3, text: '繼續' }],
    }),
    methods: {
      getHeld: async () => ({ ok: true, messages: [] }),
    },
  })
  exports.apply(ctx)
  const pill = registered.find((r) => r.options.id === 'fallback-continue-pill')
  const useSessions = (selector) => selector({
    byId: { s1: { id: 's1', retainedBy: { mainView: 1 } } },
  })

  pill.component({ useSessions })
  await TICK()
  await TICK()
  const tree = pill.component({ useSessions })
  assert.ok(tree)
  const text = JSON.stringify(tree)
  assert.match(text, /⏳/)
  assert.match(text, /📝 2 排隊/)
  assert.match(text, /fbc-pill-queue/)
})
