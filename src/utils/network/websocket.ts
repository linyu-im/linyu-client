import WebSocket, { type Message } from '@tauri-apps/plugin-websocket'
import {
  getWsUrl,
  HTTP_RESTORED_EVENT,
  WS_DEVICE,
  WS_HEARTBEAT_INTERVAL_MS,
  WS_HEARTBEAT_ROUTE,
  WS_MAX_RECONNECT_ATTEMPTS,
  WS_RECONNECT_BASE_INTERVAL_MS
} from '@/constants/network'
import { handleAvCallWs } from '@/services/avCallWs'
import { useHomeNavBadgeStore } from '@/stores/app/homeNavBadge'
import { type RecentHistory, useChatStore } from '@/stores/chat/chat'
import { acceptHistoryReply, setHistoryConnection, useMessageDbStore } from '@/stores/message/messageDb'
import { useUserStore } from '@/stores/user/user'
import { useContactsStore } from '@/stores/user/contacts'
import { useWebSocketStore } from '@/stores/chat/websocket'
import type { Message as ChatMessage } from '@/types/api/message'
import { WsResponse, type WsRequest } from '@/types/api/websocket'

let socket: WebSocket | null = null
let removeMessageListener: (() => void) | null = null
let heartbeatTimer: ReturnType<typeof setInterval> | null = null
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let seqCounter = 0
let connecting: Promise<void> | null = null
let reconnectAttempts = 0
let manualClose = false
let generation = 0
// 只在当前主窗的生命周期内比较尝试序号，避免迟到的握手挤掉已经连上的新连接。
const instance = crypto.randomUUID()
let dialSequence = 0
let lastResponseAt = 0
let lastHttpWakeAt = -Infinity
let firstHeartbeat = false
let historyTimer: ReturnType<typeof setTimeout> | null = null
type HistoryFallback = { timer?: ReturnType<typeof setTimeout>; healthy: boolean; startedAt: number }
let fallback: HistoryFallback | undefined
const CONNECT_TIMEOUT_MS = 15_000
const SILENT_TIMEOUT_MS = WS_HEARTBEAT_INTERVAL_MS * 2 + 5_000
const HISTORY_INTERVAL_MS = 60_000

function nextSeqId(): string {
  seqCounter += 1
  return `${Date.now()}-${seqCounter}`
}

function buildRequest(route: string, device?: string, seqId?: string, data?: unknown): WsRequest {
  const request: WsRequest = {
    device: device || WS_DEVICE,
    seqId: seqId || nextSeqId(),
    route
  }
  if (data !== undefined) {
    request.data = data
  }
  return request
}

function getReconnectDelayMs(attempt: number): number {
  // 短断期间保持较短的探测间隔，长期离线时仍退避至原来的上限。
  if (attempt === 1) return WS_RECONNECT_BASE_INTERVAL_MS
  if (fallback?.healthy) return 5000 + Math.random() * 1500
  if (fallback && Date.now() - fallback.startedAt < 60_000)
    return WS_RECONNECT_BASE_INTERVAL_MS * (0.8 + Math.random() * 0.2)
  if (attempt <= 7) return 5000
  return Math.min(WS_RECONNECT_BASE_INTERVAL_MS * WS_MAX_RECONNECT_ATTEMPTS, 5000 * 2 ** (attempt - 7))
}

function clearReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer)
    reconnectTimer = null
  }
}

function resetReconnectState() {
  if (fallback?.timer !== undefined) clearTimeout(fallback.timer)
  fallback = undefined
  reconnectAttempts = 0
  clearReconnectTimer()
}

function canReconnect(): boolean {
  return !manualClose && Boolean(useUserStore().authInfo.token) && Boolean(getWsUrl())
}

// 只有长连接中断时，沿用现有的 HTTP 游标核对。一次只允许一轮，恢复或登出即失效。
function startHistoryFallback() {
  if (fallback) return
  const token = useUserStore().authInfo.token
  const state: HistoryFallback = { healthy: false, startedAt: Date.now() }
  fallback = state
  const current = () => fallback === state && !socket && canReconnect() && useUserStore().authInfo.token === token
  let failures = 0
  const poll = async () => {
    if (!current()) return
    try {
      state.healthy = await useChatStore().loadList(true, true, { current, prefetch: false })
    } catch (error) {
      state.healthy = false
      console.error('[WebSocket] fallback history sync failed:', error)
    }
    if (!current()) return
    failures = state.healthy ? 0 : Math.min(3, failures + 1)
    const delay = Math.min(30000, 5000 * 2 ** failures)
    state.timer = setTimeout(poll, delay * (0.85 + Math.random() * 0.15))
  }
  state.timer = setTimeout(poll, 4500 + Math.random() * 1000)
}

function scheduleReconnect(reason: string) {
  if (!canReconnect() || socket || reconnectTimer !== null) return
  startHistoryFallback()

  // 达到退避上限后仍继续低频尝试，直到网络恢复或手动退出。
  reconnectAttempts = Math.min(reconnectAttempts + 1, WS_MAX_RECONNECT_ATTEMPTS)
  const delay = getReconnectDelayMs(reconnectAttempts)
  console.warn(`[WebSocket] retry in ${delay}ms: ${reason}`)
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null
    void attemptReconnect()
  }, delay)
}

async function attemptReconnect() {
  if (!canReconnect() || socket || connecting) return
  const current = generation
  try {
    await connectWebSocketInternal()
  } catch (error) {
    if (current !== generation) return
    console.error('[WebSocket] reconnect failed:', error)
    scheduleReconnect('connect failed')
  }
}

function handleConnectionLost(reason: string) {
  if (manualClose || !socket) return
  cleanupSocket()
  scheduleReconnect(reason)
}

function reportActiveSessions() {
  const chat = useChatStore()
  void chat
    .reportActiveSessions(chat.isChatActive(chat.selectedChatId), true)
    .catch((error) => console.error('[WebSocket] active sessions:', error))
}

// 每个连接只有一条核对链。只补进度落后的会话，失败时先短间隔重试。
async function reconcileHistory(source: WebSocket, failures = 0, prefetch = false, started?: RecentHistory) {
  let complete = false
  const current = () => source === socket && canReconnect()
  try {
    const recovery = prefetch || (failures > 0 && failures <= 5) ? { current, prefetch, started } : undefined
    complete = (await useChatStore().loadList(true, true, recovery)) !== false
  } catch (error) {
    console.error('[WebSocket] history sync failed:', error)
  }
  if (!current()) return
  if (complete) reportActiveSessions()
  const tries = complete ? 0 : Math.min(7, failures + 1)
  const delay = complete ? HISTORY_INTERVAL_MS : Math.min(30_000, 750 * 2 ** (tries - 1))
  historyTimer = setTimeout(() => {
    historyTimer = null
    if (source === socket && canReconnect()) void reconcileHistory(source, tries)
  }, delay)
}

function recoverOnWake(event: Event) {
  if (!canReconnect()) return
  if (event.type === 'online' || event.type === HTTP_RESTORED_EVENT) useMessageDbStore().wakePendingChecks()
  if (connecting) return
  if (event.type === HTTP_RESTORED_EVENT) {
    if (socket || Date.now() - lastHttpWakeAt < 5000) return
    lastHttpWakeAt = Date.now()
  }
  if (typeof document !== 'undefined' && event.type === 'visibilitychange' && document.hidden) return
  if (socket && (event.type === 'online' || Date.now() - lastResponseAt >= SILENT_TIMEOUT_MS)) cleanupSocket()
  if (!socket) {
    clearReconnectTimer()
    void attemptReconnect()
  }
}

function listenForWake(enable: boolean) {
  if (typeof window === 'undefined') return
  for (const name of ['online', 'pageshow', 'focus', HTTP_RESTORED_EVENT]) {
    if (enable) window.addEventListener(name, recoverOnWake)
    else window.removeEventListener(name, recoverOnWake)
  }
  if (typeof document !== 'undefined') {
    if (enable) document.addEventListener('visibilitychange', recoverOnWake)
    else document.removeEventListener('visibilitychange', recoverOnWake)
  }
}

function refreshContacts(type: 'apply' | 'notify' | 'connect', content?: unknown) {
  const event = content as { type?: string; action?: string; groupId?: string; chatId?: string; kind?: string } | null
  if (type === 'notify' && event?.action === 'chat_changed') {
    const id = event.chatId
    if (!id) return
    const chat = useChatStore()
    const session = chat.chatList.find((item) => item.id === id)?.sessionId ?? ''
    void chat
      .reconcileUnread(session, event.kind === 'delete' ? id : undefined)
      .catch((error) => console.error('[WebSocket] chat state refresh failed:', error))
    return
  }

  const contacts = useContactsStore()
  const reconnect = type === 'connect'
  const friends = event?.action === 'friend_requests_changed'
  const group = event?.action?.startsWith('group_')
  if (reconnect || friends) void contacts.fetchFriendList()
  if (reconnect || group) void contacts.refreshDirectory('groupList', event?.groupId)
  // 申请列表接口会标为已读，只有当前打开的页面才能主动获取。
  if (reconnect || friends || (type === 'apply' && event?.type === 'friend')) contacts.friendRequestRevision++
  if (reconnect || group || (type === 'apply' && event?.type === 'group')) contacts.groupNoticeRevision++
  void useHomeNavBadgeStore()
    .refreshContactsBadges()
    .catch((error) => console.error('[WebSocket] badge refresh failed:', error))
}

async function onMessage(msg: Message, source: WebSocket) {
  if (source !== socket || manualClose) return
  if (!msg || typeof msg !== 'object') {
    handleConnectionLost('transport error')
    return
  }
  if (msg.type === 'Text') {
    try {
      const response = JSON.parse(msg.data) as WsResponse
      if (!response?.route) return
      lastResponseAt = Date.now()
      if (response.route === 'history-reply' && response.code === 200) {
        acceptHistoryReply(response.seqId, response.data)
        return
      }
      // 收到首个心跳响应时，服务端已完成连接登记和旧活跃状态清理。
      if (response.route === WS_HEARTBEAT_ROUTE && !firstHeartbeat) {
        firstHeartbeat = true
        reportActiveSessions()
      }
      if (response.route === 'server') {
        const payload = response.data
        if (!payload) return
        // call 信令单独处理，避免进入聊天消息入库/提醒链路
        if (payload.type === 'call') {
          void handleAvCallWs(payload.content).catch((error) => {
            console.error('[WebSocket] handle call failed:', error)
          })
        } else if (payload.type === 'apply' || payload.type === 'notify') {
          refreshContacts(payload.type, payload.content)
        } else {
          // 落库失败不发确认，让服务端重试。重复投递仍需确认。
          await useWebSocketStore().receiveMsg((payload.content as ChatMessage) || null)
        }
        if (source === socket && !manualClose) {
          await sendWsRequest('ack', response.device, response.seqId)
        }
      }
    } catch (error) {
      console.error('[WebSocket] failed to process message:', error)
    }
    return
  }
  if (msg.type === 'Close') {
    console.log('[WebSocket] closed:', msg.data)
    void handleConnectionLost('server closed connection')
    return
  }
  console.log('[WebSocket] received:', msg)
}

function stopHeartbeat() {
  if (heartbeatTimer) {
    clearInterval(heartbeatTimer)
    heartbeatTimer = null
  }
}

async function sendHeartbeat() {
  const source = socket
  if (!source) return
  if (Date.now() - lastResponseAt >= SILENT_TIMEOUT_MS) {
    handleConnectionLost('heartbeat timed out')
    return
  }
  try {
    await sendWsRequest(WS_HEARTBEAT_ROUTE)
  } catch (error) {
    if (source !== socket) return
    console.error('[WebSocket] heartbeat failed:', error)
    void handleConnectionLost('heartbeat failed')
  }
}

function startHeartbeat() {
  stopHeartbeat()
  void sendHeartbeat()
  heartbeatTimer = setInterval(() => {
    void sendHeartbeat()
  }, WS_HEARTBEAT_INTERVAL_MS)
}

function closeTransport(connection: WebSocket) {
  // 断网时原生关闭请求也可能超时，不让它阻塞下一次连接。
  void connection.disconnect().catch(() => {})
}

function cleanupSocket() {
  setHistoryConnection()
  stopHeartbeat()
  if (historyTimer !== null) clearTimeout(historyTimer)
  historyTimer = null
  removeMessageListener?.()
  removeMessageListener = null
  const previous = socket
  socket = null
  if (previous) closeTransport(previous)
}

export function isWebSocketConnected(): boolean {
  return socket !== null && Date.now() - lastResponseAt < SILENT_TIMEOUT_MS
}

async function openSocket(wsUrl: string, token: string, current: number) {
  let expired = false
  let dialing = true
  let joined: WebSocket | undefined
  let earlyTimer: ReturnType<typeof setTimeout> | undefined
  let started: RecentHistory | undefined
  let timeout: ReturnType<typeof setTimeout> | undefined
  const deadline = new Promise<never>((_, reject) => {
    timeout = setTimeout(() => {
      expired = true
      reject(new Error('WebSocket connection timed out'))
    }, CONNECT_TIMEOUT_MS)
  })
  try {
    const target = new URL(wsUrl)
    target.searchParams.set('instance', instance)
    target.searchParams.set('attempt', String(++dialSequence))
    if (dialSequence > 1 && !fallback?.healthy) {
      // 立即拒连时不增加 HTTP 请求。握手较慢时复用同一轮补拉，失败或换号即失效。
      const valid = () =>
        !manualClose &&
        generation === current &&
        useUserStore().authInfo.token === token &&
        (dialing || joined === socket)
      earlyTimer = setTimeout(() => {
        if (valid()) started = useChatStore().prefetchRecentHistory(valid)
      }, 250)
    }
    const connection = WebSocket.connect(target.toString(), {
      headers: { Authorization: token, device: WS_DEVICE }
    }).then((connected) => {
      if (expired || current !== generation || manualClose || useUserStore().authInfo.token !== token) {
        closeTransport(connected)
        return
      }
      return connected
    })
    const connected = await Promise.race([connection, deadline])
    if (!connected) return
    if (current !== generation || manualClose || useUserStore().authInfo.token !== token) {
      closeTransport(connected)
      return
    }
    socket = connected
    joined = connected
    setHistoryConnection(`${instance}:${dialSequence}`)
    removeMessageListener = connected.addListener((msg) => {
      if (useUserStore().authInfo.token === token) void onMessage(msg, connected)
    })
    lastResponseAt = Date.now()
    firstHeartbeat = false
    resetReconnectState()
    useMessageDbStore().wakePendingChecks()
    startHeartbeat()
    reportActiveSessions()
    void reconcileHistory(connected, 0, dialSequence > 1, started)
    refreshContacts('connect')
  } finally {
    dialing = false
    clearTimeout(earlyTimer)
    clearTimeout(timeout)
  }
}

async function connectWebSocketInternal(): Promise<void> {
  if (connecting) return connecting
  const token = useUserStore().authInfo.token
  const url = getWsUrl()
  if (!token || !url) return
  const current = generation
  cleanupSocket()
  const attempt = openSocket(url, token, current)
  connecting = attempt
  try {
    await attempt
  } catch (error) {
    if (current === generation) cleanupSocket()
    throw error
  } finally {
    if (connecting === attempt) connecting = null
  }
}

/** 建立 WebSocket 连接*/
export async function connectWebSocket(): Promise<void> {
  manualClose = false
  listenForWake(true)
  const current = generation
  resetReconnectState()

  try {
    await connectWebSocketInternal()
  } catch (error) {
    if (current !== generation) return
    console.error('[WebSocket] connect failed:', error)
    scheduleReconnect('initial connect failed')
    throw error
  }
}

/** 发ws 请求 */
export async function sendWsRequest(route: string, device?: string, seqId?: string, data?: unknown): Promise<void> {
  if (!socket) {
    throw new Error('WebSocket is not connected')
  }
  const payload = buildRequest(route, device, seqId, data)
  await socket.send(JSON.stringify(payload))
}

/** 关闭连接并停止心跳（不会触发重连）*/
export async function disconnectWebSocket(): Promise<void> {
  manualClose = true
  generation++
  connecting = null
  listenForWake(false)
  resetReconnectState()
  cleanupSocket()
  console.log('[WebSocket] disconnected')
}
