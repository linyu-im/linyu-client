const { test } = require('node:test')
const assert = require('node:assert/strict')
const { DatabaseSync } = require('node:sqlite')
const { readFileSync } = require('node:fs')
const { join } = require('node:path')
const ts = require('typescript')
const pinia = require('pinia')

function message(id, overrides = {}) {
  return {
    id,
    sessionId: 'user_a_b',
    fromId: 'b',
    toId: 'a',
    sceneType: 'user',
    msgType: 'text',
    content: { text: id },
    createdAt: '2026-10-11 12:01:01',
    updatedAt: '2026-10-11 12:01:01',
    ...overrides
  }
}

// Real project stores and SQLite. Only the native transport, OS events and HTTP boundary are replaced.
async function setup(t, beforeInit, env = {}) {
  pinia.setActivePinia(pinia.createPinia())
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  beforeInit?.(db)
  const user = { authInfo: { userId: 'a', token: 'a' } }
  const api = { SEND_TIMEOUT_MS: 30_000 }
  const chat = {
    received: [],
    onReceiveMessage(msg) {
      this.received.push(msg.id)
    }
  }
  const sql = {
    async execute(query, params) {
      if (!params) return db.exec(query)
      const result = db.prepare(query).run(...params)
      return { rowsAffected: result.changes }
    },
    async select(query, params = []) {
      return db.prepare(query).all(...params)
    }
  }
  const deps = {
    pinia,
    './connection': { getDb: async () => sql },
    '@/api': { messageApi: api },
    '@/stores/user/user': { useUserStore: () => user },
    '@/stores/chat/chat': { useChatStore: () => chat },
    '@/stores/message/messageRemind': { useMessageRemindStore: () => ({ pushFromMessage() {} }) },
    '@/stores/message/sendingMessages': { useSendingMessagesStore: () => ({ getMessages: () => [] }) },
    '@tauri-apps/api/event': { emit: async () => {} },
    '@/constants/event': {}
  }
  function load(path, globals = {}) {
    const source = readFileSync(join(__dirname, '../src', path + '.ts'), 'utf8')
    const { outputText } = ts.transpileModule(source, {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022, esModuleInterop: true }
    })
    const exports = {}
    const resolve = (id) => {
      if (id in deps) return deps[id]
      if (id.startsWith('./') && path === 'db/index') return {}
      throw new Error('Unexpected import ' + id)
    }
    new Function('require', 'exports', ...Object.keys(globals), outputText)(resolve, exports, ...Object.values(globals))
    deps['@/' + path] = exports
    return exports
  }
  load('utils/common/time')
  load('utils/message/messageLocalExt')
  load('db/message')
  await load('db/index').initDatabase()
  const store = load('stores/message/messageDb', env).useMessageDbStore()
  const ws = load('stores/chat/websocket').useWebSocketStore()
  return { db, sql, store, user, api, ws, chat, deps, load }
}

test('migrate legacy messages and preserve per-account deletes and local metadata on replay', async (t) => {
  const { db, user, store, load } = await setup(t, (db) => {
    db.exec(`CREATE TABLE t_message (
      id TEXT PRIMARY KEY NOT NULL, user_id TEXT NOT NULL, session_id TEXT NOT NULL,
      from_id TEXT NOT NULL, to_id TEXT NOT NULL, msg_type TEXT, from_type TEXT, is_show_time INTEGER,
      content TEXT, status TEXT, scene_type TEXT NOT NULL, quote_msg_id TEXT, keyword_content TEXT,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, fail_reason TEXT, local_ext TEXT, deleted_at TEXT
    );
    INSERT INTO t_message VALUES ('1001','a','user_a_b','b','a','file','user',0,'{}',null,'user',null,null,
        '2026-10-10','2026-10-10',null,'{"status":"downloaded","localPath":"a.txt"}',null);`)
  })
  const msg = message('1001', { msgType: 'file' })
  await store.saveMessages([msg])
  assert.equal((await store.getMessageById('1001')).localExt?.localPath, 'a.txt')
  user.authInfo.userId = 'b'
  assert.equal(await store.getMessageById('1001'), null)
  await store.saveMessages([msg])
  await store.deleteLocalMessage('1001')
  await store.saveMessages([msg])
  assert.equal(await store.getMessageById('1001'), null)
  user.authInfo.userId = 'a'
  await load('db/index').initDatabase()
  assert.equal((await store.getMessagesByIds(['1001'])).get('1001').localExt.localPath, 'a.txt')
  assert.equal(db.prepare('SELECT count(*) n FROM t_message').get().n, 2)
})

test('ten thousand messages can be written without exceeding the SQLite variable limit', async (t) => {
  const { db, store } = await setup(t)
  await store.saveMessages(Array.from({ length: 10000 }, (_, i) => message(String(10000 + i))))
  assert.equal(db.prepare('SELECT count(*) n FROM t_message').get().n, 10000)
})

test('recover missing history in pages even after a newer push and a local send failure', async (t) => {
  const { store, db, api } = await setup(t)
  const incoming = Array.from({ length: 1010 }, (_, i) => message(String(i + 1000)))
  const cursors = []
  api.list = async ({ sinceMsgId, limit }) => {
    cursors.push(sinceMsgId)
    return { code: 0, data: incoming.filter((m) => !sinceMsgId || m.id > sinceMsgId).slice(0, limit ?? 500) }
  }
  await store.saveMessages([message('2000'), message('local-x', { status: 'failed', createdAt: '2026-10-12' })])
  await store.syncMessagesFromCloud('user_a_b')
  assert.equal(db.prepare('SELECT count(*) n FROM t_message').get().n, 1011)
  await store.saveMessages([message('2012')])
  incoming.push(message('2010'))
  await store.syncMessagesFromCloud('user_a_b')
  assert.equal(cursors.at(-1), '2009')
  assert.ok(await store.getMessageById('2010'))
})

test('partial writes retry from the last durable sync position', async (t) => {
  const { store, db, api } = await setup(t)
  const cursors = []
  api.list = async ({ sinceMsgId }) => {
    cursors.push(sinceMsgId)
    return { code: 0, data: [message('101'), message('102')] }
  }
  db.exec("CREATE TRIGGER fail BEFORE INSERT ON t_message WHEN NEW.id='102' BEGIN SELECT RAISE(ABORT,'disk full'); END")
  await assert.rejects(store.syncMessagesFromCloud('user_a_b'), /disk full/)
  db.exec('DROP TRIGGER fail')
  await store.syncMessagesFromCloud('user_a_b')
  assert.deepEqual(cursors, [undefined, undefined])
  assert.ok(await store.getMessageById('102'))
})

test('late response from previous account is never stored under the next one', async (t) => {
  const { store, user, api } = await setup(t)
  api.list = async () => {
    user.authInfo.userId = 'b'
    return { code: 0, data: [message('102')] }
  }
  await store.syncMessagesFromCloud('user_a_b')
  assert.equal(await store.getMessageById('102'), null)
})

test('concurrent duplicate deliveries update unread once and deleted messages stay deleted', async (t) => {
  const { ws, store, chat } = await setup(t)
  await Promise.all([ws.receiveMsg(message('100')), ws.receiveMsg(message('100'))])
  await store.deleteLocalMessage('100')
  await ws.receiveMsg(message('100'))
  assert.deepEqual(chat.received, ['100'])
  assert.equal(await store.getMessageById('100'), null)
})

function addContacts(ctx) {
  const { deps, load, chat } = ctx
  const contactsApi = {
    friendList: async () => ({ code: 0, data: [] }),
    groupList: async () => ({ code: 0, data: [] })
  }
  deps['@/api'].contactsApi = contactsApi
  const badges = { refreshContactsBadges: async () => true }
  deps['@/stores/app/homeNavBadge'] = { useHomeNavBadgeStore: () => badges }
  chat.chatList = []
  load('constants/common')
  load('stores/user/peerInfo')
  const contacts = load('stores/user/contacts').useContactsStore()
  return { contacts, contactsApi }
}

async function socketFixture(t) {
  const ctx = await setup(t)
  const { deps, load, chat } = ctx
  const sent = []
  const history = []
  let listener
  chat.loadList = async (flag) => {
    history.push(flag)
  }
  chat.reportActiveSessions = async () => {}
  chat.isChatActive = () => false
  deps['@tauri-apps/plugin-websocket'] = {
    connect: async () => ({
      send: async (raw) => sent.push(JSON.parse(raw)),
      disconnect: async () => {},
      addListener(callback) {
        listener = callback
        return () => {
          listener = null
        }
      }
    })
  }
  deps['@/constants/network'] = {
    getWsUrl: () => 'ws://test.invalid',
    WS_DEVICE: 'desktop',
    WS_MAX_RECONNECT_ATTEMPTS: 3,
    WS_HEARTBEAT_INTERVAL_MS: 60000,
    WS_HEARTBEAT_ROUTE: 'heartbeat',
    WS_RECONNECT_BASE_INTERVAL_MS: 1
  }
  deps['@/services/avCallWs'] = {}
  const roster = addContacts(ctx)
  const transport = load('utils/network/websocket')
  t.after(() => transport.disconnectWebSocket())
  await transport.connectWebSocket()
  const push = async (type, content) => {
    listener({ type: 'Text', data: JSON.stringify({ route: 'server', seqId: '1', data: { type, content } }) })
    await new Promise((resolve) => setImmediate(resolve))
  }
  return { ...ctx, ...roster, sent, history, transport, push, dispatch: (msg) => listener(msg) }
}

test('friend and group pushes update contacts, stale HTTP snapshots cannot undo membership changes', async (t) => {
  const { push, contacts, contactsApi, chat, user, transport } = await socketFixture(t)
  const slow = Promise.withResolvers()
  contactsApi.friendList = () => slow.promise
  contacts.fetchFriendList()
  contactsApi.friendList = async () => ({ code: 0, data: [{ peerId: 'b' }] })
  await push('notify', { action: 'friend_requests_changed' })
  slow.resolve({ code: 0, data: [] })
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(contacts.friendList[0]?.peerId, 'b')
  const revision = contacts.friendRequestRevision
  await push('apply', { type: 'friend' })
  assert.equal(contacts.friendRequestRevision, revision + 1)
  contactsApi.groupList = async () => ({ code: 0, data: [{ peerId: 'g' }] })
  await push('notify', { action: 'group_joined', groupId: 'g' })
  assert.equal(contacts.groupList[0]?.peerId, 'g')
  const closed = []
  chat.chatList = [
    { id: 'groupChat', sceneType: 'group', peerId: 'g' },
    { id: 'privateChat', sceneType: 'user', peerId: 'g' }
  ]
  chat.removeChatLocal = (id) => closed.push(id)
  // Delayed removal after rejoining must not close a valid chat.
  await push('notify', { action: 'group_removed', groupId: 'g' })
  assert.deepEqual(closed, [])
  contactsApi.groupList = async () => ({ code: 0, data: [] })
  await push('notify', { action: 'group_removed', groupId: 'g' })
  assert.equal(contacts.groupList.length, 0)
  assert.deepEqual(closed, ['groupChat'])
  assert.deepEqual(chat.received, [])
  await transport.disconnectWebSocket()
  contactsApi.friendList = async () => ({ code: 0, data: [{ peerId: 'c' }] })
  await transport.connectWebSocket()
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(contacts.friendList[0]?.peerId, 'c')
  const pending = Promise.withResolvers()
  contactsApi.friendList = () => pending.promise
  contacts.fetchFriendList()
  user.authInfo = { userId: 'other', token: 'other' }
  contacts.setFriendList([])
  pending.resolve({ code: 0, data: [{ peerId: 'b' }] })
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(contacts.friendList, [])
})

test('remote read, pin, mute and delete trigger list reconciliation without inserting chat messages', async (t) => {
  const { push, chat, sent } = await socketFixture(t)
  chat.chatList = [{ id: '42', sessionId: 'user_a_b' }]
  const updates = []
  chat.reconcileUnread = async (session, removed) => updates.push([session, removed])
  for (const kind of ['read', 'top', 'mute', 'delete']) await push('notify', { action: 'chat_changed', kind, chatId: '42' })
  assert.deepEqual(updates, [undefined, undefined, undefined, '42'].map((id) => ['user_a_b', id]))
  assert.equal(sent.filter((msg) => msg.route === 'ack').length, 4)
  await push('notify', { action: 'chat_changed', kind: 'top', chatId: 'new' })
  assert.equal(updates.length, 5)
  assert.deepEqual(chat.received, [])
})

test('no ACK before commit, retries acknowledged without incrementing unread twice', async (t) => {
  const { sent, dispatch, sql, chat } = await socketFixture(t)
  const event = {
    type: 'Text',
    data: JSON.stringify({
      device: 'desktop',
      route: 'server',
      seqId: '700',
      data: { type: 'message', content: message('700') }
    })
  }
  const write = sql.execute
  const lock = Promise.withResolvers()
  sql.execute = async (...args) => {
    await lock.promise
    return write(...args)
  }
  dispatch(event)
  await new Promise((resolve) => setImmediate(resolve))
  const before = sent.filter((req) => req.route === 'ack').length
  lock.resolve()
  await new Promise((resolve) => setImmediate(resolve))
  dispatch(event)
  await new Promise((resolve) => setImmediate(resolve))
  assert.equal(before, 0)
  assert.equal(sent.filter((req) => req.route === 'ack').length, 2)
  assert.deepEqual(chat.received, ['700'])
})

test('automatic reconnect starts history catch-up', async (t) => {
  const { history, dispatch } = await socketFixture(t)
  dispatch({ type: 'Close' })
  await new Promise((resolve) => setTimeout(resolve, 40))
  assert.equal(history.at(-1), true)
})

test('a reconnect overlapping an earlier pull also fetches messages committed after that request', async (t) => {
  const { store, api } = await setup(t)
  const first = Promise.withResolvers()
  const began = Promise.withResolvers()
  let n = 0
  api.list = async () => {
    if (++n === 1) {
      began.resolve()
      return first.promise
    }
    return { code: 0, data: [message('102')] }
  }
  const startup = store.syncMessagesFromCloud('user_a_b')
  await began.promise
  const reconnect = store.syncAllMessagesFromCloud(['user_a_b'])
  first.resolve({ code: 0, data: [message('101')] })
  await Promise.all([startup, reconnect])
  assert.ok(await store.getMessageById('102'))
})

test('confirmation wins over timeout before or after history, scoped to account, sender and session', async (t) => {
  const { store, db, user } = await setup(t)
  for (const [n, earlier] of [true, false].entries()) {
    const clientMsgId = 'local-' + n
    const failed = message(clientMsgId, { fromId: 'a', toId: 'b', clientMsgId, status: 'failed' })
    const accepted = message(String(801 + n), { fromId: 'a', toId: 'b', clientMsgId, status: 'ok' })
    user.authInfo.userId = 'other'
    await store.saveMessages([failed])
    user.authInfo.userId = 'a'
    if (earlier) await store.insertIncomingMessage(accepted)
    const result = await store.saveFailedMessage(failed)
    if (earlier) assert.equal(result.id, accepted.id)
    else {
      assert.equal(result, null)
      await store.saveMessages([message('997', { clientMsgId }), { ...accepted, id: '998', sessionId: 'user_a_c' }])
      assert.equal((await store.getMessageById(clientMsgId)).status, 'failed')
      await store.saveMessages([accepted])
    }
    assert.equal(await store.getMessageById(clientMsgId), null)
    assert.equal((await store.getMessageById(accepted.id)).clientMsgId, clientMsgId)
    assert.equal(db.prepare('SELECT count(*) n FROM t_message WHERE user_id=? AND id=?').get('other', clientMsgId).n, 1)
  }
})

test('joint primary key without the client id column can be upgraded twice', async (t) => {
  const { db, load, store } = await setup(t)
  await store.saveMessages([message('801')])
  const schema = db.prepare("SELECT sql FROM sqlite_master WHERE name='t_message'").get().sql
  db.exec('ALTER TABLE t_message RENAME TO old_table;' + schema.replace(/client_msg_id TEXT,?/i, '') + ';')
  const names = db
    .prepare('PRAGMA table_info(t_message)')
    .all()
    .map((c) => c.name)
    .join(',')
  db.exec('INSERT INTO t_message SELECT ' + names + ' FROM old_table; DROP TABLE old_table;')
  await load('db/index').initDatabase()
  await load('db/index').initDatabase()
  assert.ok(await store.getMessageById('801'))
  assert.ok(
    db
      .prepare('PRAGMA table_info(t_message)')
      .all()
      .some((c) => c.name === 'client_msg_id')
  )
})

test('history cursor does not skip an older message if the newest row was deleted', async (t) => {
  const { store } = await setup(t)
  await store.saveMessages(Array.from({ length: 41 }, (_, i) => message(String(101 + i))))
  const first = await store.loadMessagesFromDb('user_a_b', 1, 20)
  await store.deleteLocalMessage('141')
  const older = await store.loadMessagesFromDb('user_a_b', 2, 20, undefined, undefined, undefined, first.records.at(-1))
  assert.equal(older.records[0].id, '121')
  assert.equal(older.records.at(-1).id, '102')
})

test('a self push from a different device remains visible and only its own pending id can be settled', async (t) => {
  const { ws, deps } = await setup(t)
  const pending = [message('local-p', { fromId: 'a', toId: 'b', status: 'sending' })]
  const removed = []
  deps['@/stores/message/sendingMessages'].useSendingMessagesStore = () => ({
    getMessages: () => pending,
    removeMessage: (peer, id) => removed.push([peer, id])
  })
  await ws.receiveMsg(message('712', { fromId: 'a', toId: 'b', clientMsgId: 'local-another' }))
  assert.equal(ws.lastServerMessage?.id, '712')
  assert.deepEqual(removed, [])
  await ws.receiveMsg(message('713', { fromId: 'a', toId: 'b', clientMsgId: 'local-p' }))
  assert.equal(ws.lastServerMessage?.id, '713')
  assert.deepEqual(removed, [['b', 'local-p']])
})

function networkClock() {
  const timers = new Map()
  let now = 0
  let seq = 0
  const add = (fn, delay, repeat) => {
    timers.set(++seq, { fn, delay, repeat, at: now + delay })
    return seq
  }
  const clear = (id) => timers.delete(id)
  const env = {
    setTimeout: (fn, ms) => add(fn, ms, false),
    setInterval: (fn, ms) => add(fn, ms, true),
    clearTimeout: clear,
    clearInterval: clear,
    window: new EventTarget(),
    Date: { now: () => now }
  }
  const settle = () => new Promise((resolve) => setImmediate(resolve))
  async function advance(ms) {
    const end = now + ms
    await settle()
    for (let step = 0; step < 500; step++) {
      const next = [...timers.entries()].sort((a, b) => a[1].at - b[1].at)[0]
      if (!next || next[1].at > end) {
        now = end
        return
      }
      const [id, x] = next
      now = x.at
      if (x.repeat) x.at += x.delay
      else timers.delete(id)
      x.fn()
      await settle()
    }
    throw Error('unexpected timer loop')
  }
  return { env, advance, timers }
}

async function recoveringSocket(t) {
  const clock = networkClock()
  const ctx = await setup(t, undefined, clock.env)
  const { deps, load, chat } = ctx
  const calls = []
  const options = { offline: false, silent: false, failPull: false, freeze: false, attempts: [] }
  chat.prefetchRecentHistory = () => []
  const listeners = []
  deps['@/stores/app/systemSetting'] = {
    useSystemSettingStore: () => ({ network: { serviceUrl: 'http://test.invalid' } })
  }
  load('constants/network')
  deps['@/services/avCallWs'] = {}
  addContacts(ctx)
  chat.loadList = async (flag) => {
    calls.push(flag ? 'sync' : 'list')
    return !options.failPull
  }
  chat.reportActiveSessions = async () => {
    calls.push('active')
  }
  chat.isChatActive = () => false
  deps['@tauri-apps/plugin-websocket'] = {
    connect: async (url) => {
      options.attempts.push(new URL(url))
      calls.push('dial')
      if (options.offline) throw Error('offline')
      if (options.handshake) await options.handshake
      if (options.freeze) return new Promise(() => {})
      let listener
      return {
        addListener(cb) {
          listeners.push(cb)
          listener = cb
          return () => {
            listener = null
          }
        },
        async disconnect() {
          calls.push('close')
        },
        async send(raw) {
          const req = JSON.parse(raw)
          if (!options.silent && req.route === 'heartbeat') {
            queueMicrotask(() =>
              listener?.({ type: 'Text', data: JSON.stringify({ route: 'heartbeat', seqId: req.seqId, code: 200 }) })
            )
          }
        }
      }
    }
  }
  const transport = load('utils/network/websocket', { ...clock.env, console: { log() {}, warn() {}, error() {} } })
  t.after(() => transport.disconnectWebSocket())
  await transport.connectWebSocket()
  await clock.advance(0)
  return { ...ctx, ...clock, options, calls, transport, drop: () => listeners.at(-1)({ type: 'Close' }) }
}

test('startup and reconnect report the active view immediately, then catch up even if the first pull fails', async (t) => {
  const { calls, drop, advance, options } = await recoveringSocket(t)
  assert.ok(calls.indexOf('active') > 0 && calls.indexOf('active') < calls.indexOf('sync'))
  drop()
  options.failPull = true
  await advance(3500)
  assert.equal(calls.filter((c) => c === 'sync').length, 2)
  options.failPull = false
  await advance(8000)
  assert.ok(calls.filter((c) => c === 'sync').length >= 3)
})

test('HTTP catches up while the socket stays blocked, with a single bounded fallback loop', async (t) => {
  const { options, transport, drop, advance, calls, timers } = await recoveringSocket(t)
  options.offline = true
  drop()
  await advance(100000)
  const syncs = calls.filter((c) => c === 'sync').length
  assert.ok(syncs > 10 && syncs < 24, 'syncs=' + syncs)
  assert.equal(transport.isWebSocketConnected(), false)
  options.offline = false
  await advance(8000)
  assert.equal(transport.isWebSocketConnected(), true)
  const total = calls.filter((c) => c === 'sync').length
  await advance(40000)
  assert.equal(calls.filter((c) => c === 'sync').length, total)
  await transport.disconnectWebSocket()
  assert.equal(timers.size, 0)
})

test('fallback stops on logout even when an HTTP response is still outstanding', async (t) => {
  const { options, transport, drop, advance, timers, chat } = await recoveringSocket(t)
  const pending = Promise.withResolvers()
  let count = 0
  let guard
  chat.loadList = async (full, background, recovery) => {
    count++
    guard = recovery?.current
    return pending.promise
  }
  options.offline = true
  drop()
  await advance(30000)
  assert.equal(count, 1)
  assert.equal(guard(), true)
  await transport.disconnectWebSocket()
  assert.equal(guard(), false)
  pending.resolve(true)
  await advance(90000)
  assert.equal(timers.size, 0)
  assert.equal(count, 1)
})

test('HTTP and socket failures together back off without constant polling', async (t) => {
  const { options, drop, advance, calls } = await recoveringSocket(t)
  options.offline = true
  options.failPull = true
  drop()
  await advance(180000)
  const polls = calls.filter((c) => c === 'sync').length - 1
  assert.ok(polls >= 5 && polls <= 10, 'polls=' + polls)
})

test('a long outage keeps a capped retry and recovery stops on logout', async (t) => {
  const { options, transport, drop, env, advance, calls, timers } = await recoveringSocket(t)
  options.offline = true
  drop()
  await advance(180000)
  assert.equal(transport.isWebSocketConnected(), false)
  options.offline = false
  await advance(31000)
  assert.equal(transport.isWebSocketConnected(), true)
  await transport.disconnectWebSocket()
  const dialCount = calls.length
  env.window.dispatchEvent(new Event('online'))
  await advance(300000)
  assert.equal(calls.length, dialCount)
  assert.equal(timers.size, 0)
})

test('a stalled connection attempt times out and the online event wakes a disconnected client', async (t) => {
  const { options, transport, drop, env, advance } = await recoveringSocket(t)
  options.freeze = true
  drop()
  await advance(34000)
  options.freeze = false
  await advance(31000)
  assert.ok(transport.isWebSocketConnected())
  drop()
  await advance(0)
  env.window.dispatchEvent(new Event('online'))
  await advance(100)
  assert.ok(transport.isWebSocketConnected())
})

test('a silent socket is replaced and periodic history checks run even without a Close frame', async (t) => {
  const { options, calls, advance } = await recoveringSocket(t)
  await advance(130000)
  assert.ok(calls.filter((v) => v === 'sync').length >= 2)
  assert.equal(calls.filter((v) => v === 'dial').length, 1)
  options.silent = true
  await advance(120000)
  assert.ok(calls.filter((v) => v === 'dial').length >= 2)
})

test('history committed before its delayed push corrects unread and preview without duplicate notification', async (t) => {
  const { load, deps, ws, api, store } = await setup(t)
  deps['@/router'] = { currentRoute: { value: { path: '/home/message' } } }
  deps['@/stores/chat/chatDetached'] = {
    useChatDetachedStore: () => ({ isDetached: () => false, detachedChatIds: [] })
  }
  deps['@/utils/desktop/window'] = {}
  const old = deps['@/stores/chat/chat']
  const real = load('stores/chat/chat')
  old.useChatStore = real.useChatStore
  const chat = real.useChatStore()
  let reads = 0,
    pulls = 0
  deps['@/api'].chatApi = {
    list: async () => ({
      code: 0,
      data: [
        {
          sessionId: 'user_a_b',
          peerId: 'b',
          id: 'xyz',
          lastMsgContent: ++reads === 1 ? message('111') : message('112'),
          unreadNum: reads === 1 ? 1 : 2
        }
      ]
    })
  }
  api.list = async () => {
    pulls++
    return { code: 0, data: [message('111'), message('112')] }
  }
  await chat.loadList(true, true)
  await ws.receiveMsg(message('112'))
  assert.equal(chat.chatList[0].unreadNum, 2)
  assert.equal(chat.chatList[0].lastMsgContent.id, '112')
  assert.equal(store.historyRevisionBySession.user_a_b, 1)
  await chat.loadList(true, true)
  assert.equal(pulls, 1)
  assert.equal(store.historyRevisionBySession.user_a_b, 1)
})

test('stalled chat HTTP calls release the recovery queue and other API calls keep their own lifetime', async (t) => {
  const { deps, load } = await setup(t)
  const { env, advance, timers } = networkClock()
  deps['@/services/i18n'] = { global: { t: (k) => k } }
  deps['@/stores/app/systemSetting'] = { useSystemSettingStore: () => ({ preferences: { lang: 'zh' } }) }
  deps['@/constants/network'] = { getServiceUrl: () => 'http://test.invalid' }
  const calls = []
  deps['@tauri-apps/plugin-http'] = {
    fetch: async (url, options) => {
      calls.push([url, options.signal])
      if (!options.signal) return { ok: true, json: async () => ({ code: 0 }) }
      return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(Error('cancelled'))))
    }
  }
  const http = load('utils/network/http', { setTimeout: env.setTimeout, clearTimeout: env.clearTimeout })
  const chat = load('api/basic/chat')
  const messages = load('api/basic/message')
  const pending = [
    chat.list(),
    chat.activeSession({ activeSessionIds: [] }),
    chat.markRead({ chatId: 'B' }),
    messages.list({ sessionId: 'B' }),
    messages.sendMsg({ sessionId: 'B' })
  ]
  const other = await http.post('/other', {})
  assert.equal(other.code, 0)
  await advance(65000)
  for (const res of await Promise.all(pending)) assert.equal(res.code, 1)
  assert.equal(calls.filter(([, signal]) => signal?.aborted).length, 5)
  assert.equal(timers.size, 0)
})

function realChatStore(ctx, chatApi, env = {}) {
  const { deps, load } = ctx
  deps['@/router'] = { currentRoute: { value: { path: '/home/message' } } }
  deps['@/stores/chat/chatDetached'] = {
    useChatDetachedStore: () => ({ isDetached: () => false, detachedChatIds: [] })
  }
  deps['@/utils/desktop/window'] = {}
  deps['@/api'].chatApi = chatApi
  const stub = deps['@/stores/chat/chat']
  const real = load('stores/chat/chat', env)
  stub.useChatStore = real.useChatStore
  return real.useChatStore()
}

test('reconnect fills the recent gap despite a stalled chat list and two lost history replies', async (t) => {
  const { env, advance } = networkClock()
  const ctx = await setup(t, undefined, env)
  const { store, api, db } = ctx
  const list = Promise.withResolvers()
  const chat = realChatStore(ctx, { list: () => list.promise }, env)
  chat.chatList = Array.from({ length: 50 }, (_, i) => ({
    id: 'c' + i,
    sessionId: 's' + i,
    updatedAt: '2026-10-11 10:00:00'
  }))
  chat.chatList.push({ id: 'B', sessionId: 'user_a_b', updatedAt: '2026-10-11 12:00:01' })
  chat.selectedChatId = 'B'
  let pulls = 0
  const touched = new Set()
  api.list = async (p) => {
    touched.add(p.sessionId)
    if (p.sessionId !== 'user_a_b') return { code: 0, data: [] }
    if (++pulls < 3) return { code: 1 }
    return { code: 0, data: [message('123')] }
  }
  const task = chat.loadList(true, true, { current: () => true, prefetch: true })
  await advance(4000)
  assert.ok(await store.getMessageById('123'))
  assert.ok(touched.size <= 3)
  assert.equal(store.historyRevisionBySession.user_a_b, 1)
  assert.equal(db.prepare('SELECT since_msg_id AS id FROM t_message_sync').get().id, '123')
  list.resolve({ code: 1 })
  assert.equal(await task, false)
})

test('recovery can replace a stalled request from the old connection without waiting 45 seconds', async (t) => {
  const { env, advance, timers } = networkClock()
  const { store, api, load, deps } = await setup(t, undefined, env)
  deps['@/services/i18n'] = { global: { t: (k) => k } }
  deps['@/stores/app/systemSetting'] = { useSystemSettingStore: () => ({ preferences: { lang: 'zh' } }) }
  deps['@/constants/network'] = { getServiceUrl: () => 'http://test.invalid' }
  let requests = 0,
    aborted = 0
  deps['@tauri-apps/plugin-http'] = {
    fetch: async (url, opts) => {
      if (++requests === 1)
        return new Promise((resolve, reject) =>
          opts.signal.addEventListener('abort', () => {
            aborted++
            reject(Error('aborted'))
          })
        )
      return { ok: true, json: async () => ({ code: 0, data: [message('303')] }) }
    }
  }
  load('utils/network/http', env)
  Object.assign(api, load('api/basic/message', env))
  const first = store.syncMessagesFromCloud('user_a_b', true)
  await advance(100)
  assert.equal(requests, 1)
  const next = store.syncMessagesFromCloud('user_a_b', true, () => true)
  await advance(1500)
  assert.ok(await store.getMessageById('303'))
  await Promise.all([first, next])
  assert.equal(aborted, 1)
  assert.equal(requests, 2)
  assert.equal(timers.size, 0)
})
test('recovery survives four consecutive dropped replies but caps retries on permanent errors', async (t) => {
  const { env, advance } = networkClock()
  const { store, api } = await setup(t, undefined, env)
  let attempts = 0
  api.list = async () => (++attempts <= 4 ? { code: 1 } : { code: 0, data: [message('304')] })
  const task = store.syncMessagesFromCloud('user_a_b', true, () => true)
  await advance(10000)
  assert.equal((await task).complete, true)
  assert.ok(await store.getMessageById('304'))
  attempts = 0
  api.list = async () => {
    attempts++
    return { code: 503 }
  }
  const unavailable = store.syncMessagesFromCloud('user_a_b', true, () => true)
  await advance(60000)
  assert.equal((await unavailable).complete, false)
  assert.equal(attempts, 5)
  attempts = 0
  api.list = async () => {
    attempts++
    return { code: 403 }
  }
  assert.equal((await store.syncMessagesFromCloud('user_a_b', true, () => true)).complete, false)
  assert.equal(attempts, 1)
})

test('recovery retries only the failed page using the last durable cursor', async (t) => {
  const { env, advance } = networkClock()
  const { store, api, db } = await setup(t, undefined, env)
  const calls = []
  api.list = async (p) => {
    calls.push(p.sinceMsgId)
    if (calls.length === 1) return { code: 0, data: Array.from({ length: 400 }, (_, i) => message(String(1000 + i))) }
    if (calls.length < 4) return { code: 503 }
    return { code: 0, data: [message('1400')] }
  }
  const task = store.syncMessagesFromCloud('user_a_b', true, () => true)
  await advance(3500)
  assert.equal((await task).complete, true)
  assert.deepEqual(calls, [undefined, '1399', '1399', '1399'])
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM t_message').get().n, 401)
})

test('disconnected recovery cannot retry or write through a new login', async (t) => {
  const { env, advance } = networkClock()
  const { store, api, user } = await setup(t, undefined, env)
  let active = true,
    n = 0
  api.list = async () => {
    n++
    return { code: 1 }
  }
  const task = store.syncMessagesFromCloud('user_a_b', true, () => active)
  await advance(50)
  active = false
  user.authInfo = { token: 'new', userId: 'b' }
  await advance(20000)
  await task
  assert.equal(n, 1)
})

test('reconnect retry stays responsive through four failed list requests but rests after success', async (t) => {
  const { calls, options, advance, drop } = await recoveringSocket(t)
  drop()
  options.failPull = true
  await advance(10000)
  const n = calls.filter((c) => c === 'sync').length
  assert.ok(n >= 5 && n < 10, 'syncs = ' + n)
  options.failPull = false
  await advance(6000)
  const after = calls.filter((c) => c === 'sync').length
  assert.ok(after > n)
  await advance(40000)
  assert.equal(calls.filter((c) => c === 'sync').length, after)
})

test('HTTP recovery wakes offline sockets without redialing a healthy connection', async (t) => {
  const { deps, env, load, options, transport, drop, advance, calls, user } = await recoveringSocket(t)
  deps['@/services/i18n'] = { global: { t: (k) => k } }
  deps['@/stores/app/systemSetting'] = {
    useSystemSettingStore: () => ({ network: { serviceUrl: 'http://test.invalid' }, preferences: { lang: 'zh' } })
  }
  let offline = true
  deps['@tauri-apps/plugin-http'] = {
    fetch: async () => {
      if (offline) throw Error('offline')
      return { ok: true, json: async () => ({ code: 0 }) }
    }
  }
  const http = load('utils/network/http', env)
  const tryGet = () => http.get('/api/basic/v1/chat/list')
  await tryGet()
  offline = false
  await tryGet()
  assert.equal(calls.filter((c) => c === 'dial').length, 1)
  options.offline = true
  drop()
  await advance(172000)
  offline = true
  await tryGet()
  offline = false
  options.offline = false
  user.authInfo = { userId: 'b', token: 'b' }
  await tryGet()
  await advance(10)
  assert.equal(transport.isWebSocketConnected(), false)
  user.authInfo = { userId: 'a', token: 'a' }
  await tryGet()
  await advance(10)
  assert.equal(transport.isWebSocketConnected(), true)
})

test('only a native pre-connect rejection of the original send is conclusive', async (t) => {
  const { deps, load } = await setup(t)
  deps['@/services/i18n'] = { global: { t: (k) => k } }
  deps['@/stores/app/systemSetting'] = { useSystemSettingStore: () => ({ preferences: { lang: 'zh' } }) }
  deps['@/constants/network'] = { getServiceUrl: () => 'http://test.invalid' }
  let reason = 'LINYU_MESSAGE_NOT_DISPATCHED'
  deps['@tauri-apps/plugin-http'] = {
    fetch: async () => {
      throw reason
    }
  }
  const http = load('utils/network/http')
  const api = load('api/basic/message')
  assert.equal((await api.sendMsg({})).code, -1)
  assert.equal((await http.post('/api/basic/v1/chat/list', {})).code, 1)
  assert.equal((await api.list({ clientMsgId: 'local-1' })).code, 1)
  for (const e of [new Error(reason), 'error sending request for url', 'timeout', 'prefix ' + reason]) {
    reason = e
    assert.equal((await api.sendMsg({})).code, 1)
  }
})

test('a burst in a new conversation requests one list snapshot and skips empty sessions when idle', async (t) => {
  const ctx = await setup(t)
  const page = Promise.withResolvers()
  let listCalls = 0
  const history = []
  ctx.api.list = async ({ sessionId }) => {
    history.push(sessionId)
    return { code: 0, data: [] }
  }
  const chat = realChatStore(ctx, {
    list: async () => {
      listCalls++
      return page.promise
    }
  })
  for (let i = 0; i < 100; i++) chat.onReceiveMessage(message(String(1000 + i)))
  await new Promise((r) => setImmediate(r))
  page.resolve({ code: 0, data: [{ id: 'C', sessionId: 'user_a_c', peerId: 'c', unreadNum: 0 }] })
  await new Promise((r) => setImmediate(r))
  assert.equal(listCalls, 1)
  await chat.loadList(true, true)
  assert.ok(!history.includes('user_a_c'))
})

test('failed active-session report retries without overwriting the latest window selection', async (t) => {
  const ctx = await setup(t)
  const { env, advance } = networkClock()
  const reports = []
  const chat = realChatStore(
    ctx,
    {
      activeSession: async ({ activeSessionIds }) => {
        reports.push(activeSessionIds)
        return { code: reports.length === 1 || reports.length === 3 ? 1 : 0 }
      }
    },
    env
  )
  chat.chatList = ['A', 'B'].map((id) => ({ id, sessionId: id, peerId: id, unreadNum: 0 }))
  chat.selectedChatId = 'A'
  await chat.reportActiveSessions(true, true)
  await advance(4500)
  assert.deepEqual(reports, [['A'], ['A']])
  chat.selectedChatId = 'B'
  await chat.reportActiveSessions(true, true)
  await chat.reportActiveSessions(false, true)
  await advance(4500)
  assert.deepEqual(reports, [['A'], ['A'], ['B'], []])
})

test('delayed unauthorized replies from old chat requests cannot sign out the new session', async (t) => {
  const { deps, load, user } = await setup(t)
  deps['@/services/i18n'] = { global: { t: (k) => k } }
  deps['@/stores/app/systemSetting'] = { useSystemSettingStore: () => ({ preferences: { lang: 'zh' } }) }
  deps['@/constants/network'] = { getServiceUrl: () => 'http://test.invalid' }
  const exits = []
  deps['@/utils/auth/returnToLogin'] = { returnToLogin: ({ reason }) => exits.push(reason) }
  deps['@tauri-apps/plugin-http'] = {
    fetch: async (url) =>
      url.includes('history') ? { ok: true, json: async () => ({ code: 401 }) } : { ok: false, status: 401 }
  }
  const http = load('utils/network/http')
  const replies = [http.post('/chat', {}, 30000), http.post('/history', {}, 45000)]
  user.authInfo = { userId: 'c', token: 'new' }
  assert.deepEqual(
    (await Promise.all(replies)).map((res) => res.code),
    [401, 401]
  )
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(exits, [])
  await http.post('/chat', {}, 30000)
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(exits, ['unauthorized'])
})

test('each physical dial is ordered within a single desktop process', async (t) => {
  const { options, drop, advance } = await recoveringSocket(t)
  drop()
  await advance(4000)
  const [initial, retry] = options.attempts.map((x) => x.searchParams)
  assert.ok(initial.get('instance'))
  assert.equal(retry.get('instance'), initial.get('instance'))
  assert.ok(Number(retry.get('attempt')) > Number(initial.get('attempt')))
})

test('selecting a chat waits for visible messages before acknowledging and preserves manual mark read', async (t) => {
  const ctx = await setup(t)
  const sent = []
  const chat = realChatStore(ctx, {
    markRead: async (p) => {
      sent.push(p)
      return { code: 0 }
    }
  })
  chat.chatList = [{ id: 'B', sessionId: 'user_a_b', peerId: 'b', unreadNum: 4, lastMsgContent: message('107') }]
  await chat.setSelectedChatId('B')
  assert.deepEqual(sent, [])
  chat.confirmDisplayed('B', message('106'))
  await new Promise((resolve) => setImmediate(resolve))
  assert.deepEqual(sent, [{ chatId: 'B', lastReadId: '106' }])
  assert.ok(chat.chatList[0].unreadNum > 0)
  await chat.markRead('B')
  assert.equal(sent[1].lastReadId, '107')
})

test('automatic reads coalesce bursts and retry only the highest displayed id after switching', async (t) => {
  const ctx = await setup(t)
  const { env, advance } = networkClock()
  const sent = []
  const chat = realChatStore(
    ctx,
    {
      markRead: async (p) => {
        sent.push(p.lastReadId)
        return { code: sent.length === 1 ? 1 : 0 }
      }
    },
    env
  )
  chat.chatList = [{ id: 'B', sessionId: 'user_a_b', peerId: 'b', unreadNum: 0 }]
  chat.selectedChatId = 'B'
  for (let id = 100; id < 150; id++) chat.confirmDisplayed('B', message(String(id)))
  chat.confirmDisplayed('B', message('114'))
  chat.confirmDisplayed('B', message('local-9'))
  chat.confirmDisplayed('B', message('150', { sessionId: 'user_a_c' }))
  chat.clearSelectedChatId()
  chat.confirmDisplayed('B', message('151'))
  await advance(5000)
  assert.ok(sent.length <= 3)
  assert.equal(sent.at(-1), '149')
  chat.selectedChatId = 'B'
  chat.confirmDisplayed('B', message('152'))
  await advance(500)
  assert.equal(sent.at(-1), '152')
})

test('a current preview confirmed in the window cannot regain unread from a late list', async (t) => {
  const ctx = await setup(t)
  const { env, advance } = networkClock()
  const sent = []
  const row = { id: 'B', sessionId: 'user_a_b', peerId: 'b', unreadNum: 2, lastMsgContent: message('104') }
  const chat = realChatStore(
    ctx,
    {
      markRead: async (p) => {
        sent.push(p.lastReadId)
        return { code: 0 }
      },
      list: async () => ({ code: 0, data: [{ ...row }] })
    },
    env
  )
  chat.chatList = [{ ...row }]
  chat.selectedChatId = 'B'
  chat.confirmDisplayed('B', message('104'))
  await advance(600)
  await chat.loadList()
  assert.equal(chat.chatList[0].unreadNum, 0)
  chat.clearSelectedChatId()
  row.lastMsgContent = message('105')
  row.unreadNum = 1
  await chat.loadList()
  assert.equal(chat.chatList[0].unreadNum, 1)
})

test('continuous out-of-order arrivals rate-limit list refreshes while keeping a final snapshot', async (t) => {
  const ctx = await setup(t)
  const { env, advance } = networkClock()
  let total = 0,
    calls = 0
  const chat = realChatStore(
    ctx,
    {
      list: async () => {
        calls++
        return {
          code: 0,
          data: [{ id: 'B', peerId: 'b', sessionId: 'user_a_b', unreadNum: total, lastMsgContent: message('500') }]
        }
      }
    },
    env
  )
  chat.chatList = [{ id: 'B', peerId: 'b', sessionId: 'user_a_b', unreadNum: 0, lastMsgContent: message('500') }]
  for (let n = 0; n < 50; n++) {
    total++
    chat.onReceiveMessage(message(String(300 - n)))
    await advance(20)
  }
  await advance(2500)
  assert.ok(calls <= 4, 'list requests = ' + calls)
  assert.equal(chat.chatList[0].unreadNum, 50)
})

test('ambiguous HTTP failure checks the original id without sending again or advancing history', async (t) => {
  const { env, advance } = networkClock()
  const { store, api, db } = await setup(t, undefined, env)
  const requests = []
  const failed = message('local-1', { fromId: 'a', toId: 'b', clientMsgId: 'local-1', status: 'failed' })
  api.list = async (p) => {
    requests.push(p)
    return { code: 0, data: [message('155', { fromId: 'a', toId: 'b', clientMsgId: 'local-1' })] }
  }
  const result = await store.saveFailedMessage(failed, true)
  assert.equal(result?.id, '155')
  assert.deepEqual(requests, [{ sessionId: 'user_a_b', clientMsgId: 'local-1', limit: 1 }])
  assert.deepEqual(
    db
      .prepare('SELECT id FROM t_message')
      .all()
      .map((x) => x.id),
    ['155']
  )
  assert.equal(db.prepare('SELECT count(*) n FROM t_message_sync').get().n, 0)
  api.list = async () => ({ code: 0, data: [message('156', { clientMsgId: 'local-2' })] })
  const unrelated = store.saveFailedMessage({ ...failed, id: 'local-2', clientMsgId: 'local-2' }, true)
  await advance(40000)
  assert.equal((await store.getMessageById('local-2')).status, 'sending')
  assert.equal(await store.getMessageById('156'), null)
  api.list = async () => ({ code: 0, data: [] })
  await advance(35000)
  assert.equal(await unrelated, null)
  assert.equal((await store.getMessageById('local-2')).status, 'failed')
})

const uncertain = (id = 'local-pending') =>
  message(id, { clientMsgId: id, fromId: 'a', toId: 'b', status: 'failed', failReason: 'network' })

test('unrelated HTTP rows are not evidence that the pending message is absent', async (t) => {
  const { env, advance, timers } = networkClock()
  const { store, api } = await setup(t, undefined, env)
  const msg = uncertain()
  let ready = false
  api.list = async () => ({
    code: 0,
    data: [{ ...msg, status: '', id: '789', clientMsgId: ready ? msg.id : 'another-message' }]
  })
  const task = store.saveFailedMessage(msg, true)
  await advance(45000)
  assert.equal((await store.getMessageById(msg.id))?.status, 'sending')
  ready = true
  await advance(11000)
  assert.equal((await task)?.id, '789')
  assert.equal(timers.size, 0)
})

test('a missing send reply and repeated lost lookups stay sending until confirmed even past 3 minutes', async (t) => {
  const { env, advance, timers } = networkClock()
  const { store, api, db } = await setup(t, undefined, env)
  const msg = uncertain()
  let healthy = false
  let calls = 0
  api.list = async (p) => {
    calls++
    assert.deepEqual(p, { sessionId: msg.sessionId, clientMsgId: msg.id, limit: 1 })
    if (!healthy) return { code: 1 }
    return { code: 0, data: [{ ...msg, status: '', id: '999' }] }
  }
  const result = store.saveFailedMessage(msg, true)
  await advance(0)
  assert.equal((await store.getMessageById(msg.id))?.status, 'sending')
  await advance(225000)
  assert.equal((await store.getMessageById(msg.id))?.status, 'sending')
  assert.ok(calls > 2 && calls < 32)
  healthy = true
  await advance(11000)
  assert.equal((await result)?.id, '999')
  assert.equal(await store.getMessageById(msg.id), null)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM t_message').get().n, 1)
  assert.equal(timers.size, 0)
})

test('recovery uses three separate lookup replies even when HTTP loses every return trip', async (t) => {
  const { env, advance, timers } = networkClock()
  const { store, api, deps } = await setup(t, undefined, env)
  const bridge = deps['@/stores/message/messageDb']
  const msg = uncertain()
  let up = false
  const keys = new Set()
  api.list = async (params, _, signal) => {
    if (!up) return { code: 1 }
    const key = params.recoveryKey
    keys.add(key)
    const n = keys.size
    if (n <= 2) return { code: 1 }
    env.setTimeout(
      () => {
        bridge.acceptHistoryReply(key, [])
        bridge.acceptHistoryReply(key, [])
      },
      n === 5 ? 1800 : 1000
    )
    if (n === 3) return { code: 1 }
    return new Promise((resolve) => signal?.addEventListener('abort', () => resolve({ code: 1 })))
  }
  const task = store.saveFailedMessage(msg, true)
  await advance(41000)
  bridge.setHistoryConnection('window:2')
  up = true
  store.wakePendingChecks()
  await advance(2000)
  assert.equal((await store.getMessageById(msg.id)).status, 'sending')
  await advance(600)
  assert.equal((await store.getMessageById(msg.id)).status, 'failed')
  assert.equal(keys.size, 5)
  assert.equal(await task, null)
  assert.equal(timers.size, 0)
})

test('a checked miss delivered after HTTP failure can finish during the next round only once', async (t) => {
  const { env, advance, timers } = networkClock()
  const { store, api, deps } = await setup(t, undefined, env)
  const bridge = deps['@/stores/message/messageDb']
  const msg = uncertain()
  let calls = 0
  api.list = async ({ recoveryKey }) => {
    if (!recoveryKey) return { code: 1 }
    const n = ++calls
    if (n <= 2) return { code: 0, data: [] }
    if (n === 3)
      env.setTimeout(() => {
        bridge.acceptHistoryReply(recoveryKey, [])
        bridge.acceptHistoryReply(recoveryKey, [])
      }, 790)
    if (n >= 5) await new Promise((resolve) => env.setTimeout(resolve, 800))
    return { code: 1 }
  }
  const task = store.saveFailedMessage(msg, true)
  await advance(41000)
  bridge.setHistoryConnection('window:9')
  store.wakePendingChecks()
  await advance(900)
  assert.equal((await store.getMessageById(msg.id)).status, 'sending')
  await advance(1050)
  assert.equal((await store.getMessageById(msg.id)).status, 'failed')
  assert.equal(await task, null)
  assert.equal(timers.size, 0)
})

test('duplicate empty lookup copies cannot replace a third independent check', async (t) => {
  const { env, advance } = networkClock()
  const { store, api, deps } = await setup(t, undefined, env)
  const bridge = deps['@/stores/message/messageDb']
  const msg = uncertain()
  let calls = 0
  let recovered = false
  api.list = async ({ recoveryKey }) => {
    if (!recoveryKey) return { code: 1 }
    if (recovered) return { code: 0, data: [{ ...msg, id: '182', status: '' }] }
    if (++calls > 2) return { code: 1 }
    bridge.acceptHistoryReply(recoveryKey, [])
    bridge.acceptHistoryReply(recoveryKey, [])
    return { code: 0, data: [] }
  }
  const task = store.saveFailedMessage(msg, true)
  await advance(41000)
  bridge.setHistoryConnection('window:2')
  store.wakePendingChecks()
  await advance(9000)
  assert.equal((await store.getMessageById(msg.id)).status, 'sending')
  recovered = true
  await advance(12000)
  assert.equal((await task)?.id, '182')
  assert.equal(await store.getMessageById(msg.id), null)
})

test('a lookup copy cannot confirm a different message, account, session or connection', async (t) => {
  const { env, advance } = networkClock()
  const { store, api, deps } = await setup(t, undefined, env)
  const bridge = deps['@/stores/message/messageDb']
  const msg = uncertain()
  const confirmed = { ...msg, id: '178', status: '' }
  const keys = []
  bridge.setHistoryConnection('window:1')
  api.list = async ({ recoveryKey }, _, signal) => {
    keys.push(recoveryKey)
    return new Promise((resolve) => {
      signal?.addEventListener('abort', () => resolve({ code: 1 }))
      if (keys.length === 1) env.setTimeout(() => resolve({ code: 1 }), 100)
    })
  }
  const task = store.saveFailedMessage(msg, true)
  await advance(1)
  bridge.setHistoryConnection('window:2')
  bridge.acceptHistoryReply(keys[0], [confirmed])
  await advance(800)
  assert.equal(keys.length, 2)
  for (const fields of [{ fromId: 'b' }, { clientMsgId: 'local-other' }, { sessionId: 'group_x' }, { id: 'bad' }]) {
    bridge.acceptHistoryReply(keys[1], [{ ...confirmed, ...fields }])
  }
  await advance(1)
  assert.equal((await store.getMessageById(msg.id)).status, 'sending')
  bridge.acceptHistoryReply(keys[1], [confirmed])
  await advance(1)
  assert.equal((await task)?.id, '178')
  assert.equal(await store.getMessageById(msg.id), null)
})

test('recovered slow confirmations overlap after the safety window without counting lost replies', async (t) => {
  const { store, api, env, advance, transport } = await recoveringSocket(t)
  let up = false,
    n = 0
  const msg = uncertain()
  api.list = async () => {
    if (!up) return { code: 1 }
    if (++n <= 2) return { code: 1 }
    await new Promise((r) => env.setTimeout(r, 1700))
    return { code: 0, data: [] }
  }
  const result = store.saveFailedMessage(msg, true)
  await advance(40000)
  up = true
  env.window.dispatchEvent(new Event('online'))
  await advance(2000)
  assert.equal((await store.getMessageById(msg.id))?.status, 'sending')
  assert.equal(n, 5, 'lost requests should be replaced before the slower reply arrives')
  await advance(700)
  assert.equal((await store.getMessageById(msg.id))?.status, 'failed')
  assert.equal(n, 5)
  assert.equal(await result, null)
  await transport.disconnectWebSocket()
})
test('first mirrored check after an unmirrored loss uses the late copy before spending more queries', async (t) => {
  for (const mode of ['empty', 'hit', 'lost', 'relogin']) {
    const { env, advance, timers } = networkClock()
    const { store, api, deps, user } = await setup(t, undefined, env)
    const bridge = deps['@/stores/message/messageDb']
    const msg = uncertain()
    let online = false,
      sent = 0
    api.list = async ({ recoveryKey }) => {
      if (!online) return { code: 1 }
      const n = ++sent - 2
      if (n <= 0) return { code: 1 }
      const ms = [1310, 2060, 2559, 350, 700, 2041, 450, 2565, 970][n - 1]
      if (n === 4) {
        assert.match(recoveryKey, /^window:11:/)
        if (mode !== 'lost')
          env.setTimeout(() => {
            bridge.acceptHistoryReply(recoveryKey, mode === 'empty' ? [] : [{ ...msg, id: '789', status: '' }])
          }, 1550)
      }
      await new Promise((resolve) => env.setTimeout(resolve, ms ?? 800))
      return [1, 2, 9].includes(n) ? { code: 0, data: [] } : { code: 1 }
    }
    const task = store.saveFailedMessage(msg, true)
    await advance(41000)
    online = true
    store.wakePendingChecks()
    await advance(1200)
    bridge.setHistoryConnection('window:11')
    await advance(2800)
    if (mode === 'relogin') user.authInfo = { token: 'other', userId: 'b' }
    await advance(1100)
    if (mode === 'lost' || mode === 'relogin') await advance(4800)
    assert.equal(sent, mode === 'lost' ? 11 : 6, mode)
    if (mode === 'hit') assert.equal((await task)?.id, '789')
    else assert.equal(await task, null)
    if (mode === 'lost' || mode === 'empty') assert.equal((await store.getMessageById(msg.id))?.status, 'failed')
    assert.equal(timers.size, 0)
  }
})

test('a partial recovery with both channels losing replies uses idle slots for the last check', async (t) => {
  const { env, advance, timers } = networkClock()
  const { store, api, deps } = await setup(t, undefined, env)
  const msg = uncertain()
  let calls = 0,
    active = 0,
    peak = 0
  api.list = async ({ recoveryKey }) => {
    if (!recoveryKey) return { code: 1 }
    const n = ++calls - 2
    if (n <= 0) return { code: 1 }
    peak = Math.max(peak, ++active)
    const ms = [1310, 2060, 2559, 350, 700, 2041, 450, 2565, 970][n - 1]
    await new Promise((resolve) => env.setTimeout(resolve, ms ?? 800))
    active--
    return [1, 2, 9].includes(n) ? { code: 0, data: [] } : { code: 1 }
  }
  const task = store.saveFailedMessage(msg, true)
  await advance(41000)
  deps['@/stores/message/messageDb'].setHistoryConnection('window:9')
  store.wakePendingChecks()
  await advance(5500)
  assert.equal((await store.getMessageById(msg.id)).status, 'sending')
  await advance(2200)
  assert.equal((await store.getMessageById(msg.id)).status, 'failed')
  assert.equal(calls, 11)
  assert.equal(peak, 3)
  assert.equal(await task, null)
  assert.equal(timers.size, 0)
})
test('idle recovery slots stay unused after overload, immediate disconnect or the last empty result', async (t) => {
  for (const code of [503, 1, 0]) {
    const { env, advance } = networkClock()
    const { store, api, deps } = await setup(t, undefined, env)
    const msg = uncertain()
    let calls = 0
    api.list = async ({ recoveryKey }) => {
      if (!recoveryKey) return { code: 1 }
      const n = ++calls
      if (n <= 2 || n > 5) return { code: 0, data: [] }
      if (n === 5) return { code, data: [] }
      await new Promise((resolve) => env.setTimeout(resolve, 400))
      return { code: 1 }
    }
    const task = store.saveFailedMessage(msg, true)
    await advance(41000)
    deps['@/stores/message/messageDb'].setHistoryConnection('window:9')
    store.wakePendingChecks()
    await advance(2500)
    assert.equal(calls, 5, 'code=' + code)
    await advance(8000)
    assert.equal(await task, null)
  }
})
test('a late positive socket copy outranks three misses while supplemental lookups drain', async (t) => {
  const { env, advance, timers } = networkClock()
  const { store, api, deps } = await setup(t, undefined, env)
  const bridge = deps['@/stores/message/messageDb']
  const msg = uncertain()
  let calls = 0
  api.list = async ({ recoveryKey }) => {
    if (!recoveryKey) return { code: 1 }
    const n = ++calls
    if (n <= 2) return { code: 0, data: [] }
    if (n === 3) env.setTimeout(() => bridge.acceptHistoryReply(recoveryKey, [{ ...msg, id: '765', status: '' }]), 1900)
    await new Promise((resolve) => env.setTimeout(resolve, n === 7 ? 1100 : 500))
    return n <= 4 ? { code: 1 } : { code: 0, data: [] }
  }
  const task = store.saveFailedMessage(msg, true)
  await advance(41000)
  bridge.setHistoryConnection('window:9')
  store.wakePendingChecks()
  await advance(4000)
  assert.equal((await task)?.id, '765')
  assert.equal(calls, 6, 'the late positive reply must prevent the last queued lookup')
  assert.equal(timers.size, 0)
})
test('a slower matching confirmation wins over empty responses during recovery', async (t) => {
  const { store, api, env, advance, transport } = await recoveringSocket(t)
  const msg = uncertain()
  let up = false,
    n = 0
  api.list = async () => {
    if (!up) return { code: 1 }
    const i = ++n
    await new Promise((r) => env.setTimeout(r, i === 1 ? 2000 : 700))
    return { code: 0, data: i === 1 ? [{ ...msg, id: '6666', status: '' }] : [] }
  }
  const result = store.saveFailedMessage(msg, true)
  await advance(41000)
  up = true
  env.window.dispatchEvent(new Event('online'))
  await advance(1750)
  assert.equal((await store.getMessageById(msg.id))?.status, 'sending')
  await advance(700)
  assert.equal((await result)?.id, '6666')
  assert.equal(await store.getMessageById(msg.id), null)
  await transport.disconnectWebSocket()
})
test('short outages have no long blind interval while HTTP is also down', async (t) => {
  const { options, drop, advance, env, timers } = await recoveringSocket(t)
  options.offline = true
  options.failPull = true
  drop()
  await advance(35000)
  const next = Math.min(...[...timers.values()].map((timer) => timer.at - env.Date.now()))
  assert.ok(next <= 3000, 'next probe in ' + next + 'ms')
  await advance(25000)
  assert.ok(options.attempts.length < 30)
})
test('recovery can bypass a stalled history read and a lost reply with one cursor write', async (t) => {
  const { env, advance, timers } = networkClock()
  const { store, api, db } = await setup(t, undefined, env)
  let calls = 0,
    cancelled = 0
  api.list = async (page, timeout, signal) => {
    assert.equal(page.sinceMsgId, undefined)
    const attempt = ++calls
    if (attempt === 1)
      return new Promise((resolve) =>
        signal.addEventListener(
          'abort',
          () => {
            cancelled++
            resolve({ code: 1 })
          },
          { once: true }
        )
      )
    await new Promise((resolve) => env.setTimeout(resolve, 1200))
    return attempt === 2 ? { code: 1 } : { code: 0, data: [message('431')] }
  }
  const task = store.syncMessagesFromCloud('user_a_b', true, () => true)
  await advance(6200)
  assert.ok(await store.getMessageById('431'))
  assert.equal((await task).complete, true)
  assert.equal(db.prepare('SELECT since_msg_id AS id FROM t_message_sync').get().id, '431')
  assert.equal(cancelled, 1)
  assert.equal(calls, 3)
  assert.equal(timers.size, 0)
})

test('a pre-handshake history read can use the new connection after slow loss within the same page budget', async (t) => {
  const { env, advance, timers } = networkClock()
  const { store, api, deps } = await setup(t, undefined, env)
  const keys = []
  api.list = async ({ recoveryKey }, timeout, signal) => {
    const n = keys.push(recoveryKey)
    await new Promise((resolve) => {
      const timer = env.setTimeout(resolve, n === 4 ? 200 : 2000)
      signal.addEventListener(
        'abort',
        () => {
          env.clearTimeout(timer)
          resolve()
        },
        { once: true }
      )
    })
    return n === 4 ? { code: 0, data: [message('489')] } : { code: 1 }
  }
  const task = store.syncMessagesFromCloud('user_a_b', true, () => true)
  await advance(1500)
  assert.deepEqual(keys, [undefined, undefined])
  deps['@/stores/message/messageDb'].setHistoryConnection('window:11')
  await advance(1200)
  assert.equal(keys.length, 4)
  assert.match(keys[2], /^window:11:/)
  assert.equal(keys[2], keys[3])
  assert.ok((await task).complete)
  assert.ok(await store.getMessageById('489'))
  assert.equal(timers.size, 0)
})

test('a depleted cursor borrows idle recovery reads without increasing its retry budget', async (t) => {
  const { env, advance, timers } = networkClock()
  const { store, api, deps } = await setup(t, undefined, env)
  deps['@/stores/message/messageDb'].setHistoryConnection('window:8')
  let calls = 0,
    live = 0,
    peak = 0
  api.list = async (params, timeout, signal) => {
    const n = ++calls
    peak = Math.max(peak, ++live)
    await new Promise((resolve) => {
      const id = env.setTimeout(resolve, 2000)
      signal.addEventListener(
        'abort',
        () => {
          env.clearTimeout(id)
          resolve()
        },
        { once: true }
      )
    })
    live--
    return n <= 7 ? { code: 1 } : { code: 0, data: [message('488')] }
  }
  const run = () => store.syncMessagesFromCloud('user_a_b', true, () => true)
  const first = run()
  await advance(7000)
  assert.equal((await first).complete, false)
  assert.equal(calls, 5)
  assert.equal(peak, 2)
  const next = run()
  await advance(850)
  assert.equal(calls, 8)
  assert.equal(peak, 3)
  await advance(2000)
  assert.equal((await next).complete, true)
  assert.ok(await store.getMessageById('488'))
  assert.ok(calls <= 10)
  assert.equal(live, 0)
  assert.equal(timers.size, 0)
})

test('four slow losses keep the same five-attempt budget without serial round trips', async (t) => {
  const { env, advance } = networkClock()
  const { store, api } = await setup(t, undefined, env)
  let calls = 0,
    live = 0,
    peak = 0
  api.list = async () => {
    const attempt = ++calls
    peak = Math.max(peak, ++live)
    await new Promise((resolve) => env.setTimeout(resolve, 2100))
    live--
    return attempt < 5 ? { code: 1 } : { code: 0, data: [message('432')] }
  }
  const task = store.syncMessagesFromCloud('user_a_b', true, () => true)
  await advance(8400)
  assert.ok(await store.getMessageById('432'))
  assert.equal((await task).complete, true)
  assert.equal(peak, 2)
  assert.equal(calls, 5)
})

test('stalled sessions share two extra reads, cancel losers and never write through a login change', async (t) => {
  const { env, advance, timers } = networkClock()
  const { store, api, db, user } = await setup(t, undefined, env)
  const replies = []
  let aborted = 0
  api.list = async (page, timeout, signal) =>
    new Promise((resolve) => {
      replies.push({ page, resolve })
      signal.addEventListener(
        'abort',
        () => {
          aborted++
          resolve({ code: 1 })
        },
        { once: true }
      )
    })
  const tasks = Array.from({ length: 6 }, (_, i) => store.syncMessagesFromCloud('s' + i, true, () => true))
  await advance(4200)
  assert.equal(replies.length, 8)
  assert.equal(new Set(replies.map((r) => r.page.sessionId)).size, 6)
  user.authInfo = { token: 'next', userId: 'b' }
  for (const [i, r] of replies.entries())
    r.resolve({ code: 0, data: [message(String(500 + i), { sessionId: r.page.sessionId })] })
  await Promise.all(tasks)
  assert.ok(aborted > 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM t_message_sync').get().n, 0)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM t_message').get().n, 0)
  assert.equal(timers.size, 0)
})

test('fast recovery and ordinary slow history only issue one request, overload stays serial', async (t) => {
  const { env, advance } = networkClock()
  const { store, api } = await setup(t, undefined, env)
  let calls = 0,
    active = 0,
    peak = 0
  api.list = async () => {
    const n = ++calls
    peak = Math.max(peak, ++active)
    await new Promise((resolve) => env.setTimeout(resolve, n === 1 ? 500 : n === 3 ? 100 : 3450))
    active--
    return { code: n >= 3 ? 503 : 0, data: [] }
  }
  const fast = store.syncMessagesFromCloud('user_a_b', true, () => true)
  await advance(800)
  await fast
  const slow = store.syncMessagesFromCloud('user_a_b', true)
  await advance(4000)
  await slow
  assert.equal(calls, 2)
  const unavailable = store.syncMessagesFromCloud('user_a_b', true, () => true)
  await advance(30000)
  assert.equal((await unavailable).complete, false)
  assert.equal(calls, 7)
  assert.equal(peak, 1)
})

test('reconnect overlaps slow handshake with recent history, reusing live reads and checking the new head', async (t) => {
  const ctx = await recoveringSocket(t)
  const { options, drop, advance, api, store, env } = ctx
  const handshake = Promise.withResolvers()
  const first = Promise.withResolvers()
  const cursors = []
  const chat = realChatStore(
    ctx,
    {
      activeSession: async () => ({ code: 0 }),
      list: async () => ({
        code: 0,
        data: [{ id: 'B', sessionId: 'user_a_b', lastMsgContent: message('452'), unreadNum: 2 }]
      })
    },
    env
  )
  chat.chatList = [{ id: 'B', sessionId: 'user_a_b', unreadNum: 0 }]
  chat.selectedChatId = 'B'
  options.handshake = handshake.promise
  api.list = async (p) => {
    cursors.push(p.sinceMsgId)
    if (cursors.length === 1) return first.promise
    return { code: 0, data: [message('452')] }
  }
  drop()
  await advance(3600)
  assert.deepEqual(cursors, [undefined])
  handshake.resolve()
  await advance(100)
  assert.equal(cursors.length, 1)
  first.resolve({ code: 0, data: [message('451')] })
  await advance(500)
  assert.deepEqual(cursors, [undefined, '451'])
  assert.ok(await store.getMessageById('451'))
  assert.ok(await store.getMessageById('452'))
})

test('late reconnect history cannot write after logout during a stalled handshake', async (t) => {
  const ctx = await recoveringSocket(t)
  const { options, drop, advance, api, db, env, transport } = ctx
  const pending = Promise.withResolvers()
  const chat = realChatStore(ctx, {}, env)
  chat.chatList = [{ id: 'B', sessionId: 'user_a_b' }]
  let calls = 0
  api.list = async () => {
    calls++
    return pending.promise
  }
  options.freeze = true
  drop()
  await advance(3600)
  assert.equal(calls, 1)
  await transport.disconnectWebSocket()
  pending.resolve({ code: 0, data: [message('453')] })
  await advance(20000)
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM t_message').get().n, 0)
})

test('history committed between an early empty snapshot and socket registration survives a failed list', async (t) => {
  const ctx = await recoveringSocket(t)
  const { options, drop, advance, api, store, env } = ctx
  const handshake = Promise.withResolvers()
  const chat = realChatStore(ctx, { list: async () => ({ code: 1 }), activeSession: async () => ({ code: 0 }) }, env)
  chat.chatList = [{ id: 'B', sessionId: 'user_a_b' }]
  options.handshake = handshake.promise
  let calls = 0
  api.list = async () => ({ code: 0, data: ++calls === 1 ? [] : [message('454')] })
  drop()
  await advance(4100)
  assert.equal(calls, 1)
  handshake.resolve()
  await advance(3000)
  assert.ok(await store.getMessageById('454'))
  await advance(11000)
  assert.equal(calls, 2)
})

test('a stalled third session can use a spare history read as soon as another page finishes', async (t) => {
  const { env, advance, timers } = networkClock()
  const { api, store } = await setup(t, undefined, env)
  const calls = new Map()
  let live = 0,
    peak = 0
  api.list = async ({ sessionId }, timeout, signal) => {
    const n = 1 + (calls.get(sessionId) || 0)
    calls.set(sessionId, n)
    peak = Math.max(peak, ++live)
    try {
      if (n === 1)
        return await new Promise((resolve) =>
          signal.addEventListener('abort', () => resolve({ code: 1 }), { once: true })
        )
      await new Promise((resolve) => env.setTimeout(resolve, 250))
      return { code: 0, data: [] }
    } finally {
      live--
    }
  }
  const tasks = ['a', 'b', 'c', 'd'].map((s) => store.syncMessagesFromCloud(s, true, () => true))
  await advance(2200)
  assert.deepEqual([...calls.values()], [2, 2, 2, 2])
  assert.ok((await Promise.all(tasks)).every((r) => r.complete))
  assert.equal(peak, 6)
  assert.equal(live, 0)
  assert.equal(timers.size, 0)
})

test('a replay of four lost weak-network replies reaches SQLite within 6.8 seconds after starting history', async (t) => {
  const { env, advance } = networkClock()
  const { api, store } = await setup(t, undefined, env)
  const waits = [2167, 2204, 2595, 2417, 1829]
  let calls = 0
  api.list = async () => {
    const n = calls++
    await new Promise((resolve) => env.setTimeout(resolve, waits[n]))
    return n < 4 ? { code: 1 } : { code: 0, data: [message('489')] }
  }
  const task = store.syncMessagesFromCloud('user_a_b', true, () => true)
  await advance(6800)
  assert.ok(await store.getMessageById('489'))
  assert.ok((await task).complete)
  assert.equal(calls, 5)
})

test('an authenticated recovery copy completes the current page before seven HTTP replies are lost', async (t) => {
  const { env, advance, timers } = networkClock()
  const { store, api, deps } = await setup(t, undefined, env)
  const bridge = deps['@/stores/message/messageDb']
  bridge.setHistoryConnection('window:3')
  let firstKey,
    calls = 0
  api.list = async (p, timeout, signal) => {
    calls++
    if (calls === 1) {
      assert.equal(p.recoveryKey, undefined)
      await new Promise((resolve) => env.setTimeout(resolve, 950))
      return { code: 1 }
    }
    firstKey = p.recoveryKey
    return await new Promise((resolve) => signal.addEventListener('abort', () => resolve({ code: 1 }), { once: true }))
  }
  const task = store.syncMessagesFromCloud('user_a_b', true, () => true)
  await advance(1200)
  assert.match(firstKey, /^window:3:/)
  bridge.acceptHistoryReply('window:2:old', [message('700')])
  bridge.acceptHistoryReply(firstKey, [{ ...message('701'), sessionId: 'wrong' }])
  assert.equal(await store.getMessageById('701'), null)
  bridge.acceptHistoryReply(firstKey, [message('702')])
  await advance(5)
  assert.ok((await task).complete)
  assert.ok(await store.getMessageById('702'))
  assert.equal(calls, 2)
  assert.equal(timers.size, 0)
  bridge.acceptHistoryReply(firstKey, [message('703')])
  assert.equal(await store.getMessageById('703'), null)
})

test('a late copy can finish only the same failed cursor on the same connection', async (t) => {
  const { env, advance } = networkClock()
  const { store, api, deps } = await setup(t, undefined, env)
  const bridge = deps['@/stores/message/messageDb']
  bridge.setHistoryConnection('window:7')
  let key
  api.list = async (p) => {
    key = p.recoveryKey
    return { code: 1 }
  }
  const first = store.syncMessagesFromCloud('user_a_b', true, () => true)
  await advance(8000)
  assert.equal((await first).complete, false)
  assert.ok(key)
  let resume
  api.list = async () =>
    new Promise((resolve) => {
      resume = resolve
    })
  const next = store.syncMessagesFromCloud('user_a_b', true, () => true)
  await advance(1)
  bridge.acceptHistoryReply(key, [message('750')])
  await advance(1)
  assert.ok(await store.getMessageById('750'))
  assert.ok((await next).complete)
  resume({ code: 1 })
  const final = store.syncMessagesFromCloud('user_a_b', true, () => true)
  await advance(1)
  bridge.acceptHistoryReply(key, [message('751')])
  resume({ code: 0, data: [] })
  assert.ok((await final).complete)
  assert.equal(await store.getMessageById('751'), null)
})

test('history copies cannot cross a new connection, a login change or a newer cursor', async (t) => {
  for (const change of ['connection', 'user', 'token', 'cursor']) {
    const { env, advance } = networkClock()
    const { store, user, api, deps } = await setup(t, undefined, env)
    const bridge = deps['@/stores/message/messageDb']
    bridge.setHistoryConnection('window:4')
    let key
    api.list = async (p) => {
      key = p.recoveryKey
      return { code: 1 }
    }
    const first = store.syncMessagesFromCloud('user_a_b', true, () => true)
    await advance(8000)
    assert.equal((await first).complete, false)
    assert.ok(key)
    if (change === 'connection') bridge.setHistoryConnection('window:5')
    if (change === 'user') user.authInfo.userId = 'b'
    if (change === 'token') user.authInfo.token = 'b'
    if (change === 'cursor') {
      api.list = async () => ({ code: 0, data: [message('780')] })
      await store.syncMessagesFromCloud('user_a_b', true)
    }
    let resume
    api.list = async (p) => {
      assert.equal(p.recoveryKey, undefined)
      return new Promise((resolve) => {
        resume = resolve
      })
    }
    const task = store.syncMessagesFromCloud('user_a_b', true, () => true)
    await advance(1)
    bridge.acceptHistoryReply(key, [message('781')])
    await advance(1)
    resume({ code: 0, data: [] })
    assert.ok((await task).complete)
    assert.equal(await store.getMessageById('781'), null)
  }
})

test('slow transport failures do not add another five seconds of backoff after four losses', async (t) => {
  const { env, advance } = networkClock()
  const { store, api } = await setup(t, undefined, env)
  const timings = [1197, 2025, 1132, 938, 2160]
  let calls = 0
  api.list = async () => {
    const i = calls++
    await new Promise((resolve) => env.setTimeout(resolve, timings[i]))
    return i === 4 ? { code: 0, data: [message('397')] } : { code: 1 }
  }
  const task = store.syncMessagesFromCloud('user_a_b', true, () => true)
  await advance(9000)
  assert.ok(await store.getMessageById('397'))
  assert.equal((await task).complete, true)
  assert.equal(calls, 5)
})

test('two failed pages during reconnect do not add a full second to the first useful response', async (t) => {
  const { env, advance } = networkClock()
  const { store, api } = await setup(t, undefined, env)
  let n = 0
  api.list = async () => (++n <= 2 ? { code: 1 } : { code: 0, data: [message('390')] })
  const task = store.syncMessagesFromCloud('user_a_b', true, () => true)
  await advance(900)
  assert.ok(await store.getMessageById('390'))
  await task
})

test('a reconnect with many unresolved sends keeps the four-query limit, retries only misses and shuts down cleanly', async (t) => {
  const { store, api, env, advance, timers, transport } = await recoveringSocket(t)
  const messages = Array.from({ length: 24 }, (_, i) => uncertain('local-' + i))
  let active = 0,
    peak = 0,
    up = false
  const counts = new Map()
  api.list = async ({ clientMsgId }) => {
    if (!up) return { code: 1 }
    const index = Number(clientMsgId.substring(6)),
      n = 1 + (counts.get(index) ?? 0)
    counts.set(index, n)
    peak = Math.max(peak, ++active)
    await new Promise((r) => env.setTimeout(r, 50 + (index % 5) * 30))
    active--
    if (n === 1) return { code: 1 }
    return { code: 0, data: index % 2 ? [{ ...messages[index], id: String(900 + index), status: '' }] : [] }
  }
  const pending = Promise.all(messages.map((m) => store.saveFailedMessage(m, true)))
  await advance(45000)
  up = true
  env.window.dispatchEvent(new Event('online'))
  await advance(9000)
  const results = await pending
  assert.equal(peak, 4)
  for (const [i, msg] of messages.entries()) {
    if (i % 2) assert.equal(results[i].id, String(900 + i))
    else {
      assert.equal(results[i], null)
      assert.equal(counts.get(i), 4)
      assert.equal((await store.getMessageById(msg.id)).status, 'failed')
    }
  }
  await transport.disconnectWebSocket()
  assert.equal(timers.size, 0)
})
test('reconnection does not turn failed lookups into an unbounded rapid retry loop', async (t) => {
  const { store, api, env, advance, transport } = await recoveringSocket(t)
  const msg = uncertain()
  let attempts = 0,
    ok = false
  api.list = async () => {
    ++attempts
    return ok ? { code: 0, data: [{ ...msg, id: '733', status: '' }] } : { code: 1 }
  }
  const result = store.saveFailedMessage(msg, true)
  await advance(40000)
  attempts = 0
  env.window.dispatchEvent(new Event('online'))
  await advance(120000)
  assert.ok(attempts < 30, 'attempts=' + attempts)
  assert.equal((await store.getMessageById(msg.id))?.status, 'sending')
  ok = true
  await advance(11500)
  assert.equal((await result)?.id, '733')
  await transport.disconnectWebSocket()
})

test('a recovered connection wakes pending checks even after long backoff and intermittent losses', async (t) => {
  const { env, advance, timers, store, api, transport } = await recoveringSocket(t)
  const msg = uncertain()
  let restored = false,
    requests = 0
  api.list = async () => (!restored || ++requests <= 2 ? { code: 1 } : { code: 0, data: [] })
  const result = store.saveFailedMessage(msg, true)
  await advance(40000)
  restored = true
  env.window.dispatchEvent(new Event('online'))
  await advance(7900)
  assert.equal((await store.getMessageById(msg.id))?.status, 'failed')
  assert.equal(await result, null)
  assert.equal(requests, 5)
  await transport.disconnectWebSocket()
  assert.equal(timers.size, 0)
})

test('an initially empty lookup does not race a delayed commit and a true miss still fails', async (t) => {
  const { env, advance } = networkClock()
  const { store, api } = await setup(t, undefined, env)
  const msg = uncertain()
  let calls = 0
  api.list = async () => ({ code: 0, data: ++calls === 2 ? [{ ...msg, id: '101', status: '' }] : [] })
  const result = store.saveFailedMessage(msg, true)
  await advance(2000)
  assert.equal((await result)?.id, '101')
  const absent = store.saveFailedMessage(uncertain('local-missing'), true)
  await advance(40000)
  assert.equal(await absent, null)
  assert.equal((await store.getMessageById('local-missing'))?.status, 'failed')
})

test('an in-flight transaction still gets confirmed after two early misses', async (t) => {
  const { env, advance } = networkClock()
  const { store, api } = await setup(t, undefined, env)
  const msg = uncertain()
  api.list = async () => ({ code: 0, data: env.Date.now() < 1800 ? [] : [{ ...msg, id: '105', status: '' }] })
  const result = store.saveFailedMessage(msg, true)
  await advance(4000)
  assert.equal((await result)?.id, '105')
  assert.equal(await store.getMessageById(msg.id), null)
})

test('a proxy can keep the original request for 25s without a false failure or a second send', async (t) => {
  const { env, advance } = networkClock()
  const { store, api } = await setup(t, undefined, env)
  const msg = uncertain()
  let n = 0
  api.list = async () => {
    n++
    return { code: 0, data: env.Date.now() < 25000 ? [] : [{ ...msg, id: '122', status: '' }] }
  }
  const result = store.saveFailedMessage(msg, true)
  await advance(24000)
  assert.equal((await store.getMessageById(msg.id))?.status, 'sending')
  await advance(12000)
  assert.equal((await result)?.id, '122')
  assert.ok(n <= 8)
})

test('a timed out send which already waited 30s does not wait another full request timeout', async (t) => {
  const { env, advance } = networkClock()
  const { store, api } = await setup(t, undefined, env)
  await advance(30000)
  api.list = async () => ({ code: 0, data: [] })
  const result = store.saveFailedMessage(uncertain(), true, undefined, 0)
  await advance(5000)
  assert.equal(await result, null)
})

test('resuming a true failure clears the matching pending item left in a shared window', async (t) => {
  const { env, advance } = networkClock()
  const { store, api, deps } = await setup(t, undefined, env)
  const removed = []
  const msg = { ...uncertain(), status: 'sending' }
  const sender = deps['@/stores/message/sendingMessages']
  sender.useSendingMessagesStore = () => ({
    getMessages: () => [msg],
    removeMessage: (to, id) => removed.push([to, id])
  })
  await store.saveMessages([msg])
  api.list = async () => ({ code: 0, data: [] })
  await store.syncAllMessagesFromCloud([])
  await advance(40000)
  assert.equal((await store.getMessageById(msg.id))?.status, 'failed')
  assert.deepEqual(removed, [['b', msg.id]])
})

test('a push during confirmation resolves the original send even when lookup remains down', async (t) => {
  const { env, advance, timers } = networkClock()
  const { store, api, db } = await setup(t, undefined, env)
  const msg = uncertain()
  api.list = async () => ({ code: 503 })
  const result = store.saveFailedMessage(msg, true)
  await advance(50)
  await store.insertIncomingMessage({ ...msg, id: '103', status: '' })
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM t_message').get().n, 1)
  await advance(11000)
  assert.equal((await result)?.id, '103')
  assert.equal(timers.size, 0)
})

test('restart recovers unresolved sends without resending or leaking across logins', async (t) => {
  const { env, advance, timers } = networkClock()
  const { store, user, api } = await setup(t, undefined, env)
  const msg = uncertain()
  let calls = 0
  api.list = async () => {
    calls++
    return { code: 1 }
  }
  const result = store.saveFailedMessage(msg, true)
  await advance(0)
  user.authInfo = { userId: 'b', token: 'b' }
  await advance(11000)
  assert.equal(await result, null)
  assert.equal(calls, 1)
  assert.equal(await store.getMessageById(msg.id), null)
  user.authInfo = { userId: 'a', token: 'a-new' }
  assert.equal((await store.getMessageById(msg.id))?.status, 'sending')
  api.list = async (p) => ({ code: 0, data: p.clientMsgId ? [{ ...msg, id: '104', status: '' }] : [] })
  await store.syncAllMessagesFromCloud([])
  await advance(12000)
  assert.equal((await store.getMessageById('104'))?.clientMsgId, msg.id)
  assert.equal(await store.getMessageById(msg.id), null)
  assert.equal(timers.size, 0)
})

test('bounded parallel confirmation does not fan out on recovery or mark an ambiguous send failed', async (t) => {
  const { env, advance } = networkClock()
  const { store, api } = await setup(t, undefined, env)
  let active = 0,
    peak = 0
  api.list = async (p) => {
    peak = Math.max(peak, ++active)
    await new Promise((r) => env.setTimeout(r, 10))
    active--
    return { code: 0, data: [{ ...uncertain(p.clientMsgId), id: '8' + p.clientMsgId.slice(6), status: '' }] }
  }
  const results = Promise.all(
    Array.from({ length: 24 }, (_, i) => store.saveFailedMessage(uncertain('local-' + i), true))
  )
  await advance(5000)
  assert.ok(peak <= 4, 'peak = ' + peak)
  assert.ok((await results).every((r) => r?.id.startsWith('8')))
})
