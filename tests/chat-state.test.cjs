// Run with node --test tests/chat-state.test.cjs. No WebView, server or application database required.
const assert = require('node:assert/strict')
const test = require('node:test')
const { readFileSync } = require('node:fs')
const { resolve } = require('node:path')
const { setImmediate: flush } = require('node:timers/promises')
const ts = require('typescript')
const pinia = require('pinia')
const vue = require('vue')
const { parse } = require('vue/compiler-sfc')

const ok = (data) => ({ code: 0, data })
const failed = { code: 1, msg: 'failed' }
const chat = (id, unreadNum = 0) => ({
  id,
  peerId: id,
  sessionId: id,
  userId: 'me',
  unreadNum,
  peerIsTop: false,
  peerIsMute: false
})
const msg = (id, sessionId = 'B') => ({ id, fromId: sessionId, sessionId, createdAt: '2026-10-11 12:00:01' })

function setup(t) {
  pinia.setActivePinia(pinia.createPinia())
  const scope = vue.effectScope()
  t.after(() => scope.stop())
  const authInfo = { userId: 'me' }
  const api = {
    applyApi: {},
    userBadgeApi: {},
    noticeApi: {},
    chatApi: {},
    userApi: {},
    groupApi: {},
    contactsApi: {},
    messageApi: {},
    avCallApi: {},
    robotApi: { listRobots: async () => ok([]) }
  }
  const desktop = {}
  const lifecycle = {}
  const badges = { cleared: [], clearContactsBadge(code) { this.cleared.push(code) } }
  const livekit = {}
  const voice = { durationSec: vue.ref(0), cancel() {}, stop: async () => ({ durationSec: 1 }) }
  const media = {}
  const db = vue.reactive({ syncingMessages: false, historyRevisionBySession: {} })
  const i18n = { t: (key) => key }
  const events = { emit: async () => {} }
  const modules = {
    pinia,
    '@tauri-apps/api/event': events,
    'vue-i18n': { useI18n: () => i18n },
    '@/services/i18n': { global: i18n },
    '@/api': api,
    '@/stores/app/homeNavBadge': { useHomeNavBadgeStore: () => badges },
    '@/utils/desktop/window.ts': desktop,
    '@/utils/desktop/window': desktop,
    '@/services/livekitCall': livekit,
    '@/utils/message/session': { buildSessionId: (id) => id },
    '@/router': { currentRoute: { value: { path: '/home/message' } } },
    '@/constants/common': { SceneType: { User: 'user', Group: 'group' } },
    '@/stores/user/user': { useUserStore: () => ({ authInfo }) },
    '@/stores/chat/chatDetached': { useChatDetachedStore: () => ({ isDetached: () => false, attach() {} }) },
    '@/stores/message/messageDb': { useMessageDbStore: () => db },
    '@/utils/file/nativeFileDrop': { initOsFileDropListener: async () => {} },
    '@/composables/useVoiceRecorder': { useVoiceRecorder: () => voice, buildVoiceFileName: () => 'voice.webm' },
    '@/utils/message/messageMediaUpload': media,
    '@/stores/message/messageUpload': { useMessageUploadStore: () => ({ clearProgress() {} }) }
  }

  // Execute real setup and Pinia actions, with the desktop integrations left unmounted.
  function load(path, props, bindings) {
    const file = readFileSync(resolve(__dirname, '../src', path), 'utf8')
    const source = bindings ? parse(file).descriptor.scriptSetup.content + '\nexport { ' + bindings + ' }' : file
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, esModuleInterop: true }
    })
    const env = {
      ref: vue.ref,
      shallowRef: vue.shallowRef,
      HTMLElement: class {},
      computed: vue.computed,
      reactive: vue.reactive,
      watch: vue.watch,
      nextTick: vue.nextTick,
      requestAnimationFrame: (fn) => fn(),
      defineProps: () => props,
      defineEmits: () => () => {},
      defineExpose: () => {},
      onMounted(fn) { lifecycle.mount = fn },
      onBeforeUnmount(fn) { lifecycle.unmount = fn },
      onActivated(fn) { lifecycle.activate = fn },
      onDeactivated(fn) { lifecycle.deactivate = fn },
      window: { $message: { error() {} } }
    }
    const passive = new Proxy({}, { get: (_, key) => (key.startsWith('use') ? () => ({}) : undefined) })
    const exports = {}
    const run = new Function('require', 'exports', ...Object.keys(env), outputText)
    scope.run(() => run((id) => modules[id] ?? passive, exports, ...Object.values(env)))
    return exports
  }

  for (const path of [
    'utils/common/time',
    'utils/message/messageSend',
    'stores/message/sendingMessages',
    'stores/user/peerInfo',
    'stores/user/name',
    'stores/chat/chat',
    'stores/message/messageForward'
  ]) {
    modules['@/' + path] = load(path + '.ts')
  }
  const store = modules['@/stores/chat/chat'].useChatStore()
  const contacts = (modules['@/stores/user/contacts'] = load('stores/user/contacts.ts')).useContactsStore()
  modules['@/constants/apply'] = load('constants/apply.ts')
  modules['@/constants/userBadge'] = load('constants/userBadge.ts')
  store.chatList = [chat('A'), chat('B', 3)]
  return {
    ...api,
    modules,
    lifecycle,
    contacts,
    badges,
    events,
    store,
    db,
    load,
    authInfo,
    media,
    pending: modules['@/stores/message/sendingMessages'].useSendingMessagesStore(),
    forwards: modules['@/stores/message/messageForward'].useMessageForwardStore(),
    desktop,
    livekit,
    peer: modules['@/stores/user/peerInfo'].usePeerInfoStore(),
    names: modules['@/stores/user/name'].useNameStore()
  }
}

test('deleting the last chat on mobile accepts a legacy null list, then a new message restores it', async (t) => {
  const { store, chatApi, desktop, db } = setup(t)
  desktop.closeChatSessionWindow = async () => {}
  store.chatList = [chat('B')]
  store.selectedChatId = 'B'
  chatApi.list = async () => failed
  assert.equal(await store.loadList(), false)
  assert.equal(store.chatList.length, 1)
  chatApi.list = async () => ok(null)
  await store.reconcileUnread('B', 'B')
  assert.equal(store.chatList.length, 0)
  assert.equal(store.selectedChatId, '')
  const refreshed = Promise.withResolvers()
  db.syncMessagesFromCloud = async () => {}
  chatApi.list = async () => {
    refreshed.resolve()
    return ok([{ ...chat('B', 1), id: 'new', lastMsgContent: msg('123') }])
  }
  store.onReceiveMessage(msg('123'))
  await refreshed.promise
  await flush()
  assert.equal(store.chatList[0].id, 'new')
  assert.equal(store.chatList[0].unreadNum, 1)
})

test('remote deletion closes only sessions confirmed missing by the latest server list', async (t) => {
  const { store, chatApi, desktop } = setup(t)
  const closed = []
  desktop.closeChatSessionWindow = async (id) => closed.push(id)
  store.selectedChatId = 'B'
  chatApi.list = async () => ok([chat('A')])
  const first = store.reconcileUnread('A', 'A')
  await store.reconcileUnread('B', 'B')
  await first
  assert.deepEqual(closed, ['B'])
  assert.equal(store.selectedChatId, '')
  assert.equal(store.chatList[0].id, 'A')
})

test('request cards distinguish outgoing, group approvals and repeat taps', async (t) => {
  const { load, applyApi, contactsApi } = setup(t)
  const card = (item) =>
    load('components/Contacts/detail/ContactsApplyCard.vue', { item }, 'peerId, outgoing, decide')
  const group = card({ id: 'g', type: 'group', userId: 'b', peerId: 'room', status: 'wait' })
  assert.equal(group.peerId.value, 'b')
  const sent = card({ id: 'f', type: 'friend', userId: 'me', peerId: 'b', status: 'wait' })
  assert.equal(sent.outgoing.value, true)
  assert.equal(sent.peerId.value, 'b')
  const jobs = []
  contactsApi.groupList = async () => ok([])
  for (const key of ['agreeGroup', 'agreeFriend', 'cancel', 'reject']) {
    applyApi[key] = async ({ applyId }) => {
      jobs.push([key, applyId])
      return ok()
    }
  }
  await Promise.all([group.decide('agree'), group.decide('reject')])
  await group.decide('reject')
  await sent.decide('agree')
  await sent.decide('cancel')
  assert.deepEqual(jobs, [['agreeGroup', 'g'], ['cancel', 'f']])
})

test('group notices and approvals share a badge only after both calls succeed while active', async (t) => {
  const { load, lifecycle, contacts, badges, modules, applyApi, noticeApi } = setup(t)
  modules['@/composables/useContactInbox'] = load('composables/useContactInbox.ts')
  let attempts = 0
  let checks = 0
  badges.refreshContactsBadges = async () => checks++
  noticeApi.listGroup = async () => ok([{ id: '1', extra: {}, createdAt: '2026-10-01' }])
  applyApi.groupList = async () => ++attempts === 1 ? failed : ok([{ id: '1', createdAt: '2026-10-02' }])
  const page = load('components/Contacts/detail/ContactsGroupNotice.vue', {}, 'list')
  lifecycle.mount()
  await flush()
  assert.equal(page.list.value.length, 1)
  assert.deepEqual(badges.cleared, [])
  assert.equal(checks, 1)
  contacts.groupNoticeRevision++
  await flush()
  assert.equal(page.list.value.length, 2)
  assert.ok(page.list.value[1].extra)
  assert.deepEqual(badges.cleared, ['group-notion'])
  lifecycle.deactivate()
  contacts.groupNoticeRevision++
  await flush()
  assert.equal(attempts, 2)
})

test('badge snapshots cannot undo a read or leak into a subsequent login', async (t) => {
  const { load, authInfo, userBadgeApi } = setup(t)
  const badges = load('stores/app/homeNavBadge.ts').useHomeNavBadgeStore()
  const snapshot = ok([{ badgeCode: 'group-notion', unreadCount: 2 }, { badgeCode: 'new-friend', unreadCount: 1 }])
  userBadgeApi.list = async () => snapshot
  const pending = badges.refreshContactsBadges()
  badges.clearContactsBadge('group-notion')
  await pending
  assert.equal(badges.counts.contacts, 1)
  const stale = badges.refreshContactsBadges()
  authInfo.token = 'new'
  await stale
  assert.equal(badges.counts.contacts, 1)
  await badges.refreshContactsBadges()
  assert.equal(badges.counts.contacts, 3)
})

test('only active contact inbox consumes updates, and a late HTTP response cannot resurrect a waiting request', async (t) => {
  const { load, lifecycle, contacts, badges, modules, applyApi } = setup(t)
  modules['@/composables/useContactInbox'] = load('composables/useContactInbox.ts')
  const slow = Promise.withResolvers()
  let count = 0
  applyApi.friendList = async () => ++count === 1 ? slow.promise : ok([{ id: 'f', status: 'cancel' }])
  const page = load('components/Contacts/detail/ContactsNewFriend.vue', {}, 'list')
  lifecycle.mount()
  lifecycle.activate()
  assert.equal(count, 1)
  contacts.friendRequestRevision++
  await flush()
  slow.resolve(ok([{ id: 'f', status: 'wait' }]))
  await flush()
  assert.equal(page.list.value[0]?.status, 'cancel')
  assert.deepEqual(badges.cleared, ['new-friend'])
  lifecycle.deactivate()
  contacts.friendRequestRevision++
  await flush()
  assert.equal(count, 2)
  lifecycle.activate()
  await flush()
  assert.equal(count, 3)
})

const own = (id, extra = {}) => ({
  ...msg(id),
  fromId: 'me',
  toId: 'B',
  msgType: 'text',
  content: { text: 'hello' },
  ...extra
})

async function deliveryView(t, history = [], group = false) {
  const ctx = setup(t)
  const { db, load } = ctx
  db.loadMessagesFromDb = async (sessionId, page, limit, _type, _dates, _keyword, before) => {
    const descending = history.filter((m) => m.sessionId === sessionId).reverse()
    const available = before ? descending.filter((m) => m.id < before.id) : descending.slice((page - 1) * limit)
    return { records: available.slice(0, limit), page, hasMore: available.length >= limit }
  }
  db.saveMessages = async () => {}
  db.replaceLocalWithServer = async () => {}
  db.saveFailedMessage = async () => null
  const props = vue.reactive({ chat: { ...chat('B'), sceneType: group ? 'group' : 'user' } })
  if (group) ctx.groupApi.listMembers = async () => ok([])
  const view = load(
    'components/Chat/ChatSession.vue',
    props,
    'messages,appendMessage,stageLocalMessage,dispatchSendMessage,onLoadMore,hasMore,pendingNewCount,messageListRef,loadInitialMessages,onDeleteMessage,messageBubbleActions'
  )
  await flush()
  const ids = () => view.messages.value.map((m) => m.id)
  const send = (id) => {
    const item = view.stageLocalMessage(own(id, { status: 'sending' }))
    return view.dispatchSendMessage(item.id, { sessionId: 'B', content: item.content, msgType: item.msgType }, 'B', 'B')
  }
  return { ...ctx, view, ids, props, send }
}

test('text send associates its local id with the reply and the WebSocket echo', async (t) => {
  const { messageApi, view, ids, send } = await deliveryView(t)
  const request = Promise.withResolvers()
  let key
  messageApi.sendMsg = (body) => {
    key = body.clientMsgId
    return request.promise
  }
  const sending = send('local-1')
  const delivered = own('100', { clientMsgId: key })
  view.appendMessage(delivered)
  request.resolve(ok(delivered))
  await sending
  assert.equal(key, 'local-1')
  assert.deepEqual(ids(), ['100'])
  assert.equal(view.messages.value[0].renderKey, 'local-1')
})

test('returning to a session between the echo and HTTP completion shows one confirmed message', async (t) => {
  const history = []
  const { messageApi, props, ids, send } = await deliveryView(t, history)
  const request = Promise.withResolvers()
  messageApi.sendMsg = () => request.promise
  const sending = send('local-1')
  history.push(own('101', { clientMsgId: 'local-1' }))
  props.chat = chat('A')
  await flush()
  props.chat = chat('B')
  await flush()
  const before = ids()
  request.resolve(ok(history[0]))
  await sending
  assert.deepEqual([before, ids()], [['101'], ['101']])
})

test('HTTP timeout cannot downgrade a message already confirmed by a push', async (t) => {
  const { messageApi, view, ids, send } = await deliveryView(t)
  const request = Promise.withResolvers()
  messageApi.sendMsg = () => request.promise
  const sending = send('local-1')
  view.appendMessage(own('101', { clientMsgId: 'local-1' }))
  request.reject(new Error('network timeout'))
  const result = await sending
  assert.deepEqual(ids(), ['101'])
  assert.equal(result, '101')
  assert.notEqual(view.messages.value[0].status, 'failed')
})

test('database confirmation wins a race with saving a timeout and an unrelated device message stays visible', async (t) => {
  const { messageApi, view, db, ids, send } = await deliveryView(t)
  db.saveFailedMessage = async () => own('101', { clientMsgId: 'local-1' })
  messageApi.sendMsg = async () => failed
  const sending = send('local-1')
  view.appendMessage(own('100', { clientMsgId: 'local-device2' }))
  await sending
  assert.deepEqual(ids(), ['100', '101'])
})

test('a late push replaces a local failure but never matches a different sender', async (t) => {
  const { messageApi, view, ids, send } = await deliveryView(t)
  messageApi.sendMsg = async () => failed
  await send('local-1')
  assert.equal(view.messages.value[0].status, 'failed')
  view.appendMessage({ ...msg('100'), clientMsgId: 'local-1' })
  assert.ok(ids().includes('local-1'))
  view.appendMessage(own('101', { clientMsgId: 'local-1' }))
  assert.deepEqual(ids(), ['100', '101'])
})

test('different files with coinciding names and sizes retain separate local sends across reloads', async (t) => {
  const file = (id, url, extra) =>
    own(id, { msgType: 'file', content: { fileName: 'log.txt', fileSize: 100, fileUrl: url }, ...extra })
  const { view, ids } = await deliveryView(t, [file('100', 'old')])
  view.stageLocalMessage(file('local-1', 'new', { status: 'sending' }))
  await view.loadInitialMessages()
  assert.deepEqual(ids(), ['100', 'local-1'])
})

test('messages delivered out of order appear in history order, with duplicate deliveries ignored', async (t) => {
  const { view, ids } = await deliveryView(t)
  for (const id of ['103', '103', '101', '102']) view.appendMessage(msg(id))
  assert.deepEqual(ids(), ['101', '102', '103'])
})

test('scrolled-up group counts different senders, ignoring duplicate deliveries and own messages', async (t) => {
  const { view } = await deliveryView(t, [], true)
  view.messageListRef.value = { isAtBottom: () => false, scrollToBottom() {} }
  for (const id of ['101', '102', '102'])
    view.appendMessage({ ...msg(id), sceneType: 'group', fromId: 'member' + id, toId: 'B' })
  await flush()
  assert.equal(view.pendingNewCount.value, 2)
  view.appendMessage(own('103'))
  await flush()
  assert.equal(view.pendingNewCount.value, 0)
})

test('deleting a loaded row cannot move the next history boundary', async (t) => {
  const history = Array.from({ length: 41 }, (_, i) => msg(String(101 + i)))
  const { view, ids } = await deliveryView(t, history)
  view.messageBubbleActions.deleteMessage = (_, hooks) => {
    hooks.onBeforeDelete()
    history.pop()
  }
  view.onDeleteMessage(view.messages.value.at(-1))
  await view.onLoadMore()
  assert.ok(ids().includes('121'))
  await view.onLoadMore()
  assert.equal(ids().length, 40)
  assert.equal(view.hasMore.value, false)
})

test('silent catch-up merges more than one page without dropping earlier history or scrolling', async (t) => {
  const history = Array.from({ length: 41 }, (_, i) => msg(String(101 + i)))
  const { view, db, ids } = await deliveryView(t, history)
  await view.onLoadMore()
  let jumps = 0
  view.messageListRef.value = {
    isAtBottom: () => false,
    scrollToBottom() {
      jumps++
    }
  }
  history.push(...Array.from({ length: 224 }, (_, i) => msg(String(142 + i))))
  db.historyRevisionBySession.B = 1
  await flush()
  await view.onLoadMore()
  assert.equal(jumps, 0)
  assert.deepEqual(
    ids(),
    Array.from({ length: 265 }, (_, i) => String(101 + i))
  )
})

test('forwarding reconciles a timeout with the same send id and does not publish a second failure', async (t) => {
  const { messageApi, forwards, db, ids, pending } = await deliveryView(t)
  let key
  messageApi.sendMsg = async (body) => {
    key = body.clientMsgId
    return failed
  }
  db.saveFailedMessage = async () => own('100', { clientMsgId: key })
  const result = await forwards.forwardToPeer({ peerId: 'B', sceneType: 'user' }, own('090'), 'me')
  await flush()
  assert.match(key ?? '', /^local-/)
  assert.equal(result, true)
  assert.deepEqual(ids(), ['100'])
  assert.equal(pending.getMessages('B').length, 0)
})

test('confirmed HTTP sends survive a failed local write and still return their server id', async (t) => {
  const { db, view, messageApi, send, ids } = await deliveryView(t)
  messageApi.sendMsg = async () => ok(own('100', { clientMsgId: 'local-1' }))
  db.replaceLocalWithServer = async () => {
    throw new Error('write failed')
  }
  const result = await send('local-1')
  assert.equal(result, '100')
  assert.deepEqual(ids(), ['100'])
  assert.notEqual(view.messages.value[0].status, 'failed')
})
test('a forward with only local persistence failing stays confirmed in the live chat', async (t) => {
  const { db, forwards, ids, messageApi, pending } = await deliveryView(t)
  messageApi.sendMsg = async (p) => ok(own('100', { clientMsgId: p.clientMsgId }))
  db.replaceLocalWithServer = async () => {
    throw new Error('write failed')
  }
  const sent = await forwards.forwardToPeer({ peerId: 'B', sceneType: 'user' }, own('050'), 'me')
  await flush()
  assert.equal(sent, true)
  assert.deepEqual(ids(), ['100'])
  assert.equal(pending.getMessages('B').length, 0)
})

test('a silent catch-up that resolves after a chat switch cannot merge stale history', async (t) => {
  const { db, view, props, ids } = await deliveryView(t, [msg('101')])
  const delayed = Promise.withResolvers()
  let begun = false
  db.loadMessagesFromDb = async (session) => {
    if (session === 'A') return { records: [msg('300', 'A')], page: 1, hasMore: false }
    begun = true
    return delayed.promise
  }
  db.historyRevisionBySession.B = 1
  await flush()
  props.chat = chat('A')
  await flush()
  delayed.resolve({ records: [msg('102')], page: 1, hasMore: false })
  await flush()
  assert.equal(begun, true)
  assert.deepEqual(ids(), ['300'])
})
test('a catch-up during an outstanding first page cannot leave a silent gap', async (t) => {
  const { db, view, ids } = await deliveryView(t, [])
  const delayed = Promise.withResolvers()
  let first = true
  db.loadMessagesFromDb = async () => {
    if (first) {
      first = false
      return delayed.promise
    }
    return { records: [msg('102'), msg('101')], page: 1, hasMore: false }
  }
  const initial = view.loadInitialMessages()
  db.historyRevisionBySession.B = 1
  await flush()
  delayed.resolve({ records: [msg('101')], page: 1, hasMore: false })
  await initial
  await flush()
  assert.deepEqual(ids(), ['101', '102'])
})

test('HTTP completion during a stale first-page read survives reopening the same chat', async (t) => {
  const { view, db, send, messageApi, props, ids } = await deliveryView(t)
  const req = Promise.withResolvers(),
    first = Promise.withResolvers()
  messageApi.sendMsg = () => req.promise
  const waiting = send('local-1')
  props.chat = chat('A')
  await flush()
  db.loadMessagesFromDb = () => first.promise
  props.chat = chat('B')
  await flush()
  req.resolve(ok(own('101', { clientMsgId: 'local-1' })))
  await waiting
  first.resolve({ records: [], page: 1, hasMore: false })
  await flush()
  assert.deepEqual(ids(), ['101'])
})
for (const success of [true, false]) {
  test(
    'independent chat reopened during HTTP receives the ' + (success ? 'success' : 'failure') + ' outcome',
    async (t) => {
      const { load, events, send, messageApi, props } = await deliveryView(t)
      const req = Promise.withResolvers()
      messageApi.sendMsg = () => req.promise
      const waiting = send('local-1')
      props.chat = chat('A')
      const independent = load(
        'components/Chat/ChatSession.vue',
        vue.reactive({ chat: chat('B') }),
        'messages,appendMessage'
      )
      await flush()
      events.emit = async (_, message) => independent.appendMessage(message)
      req.resolve(success ? ok(own('101', { clientMsgId: 'local-1' })) : failed)
      await waiting
      await flush()
      assert.deepEqual(
        independent.messages.value.map((m) => [m.id, m.status]),
        success ? [['101', undefined]] : [['local-1', 'failed']]
      )
    }
  )
}

test('history repairs a failed boundary row after switching away and back in the same second', async (t) => {
  const history = [own('local-1', { status: 'failed', clientMsgId: 'local-1' })]
  const { props, db, ids, view } = await deliveryView(t, history)
  props.chat = chat('A')
  await flush()
  props.chat = chat('B')
  await flush()
  assert.deepEqual(ids(), ['local-1'])
  history.splice(
    0,
    1,
    msg('098'),
    own('099', { clientMsgId: 'local-1' }),
    ...Array.from({ length: 200 }, (_, i) => msg(String(100 + i)))
  )
  db.historyRevisionBySession.B = 1
  await flush()
  assert.deepEqual(
    ids(),
    history.slice(1).map((item) => item.id)
  )
  assert.notEqual(view.messages.value[0].status, 'failed')
  await view.onLoadMore()
  assert.deepEqual(
    ids(),
    history.map((item) => item.id)
  )
})

test('out-of-order inserts use a binary search without re-sorting prior messages', async (t) => {
  const { view, ids } = await deliveryView(t)
  let reads = 0
  view.messages.value = Array.from({ length: 500 }, (_, i) => ({
    ...msg(String(1000 + i * 2)),
    get createdAt() {
      reads++
      return '2026-10-11 12:00:01'
    }
  }))
  view.appendMessage(msg('1501'))
  assert.deepEqual(ids().slice(250, 253), ['1500', '1501', '1502'])
  assert.ok(reads < 50, 'read timestamps ' + reads + ' times')
})

test('active tab confirms only the latest displayed server message after quotes finish', async (t) => {
  const { store, view } = await deliveryView(t, [msg('101')])
  const calls = []
  store.confirmDisplayed = (id, message) => calls.push([id, message.id])
  const list = vue.reactive({ displayMessages: [] })
  view.messageListRef.value = list
  store.selectedChatId = 'B'
  await flush()
  assert.deepEqual(calls, [])
  list.displayMessages = [msg('101'), own('local-1', { status: 'failed' }), msg('robot-stream-1')]
  await flush()
  assert.deepEqual(calls, [['B', '101']])
  store.selectedChatId = 'A'
  await flush()
  list.displayMessages = [msg('102')]
  await flush()
  assert.equal(calls.length, 1)
  store.selectedChatId = 'B'
  await flush()
  assert.deepEqual(calls.at(-1), ['B', '102'])
})

test('compiled message rows reuse unchanged siblings and invalidate a patched message', async (t) => {
  const { load } = setup(t)
  const { compileScript, compileTemplate } = require('vue/compiler-sfc')
  const filename = resolve(__dirname, '../src/components/Message/MessageList/index.vue')
  const descriptor = parse(readFileSync(filename, 'utf8'), { filename }).descriptor
  const bindingMetadata = compileScript(descriptor, { id: 'rows' }).bindings
  const { code } = compileTemplate({
    filename,
    id: 'rows',
    source: descriptor.template.content,
    isProd: true,
    compilerOptions: { bindingMetadata }
  })
  const { outputText } = ts.transpileModule(code, {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS }
  })
  const compiled = {}
  new Function('require', 'exports', outputText)(() => ({ ...vue, resolveComponent: (name) => ({ name }) }), compiled)
  const list = load(
    'components/Message/MessageList/index.vue',
    { messages: [] },
    'displayMessages,displayRows,i18n,getQuotedMessage,onScroll,isSelf,isPlainBubble,isSendFailed,getFailReason,onDeleteMessage,t,SceneType,MessageQuotePreview,userStore'
  )
  const cache = [],
    state = vue.proxyRefs(list)
  const rows = () =>
    compiled
      .render({}, cache, {}, state)
      .children.default()[0]
      .children[0].children.map((fragment) => fragment.children[1])
  state.displayMessages = [own('100'), own('101')]
  const a = rows()
  state.displayMessages = [...state.displayMessages, own('102')]
  const b = rows()
  assert.ok(a[0] === b[0] && a[1] === b[1])
  state.displayMessages = [own('100', { content: { text: 'updated' } }), ...state.displayMessages.slice(1)]
  const c = rows()
  assert.ok(b[0] !== c[0] && b[1] === c[1])
})

test('only uncertain send outcomes request server verification before displaying failure', async (t) => {
  const { db, messageApi, send } = await deliveryView(t)
  const checks = []
  db.saveFailedMessage = async (_, verifyServer) => {
    checks.push(verifyServer)
    return null
  }
  messageApi.sendMsg = async () => Promise.reject(new Error('Timeout'))
  await send('local-1')
  messageApi.sendMsg = async () => failed
  await send('local-2')
  messageApi.sendMsg = async () => ({ code: 403, msg: 'blocked' })
  await send('local-3')
  messageApi.sendMsg = async () => ({ code: 504, msg: 'Gateway timeout' })
  await send('local-4')
  assert.deepEqual(checks, [true, true, false, true])
})

test('a pending lookup cannot stall forwarding to other recipients', async (t) => {
  const { db, messageApi, forwards } = await deliveryView(t)
  const calls = []
  let finish
  messageApi.sendMsg = async (body) => {
    calls.push(body.clientMsgId)
    return calls.length === 1 ? failed : ok(own('108', { clientMsgId: body.clientMsgId, toId: 'C' }))
  }
  db.saveFailedMessage = async (m, verify, onPending) => {
    const pending = new Promise((resolve) => {
      finish = () => resolve(own('107', { clientMsgId: m.id }))
    })
    onPending?.()
    return pending
  }
  const queued = forwards.forward(
    ['B', 'C'].map((peerId) => ({ peerId, sceneType: 'user' })),
    own('090')
  )
  await flush()
  const count = calls.length
  finish()
  await queued
  assert.equal(count, 2)
  assert.equal(new Set(calls).size, 2)
})

test('a stale failure cannot update a new login of the same user', async (t) => {
  const { db, messageApi, send, view, authInfo } = await deliveryView(t)
  messageApi.sendMsg = async () => failed
  db.saveFailedMessage = async () => {
    authInfo.token = 'replacement'
    return null
  }
  await send('local-1')
  assert.notEqual(view.messages.value[0]?.status, 'failed')
})

test('history still allows paging when the first refreshed batch ends exactly at the old boundary', async (t) => {
  const history = [msg('100')]
  const { db, ids, view } = await deliveryView(t, history)
  history.unshift(msg('099'))
  history.push(...Array.from({ length: 199 }, (_, i) => msg(String(i + 101))))
  db.historyRevisionBySession.B = 1
  await flush()
  await view.onLoadMore()
  assert.deepEqual(
    ids(),
    history.map((item) => item.id)
  )
})

test('quote prefetch shares a pending lookup, discards stale responses and recovers after SQLite errors', async (t) => {
  const { load, db } = setup(t)
  const list = load(
    'components/Message/MessageList/index.vue',
    { messages: [] },
    'prefetchQuotedMessages,getQuotedMessage'
  )
  const request = Promise.withResolvers()
  let calls = 0
  db.getMessagesByIds = () => {
    calls++
    return request.promise
  }
  const source = [own('101', { quoteMsgId: '100' })]
  const a = list.prefetchQuotedMessages(source)
  const b = list.prefetchQuotedMessages([...source, msg('102')])
  request.resolve(new Map([['100', msg('100')]]))
  await Promise.all([a, b])
  assert.equal(calls, 1)
  assert.equal(list.getQuotedMessage('100').id, '100')
  const next = [own('103', { quoteMsgId: '099' })]
  db.getMessagesByIds = async () => new Map([['099', msg('099')]])
  const stale = list.prefetchQuotedMessages(next)
  await list.prefetchQuotedMessages([])
  await stale
  assert.equal(list.getQuotedMessage('099'), null)
  const errors = t.mock.method(console, 'error', () => {})
  db.getMessagesByIds = async () => {
    throw new Error('SQLite busy')
  }
  await assert.doesNotReject(list.prefetchQuotedMessages(next))
  assert.equal(errors.mock.callCount(), 1)
  db.getMessagesByIds = async () => new Map([['099', msg('099')]])
  await list.prefetchQuotedMessages(next)
  assert.equal(list.getQuotedMessage('099').id, '099')
})

test('failed pin restores the target after sorting', async (t) => {
  const { store, chatApi } = setup(t)
  chatApi.top = async () => failed
  store.toggleTop('B', true)
  assert.equal(store.chatList[0].id, 'B')
  await flush()
  assert.equal(store.chatList.find((row) => row.id === 'B').peerIsTop, false)
})

test('failed mute ignores array positions changed by incoming messages', async (t) => {
  const { store, chatApi } = setup(t)
  chatApi.mute = async () => failed
  store.chatList[0].peerIsMute = true
  store.toggleMute('B', true)
  store.onReceiveMessage(msg('1'))
  await flush()
  assert.deepEqual(
    store.chatList.map((row) => [row.id, row.peerIsMute]),
    [
      ['B', false],
      ['A', true]
    ]
  )
})

test('older failure cannot undo the last successful toggle', async (t) => {
  const { store, chatApi } = setup(t)
  const first = Promise.withResolvers()
  const replies = [first.promise, Promise.resolve(ok()), Promise.resolve(ok())]
  chatApi.mute = () => replies.shift()
  store.toggleMute('B', true)
  store.toggleMute('B', false)
  store.toggleMute('B', true)
  await flush()
  first.resolve(failed)
  await flush()
  assert.equal(store.chatList[1].peerIsMute, true)
})

for (const [result, expected] of [
  [ok(), 1],
  [failed, 4]
]) {
  test('delayed markRead code ' + result.code + ' preserves newer unread messages', async (t) => {
    const { store, chatApi } = setup(t)
    chatApi.markRead = async () => result
    const done = store.markRead('B')
    store.onReceiveMessage(msg('4'))
    await done
    assert.equal(store.chatList.find((row) => row.id === 'B').unreadNum, expected)
  })
}

test('a second successful markRead supersedes earlier failure', async (t) => {
  const { store, chatApi } = setup(t)
  const first = Promise.withResolvers()
  chatApi.markRead = () => first.promise
  const earlier = store.markRead('B')
  store.onReceiveMessage(msg('4'))
  chatApi.markRead = async () => ok()
  const later = store.markRead('B')
  first.resolve(failed)
  await Promise.all([earlier, later])
  assert.equal(store.chatList[0].unreadNum, 0)
})

test('markRead sends the displayed server id, never a temporary local id', async (t) => {
  const { store, chatApi } = setup(t)
  const requests = []
  chatApi.markRead = async (body) => {
    requests.push(body)
    return ok()
  }
  const row = store.chatList[1]
  row.lastMsgContent = msg('1999999999999999999')
  await store.markRead('B')
  row.unreadNum = 2
  row.lastMsgContent = msg('local-123')
  await store.markRead('B')
  assert.deepEqual(requests, [{ chatId: 'B', lastReadId: '1999999999999999999' }, { chatId: 'B' }])
})

test('late list cannot restore unread after a successful overlapping read', async (t) => {
  const { store, chatApi } = setup(t)
  const request = Promise.withResolvers()
  chatApi.list = () => request.promise
  chatApi.markRead = async () => ok()
  const pending = store.loadList()
  await store.markRead('B')
  request.resolve(ok([chat('B', 3)]))
  await pending
  assert.equal(store.chatList[0].unreadNum, 0)
})

test('list containing latest push preserves server count and ignores replay after refresh', async (t) => {
  const { store, chatApi } = setup(t)
  chatApi.list = async () => ok([{ ...chat('B', 9), lastMsgContent: msg('1006') }])
  const pending = store.loadList()
  store.onReceiveMessage(msg('1006'))
  await pending
  store.onReceiveMessage(msg('1006'))
  assert.equal(store.chatList[0].unreadNum, 9)
})

test('older full sync still runs against the latest list if a second refresh finishes first', async (t) => {
  const { store, db, chatApi } = setup(t)
  const request = Promise.withResolvers()
  let synced
  db.syncAllMessagesFromCloud = (ids) => {
    synced = ids
    return { complete: true, latest: new Map() }
  }
  chatApi.list = () => request.promise
  const pending = store.loadList(true)
  chatApi.list = async () => ok([chat('C')])
  await store.loadList()
  request.resolve(ok([chat('B')]))
  await pending
  assert.deepEqual(synced, ['C'])
  assert.deepEqual(
    store.chatList.map((row) => row.id),
    ['C']
  )
})

test('expired account responses do not update the list or start a sync', async (t) => {
  const { store, chatApi, authInfo, db } = setup(t)
  chatApi.list = async () => ok([chat('stale')])
  db.syncAllMessagesFromCloud = () => assert.fail('stale sync')
  const list = store.loadList(true)
  authInfo.userId = 'new'
  store.chatList = []
  await list
  assert.equal(store.chatList.length, 0)
})

test('late snapshot and duplicate pushes do not rewind the preview or count twice', async (t) => {
  const { store, chatApi } = setup(t)
  const b = { ...chat('B', 3), lastMsgContent: msg('999999999999999999') }
  chatApi.list = async () => ok([b])
  const list = store.loadList()
  store.onReceiveMessage(msg('1000000000000000000'))
  await list
  assert.equal(store.chatList[0].unreadNum, 4)
  store.onReceiveMessage(msg('1000000000000000000'))
  store.onReceiveMessage(msg('999999999999999999'))
  await flush()
  assert.equal(store.chatList[0].lastMsgContent.id, '1000000000000000000')
  assert.equal(store.chatList[0].unreadNum, 4)
})

test('out-of-order arrivals recover the unread count without replacing the latest preview', async (t) => {
  const { store, chatApi } = setup(t)
  let requests = 0
  chatApi.list = async () => {
    requests++
    return ok([chat('A'), { ...chat('B', 6), lastMsgContent: msg('1003') }])
  }
  store.onReceiveMessage(msg('1003'))
  store.onReceiveMessage(msg('1002'))
  store.onReceiveMessage(msg('1001'))
  await flush()
  const row = store.chatList.find((item) => item.id === 'B')
  assert.equal(row.unreadNum, 6)
  assert.equal(row.lastMsgContent.id, '1003')
  assert.equal(requests, 1)
})

test('an older push already counted by the server cannot increment the snapshot twice', async (t) => {
  const { store, chatApi } = setup(t)
  chatApi.list = async () => ok([{ ...chat('B', 2), lastMsgContent: msg('1003') }])
  await store.loadList()
  store.onReceiveMessage(msg('1002'))
  await flush()
  assert.equal(store.chatList[0].unreadNum, 2)
  assert.equal(store.chatList[0].lastMsgContent.id, '1003')
})

test('out-of-order messages arriving while a count request runs trigger one more reconciliation', async (t) => {
  const { store, chatApi } = setup(t)
  const first = Promise.withResolvers()
  chatApi.list = () => first.promise
  store.onReceiveMessage(msg('1003'))
  store.onReceiveMessage(msg('1002'))
  await flush()
  chatApi.list = async () => ok([{ ...chat('B', 7), lastMsgContent: msg('1004') }])
  store.onReceiveMessage(msg('1001'))
  store.onReceiveMessage(msg('1004'))
  first.resolve(ok([{ ...chat('B', 5), lastMsgContent: msg('1003') }]))
  await flush()
  assert.equal(store.chatList[0].unreadNum, 7)
  assert.equal(store.chatList[0].lastMsgContent.id, '1004')
})

test('previous page cannot leak into the selected chat or release its pagination lock', async (t) => {
  const { load, db } = setup(t)
  const page = (id, n) => ({ records: [msg(id + n, id)], page: n, hasMore: true })
  const a = Promise.withResolvers(),
    b = Promise.withResolvers()
  db.loadMessagesFromDb = async (id, n) => (n === 1 ? page(id, 1) : (id === 'A' ? a : b).promise)
  const props = vue.reactive({ chat: chat('A') })
  const view = load('components/Chat/ChatSession.vue', props, 'messages, page, loadingMore, onLoadMore')
  await flush()
  const previous = view.onLoadMore()
  props.chat = chat('B')
  await flush()
  const current = view.onLoadMore()
  a.resolve(page('A', 2))
  await previous
  assert.deepEqual(
    view.messages.value.map((row) => row.id),
    ['B1']
  )
  assert.equal(view.page.value, 1)
  assert.equal(view.loadingMore.value, true)
  b.resolve(page('B', 2))
  await current
  assert.equal(view.page.value, 2)
  assert.equal(view.loadingMore.value, false)
})

test('a message received during the first page query remains visible exactly once', async (t) => {
  const { load, db } = setup(t)
  const request = Promise.withResolvers()
  db.loadMessagesFromDb = () => request.promise
  const props = vue.reactive({ chat: chat('B') })
  const view = load('components/Chat/ChatSession.vue', props, 'messages, appendMessage')
  view.appendMessage(msg('2'))
  view.appendMessage(msg('3'))
  request.resolve({ records: [msg('2'), msg('1')], page: 1 })
  await flush()
  assert.deepEqual(
    view.messages.value.map((item) => item.id),
    ['1', '2', '3']
  )
})

test('a delayed voice call cannot ring the next chat', async (t) => {
  const { load, db, livekit, avCallApi, desktop } = setup(t)
  db.loadMessagesFromDb = async () => ({ records: [], page: 1 })
  const request = Promise.withResolvers()
  livekit.ensureLivekitEnabled = () => request.promise
  avCallApi.inviteUser = async (body) => ok({ sessionId: body.userId })
  let call
  desktop.createCallWindow = (payload) => {
    call = payload
  }
  const props = vue.reactive({ chat: chat('A') })
  const view = load('components/Chat/ChatSession.vue', props, 'onStartCall')
  view.onStartCall('audio')
  props.chat = chat('B')
  request.resolve()
  await flush()
  assert.equal(call.peerId, 'A')
  assert.equal(call.sessionId, 'A')
  assert.equal(call.chatSessionId, 'A')
})

test('profile call keeps the original contact while LiveKit starts', async (t) => {
  const { load, userApi, livekit, avCallApi, desktop } = setup(t)
  userApi.getUserInfo = async ({ userId }) => ok({ username: userId })
  const request = Promise.withResolvers()
  livekit.ensureLivekitEnabled = () => request.promise
  avCallApi.inviteUser = async (body) => ok({ sessionId: body.userId })
  let call
  desktop.createCallWindow = (payload) => {
    call = payload
  }
  const props = vue.reactive({ userId: 'A' })
  const view = load('components/Contacts/detail/ContactsFriendProfile.vue', props, 'onStartAudioCall')
  await flush()
  view.onStartAudioCall()
  props.userId = 'B'
  request.resolve()
  await flush()
  assert.equal(call.peerId, 'A')
  assert.equal(call.sessionId, 'A')
  assert.equal(call.displayName, 'A')
})

test('late name and profile results cannot overwrite the saved remark', async (t) => {
  const { names, peer, userApi } = setup(t)
  const request = Promise.withResolvers()
  userApi.getUserInfo = () => request.promise
  peer.users = [{ id: 'u', data: { remark: 'old' } }]
  const pending = names.resolveName('user', 'u')
  peer.patchUser('u', { remark: 'new' })
  names.invalidateUserNames('u')
  names.setCachedName('user', 'u', 'new')
  request.resolve(ok({ remark: 'old' }))
  assert.equal(await pending, 'new')
  assert.equal(peer.read('u', 'user').remark, 'new')
  assert.equal(names.getCachedName('user', 'u'), 'new')
})

test('HTTP send updates preview without depending on WS replay and excludes failed messages', async (t) => {
  const { load, db, store } = setup(t)
  db.loadMessagesFromDb = async () => ({ records: [], page: 1 })
  db.replaceLocalWithServer = async () => {}
  const props = vue.reactive({ chat: chat('B') })
  const view = load('components/Chat/ChatSession.vue', props, 'replaceLocalMessage')
  await flush()
  const own = { ...msg('100'), fromId: 'me' }
  await view.replaceLocalMessage('local-1', own, 'B')
  await view.replaceLocalMessage('local-2', { ...own, id: '101', status: 'failed' }, 'B')
  const row = store.chatList.find((row) => row.id === 'B')
  assert.equal(row.lastMsgContent?.id, '100')
  assert.equal(row.unreadNum, 3)
})

test('late group roster and robot streams cannot reach a different session', async (t) => {
  const { load, db, groupApi, robotApi } = setup(t)
  db.loadMessagesFromDb = async () => ({ records: [], page: 1 })
  const roster = Promise.withResolvers()
  groupApi.listMembers = () => roster.promise
  groupApi.getMemberInfo = async () => ok({ groupNickName: 'Alice' })
  let stream
  robotApi.answersStream = async (_, callbacks) => {
    stream = callbacks
  }
  const props = vue.reactive({ chat: { ...chat('A'), sceneType: 'group' } })
  const view = load('components/Chat/ChatSession.vue', props, 'messages, sendRobotAnswers, onFetchMentions')
  await flush()
  view.sendRobotAnswers({ content: { text: 'hi' }, mentions: [{ id: 'bot', mentionType: 'robot' }] })
  props.chat = chat('B')
  await flush()
  roster.resolve(ok([{ userId: 'a' }]))
  stream.onDelta('from A')
  await flush()
  assert.deepEqual(view.messages.value, [])
  assert.deepEqual(view.onFetchMentions(''), [])
})

test('voice upload finishes in its original chat even after navigating to another one', async (t) => {
  const { load, db, media, messageApi } = setup(t)
  db.loadMessagesFromDb = async () => ({ records: [], page: 1 })
  db.replaceLocalWithServer = async () => {}
  const props = vue.reactive({ chat: chat('A') })
  const upload = Promise.withResolvers()
  media.uploadMessageMediaBlob = () => upload.promise
  let sent
  messageApi.sendMsg = async (body) => {
    sent = body
    return ok({ ...msg('100', body.sessionId), fromId: 'me' })
  }
  const view = load('components/Chat/ChatSession.vue', props, 'messages, onVoiceRecordSend, voiceRecordingVisible')
  await flush()
  view.voiceRecordingVisible.value = true
  view.onVoiceRecordSend()
  await flush()
  props.chat = chat('B')
  await flush()
  upload.resolve('/voice.webm')
  await flush()
  assert.equal(sent?.sessionId, 'A')
  assert.deepEqual(view.messages.value, [])
})

test('invalidating the first group nickname request preserves its replacement', async (t) => {
  const { names, groupApi } = setup(t)
  const old = Promise.withResolvers(),
    fresh = Promise.withResolvers()
  groupApi.getMemberInfo = () => old.promise
  const earlier = names.resolveName('user', 'u', 'g')
  names.invalidateUserNames('u')
  groupApi.getMemberInfo = () => fresh.promise
  const newer = names.resolveName('user', 'u', 'g')
  old.resolve(ok({ groupNickName: 'old' }))
  await flush()
  assert.equal(names.getCachedName('user', 'u', 'g'), undefined)
  fresh.resolve(ok({ groupNickName: 'new' }))
  await Promise.all([earlier, newer])
  assert.equal(names.getCachedName('user', 'u', 'g'), 'new')
})

test('remark response after switching profiles updates only the original friend', async (t) => {
  const { load, contactsApi, names, userApi } = setup(t)
  userApi.getUserInfo = async ({ userId }) => ok({ username: userId, remark: 'old' })
  const request = Promise.withResolvers()
  contactsApi.updateRemark = () => request.promise
  const props = vue.reactive({ userId: 'a' })
  const view = load(
    'components/Contacts/detail/ContactsFriendProfile.vue',
    props,
    'remarkDraft, startRemarkEdit, commitRemark'
  )
  await flush()
  view.startRemarkEdit()
  view.remarkDraft.value = 'alias'
  view.commitRemark()
  props.userId = 'b'
  request.resolve(ok())
  await flush()
  assert.equal(names.getCachedName('user', 'a'), 'alias')
  assert.equal(names.getCachedName('user', 'b'), undefined)
})

test('group alias response cannot change the next group profile', async (t) => {
  const { load, groupApi, names } = setup(t)
  groupApi.getGroupInfo = async ({ groupId }) => ok({ currentMember: { userId: 'me', groupNickName: groupId } })
  const request = Promise.withResolvers()
  groupApi.updateNickname = () => request.promise
  const props = vue.reactive({ groupId: 'a' })
  const view = load(
    'components/Contacts/detail/ContactsGroupProfile.vue',
    props,
    'aliasDraft, startAliasEdit, commitAlias, groupAliasText'
  )
  await flush()
  view.startAliasEdit()
  view.aliasDraft.value = 'alias'
  view.commitAlias()
  props.groupId = 'b'
  await flush()
  request.resolve(ok())
  await flush()
  assert.equal(names.getCachedName('user', 'me', 'a'), 'alias')
  assert.equal(names.getCachedName('user', 'me', 'b'), undefined)
  assert.equal(view.groupAliasText.value, 'b')
})

test('detached session reloads after a reconnect catch-up in the main window', async (t) => {
  const { db, store, load } = setup(t)
  store.isDetachedChat = () => true
  let records = [msg('1')]
  db.loadMessagesFromDb = async () => ({ records, page: 1 })
  const view = load('components/Chat/ChatSession.vue', vue.reactive({ chat: chat('B') }), 'messages')
  await flush()
  db.syncingMessages = true
  await flush()
  records = [msg('2'), msg('1')]
  db.syncingMessages = false
  await flush()
  assert.deepEqual(
    view.messages.value.map((row) => row.id),
    ['1', '2']
  )
})
