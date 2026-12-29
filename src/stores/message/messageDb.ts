import { messageApi } from '@/api'
import { useChatStore } from '@/stores/chat/chat'
import { useSendingMessagesStore } from '@/stores/message/sendingMessages'
import {
  batchInsertMessages,
  deleteMessageById,
  advanceSyncCursor,
  getSyncCursor,
  getSyncCursors,
  queryConfirmedMessage,
  queryUnconfirmedSends,
  queryMessageById,
  queryMessagesByIds,
  queryMessagesByPage,
  searchSessionsByKeyword,
  softDeleteMessageById,
  softDeleteMessagesBySessionId,
  updateMessageLocalExt
} from '@/db/message'
import type { DbMessage, MessageDateRange, MessageSessionSearchHit } from '@/db/message'
import type {
  FileMessageLocalExt,
  ImageMessageLocalExt,
  Message,
  StickerMessageLocalExt,
  VideoMessageLocalExt
} from '@/types/api/message'
import { serializeMessageLocalExt, parseMessageLocalExt } from '@/utils/message/messageLocalExt'
import { nowBackendDatetime } from '@/utils/common/time'
import { useUserStore } from '@/stores/user/user'
import { defineStore } from 'pinia'

const LOCAL_EXT_MSG_TYPES = new Set(['file', 'image', 'video', 'sticker'])

function getCurrentUserId() {
  return useUserStore().authInfo.userId?.trim() || ''
}

function mapDbMessageToMessage(dbMsg: DbMessage): Message {
  const content = JSON.parse(dbMsg.content)
  const base = {
    id: dbMsg.id,
    clientMsgId: dbMsg.clientMsgId || undefined,
    sessionId: dbMsg.sessionId,
    fromId: dbMsg.fromId,
    toId: dbMsg.toId,
    fromType: dbMsg.fromType,
    isShowTime: dbMsg.isShowTime === 1,
    status: dbMsg.status,
    sceneType: dbMsg.sceneType,
    quoteMsgId: dbMsg.quoteMsgId,
    keywordContent: dbMsg.keywordContent,
    createdAt: dbMsg.createdAt,
    updatedAt: dbMsg.updatedAt,
    failReason: dbMsg.failReason
  }

  if (LOCAL_EXT_MSG_TYPES.has(dbMsg.msgType)) {
    return {
      ...base,
      msgType: dbMsg.msgType as 'file' | 'image' | 'video' | 'sticker',
      content,
      localExt: parseMessageLocalExt(dbMsg.msgType, dbMsg.localExt) as
        | FileMessageLocalExt
        | ImageMessageLocalExt
        | VideoMessageLocalExt
        | StickerMessageLocalExt
        | undefined
    } as Message
  }

  return {
    ...base,
    msgType: dbMsg.msgType as Message['msgType'],
    content
  } as Message
}

function toRows(userId: string, messages: Message[]): DbMessage[] {
  return messages.map((msg) => ({
    id: msg.id,
    clientMsgId: msg.clientMsgId,
    userId,
    sessionId: msg.sessionId,
    fromId: msg.fromId,
    toId: msg.toId,
    msgType: msg.msgType,
    fromType: msg.fromType,
    isShowTime: msg.isShowTime ? 1 : 0,
    content: JSON.stringify(msg.content),
    status: msg.status,
    sceneType: msg.sceneType,
    quoteMsgId: msg.quoteMsgId,
    keywordContent: msg.keywordContent,
    createdAt: msg.createdAt,
    updatedAt: msg.updatedAt,
    failReason: msg.failReason,
    localExt: serializeMessageLocalExt(msg.msgType, msg.localExt)
  }))
}

// 多个会话同时恢复时限制核对请求，不占用正常发送和历史同步的并发额度。
const checks = new Map<string, Promise<Message | null>>()
const waitingChecks: Array<() => void> = []
const sleepingChecks = new Set<() => void>()
let activeChecks = 0
let recoverySequence = 0

const checkReplies = new Map<string, (rows: Message[]) => void>()
type CheckResponse = Awaited<ReturnType<typeof messageApi.list>>

function confirmsSend(message: Message, row: Message) {
  return (
    row &&
    row.fromId === message.fromId &&
    row.sessionId === message.sessionId &&
    row.clientMsgId === message.id &&
    /^[1-9]\d*$/.test(row.id) &&
    row.status !== 'failed'
  )
}

async function checkSend(
  message: Message,
  current: () => boolean,
  copies: Map<string, CheckResponse | undefined>,
  mirrorUntil = 0
) {
  if (activeChecks >= 4) await new Promise<void>((resolve) => waitingChecks.push(resolve))
  else activeChecks++
  try {
    if (!current()) return
    const params = { sessionId: message.sessionId, clientMsgId: message.id, limit: 1 }
    if (!historyConnection) return await messageApi.list(params).catch(() => null)
    // 每次查证独立编号。HTTP 与实时连接上的同一份结果只能计一次。
    const recoveryKey = `${historyConnection}:${crypto.randomUUID()}`
    const controller = new AbortController()
    copies.set(recoveryKey, undefined)
    const copy = new Promise<CheckResponse>((resolve) => {
      checkReplies.set(recoveryKey, (data) => {
        if (!current() || (data.length && (data.length !== 1 || !confirmsSend(message, data[0])))) return
        const result = { code: 0, msg: '', data }
        checkReplies.delete(recoveryKey)
        copies.set(recoveryKey, result)
        resolve(result)
        controller.abort()
      })
    })
    const http = messageApi.list({ ...params, recoveryKey }, undefined, controller.signal).catch(() => null)
    let result = await Promise.race([http, copy])
    // 新连接上的第一次查证若 HTTP 先断，给同一查询的实时回复留出已观测的往返时间。
    // 两路共用一个编号，只结算一次，HTTP 的耗时也计入这个窗口。
    const left = mirrorUntil - Date.now()
    if (left > 0 && current() && (result === null || result.code === 1)) {
      let timer: ReturnType<typeof setTimeout> | undefined
      try {
        const failed = result
        result = await Promise.race([
          copy,
          new Promise<typeof failed>((resolve) => {
            timer = setTimeout(() => resolve(failed), left)
          })
        ])
      } finally {
        clearTimeout(timer)
      }
    }
    if (result && result.code !== 1) {
      copies.delete(recoveryKey)
      checkReplies.delete(recoveryKey)
    }
    return result
  } finally {
    const next = waitingChecks.shift()
    if (next) next()
    else activeChecks--
  }
}

function checkKey(userId: string, token: string, localId: string) {
  return JSON.stringify([userId, token, localId])
}

async function resolveSend(
  message: Message,
  token: string,
  sentAt: number,
  onPending?: () => void
): Promise<Message | null> {
  const { id, sessionId, fromId: userId } = message
  // 代理断开后仍可能转发原请求。保留原请求的超时窗口，再给正在提交的事务留出余量。
  const earliestFailure = sentAt + messageApi.SEND_TIMEOUT_MS + 1500
  const current = () => getCurrentUserId() === userId && useUserStore().authInfo.token === token
  let misses = 0
  let delay = 600
  let lastWake = -Infinity
  let quickRounds = 0
  let recoverLoss = false
  let observedRoundTrip = 0
  let pending = false
  const copies = new Map<string, CheckResponse | undefined>()
  try {
    while (current()) {
      // 已由推送、历史补齐或其他窗口确认时，即使 HTTP 仍不可用也可以结束。
      const cached = await queryConfirmedMessage(userId, sessionId, id)
      if (!current()) return null
      if (cached) return mapDbMessageToMessage(cached)
      const queriedAt = Date.now()
      const sequence = recoverySequence
      // 只有超过保护期且网络已恢复才错开并行查证，单条最多三路，仍受全局四路限制。
      const rapid = queriedAt >= earliestFailure && quickRounds > 0
      const supplement: boolean = recoverLoss && rapid && activeChecks === 0
      recoverLoss = false
      const width: number = supplement ? 3 : rapid ? Math.max(1, 3 - misses) : 1
      // 并行核对时，丢失的只读请求可提前使用下一轮额度，不等其余慢响应。
      const replaceLost: boolean = width > 1 && quickRounds >= 2
      if (rapid) quickRounds -= replaceLost ? 2 : 1
      const previous = new Set(copies.keys())
      let slowLoss = false
      let stopSupplement = false
      let remaining = 3 - misses
      const lookup = async (mirrorUntil = 0) => {
        // 排队时间不代表丢包。只用直接取得名额的请求判断传输是否已经耗尽补查等待时间。
        const immediate = activeChecks < 4
        const start = Date.now()
        const response = await checkSend(message, current, copies, mirrorUntil)
        if (response === null || response?.code === 1) {
          if (immediate && Date.now() - start >= 300) slowLoss = true
          else if (supplement) stopSupplement = true
        } else if (response?.code !== 0 || !Array.isArray(response.data) || response.data.length) {
          stopSupplement = true
        } else {
          if (immediate && rapid) observedRoundTrip = Math.max(observedRoundTrip, Date.now() - start)
          if (--remaining <= 0) stopSupplement = true
        }
        return response
      }
      // 握手前的 HTTP 丢包不代表刚恢复的实时通道也丢包。先用一次补查验证它，
      // 若仍无回复，剩余并发和总次数沿用同一轮的额度。
      const probe = supplement && misses === 2 && !!historyConnection && !previous.size && observedRoundTrip > 0
      const initial = probe ? await lookup(queriedAt + Math.min(observedRoundTrip, delay)) : undefined
      const stop = () => {
        if (stopSupplement || !current() || activeChecks >= 4) return true
        let needed = remaining
        for (const copy of copies.values()) {
          if (copy && (copy.data?.length || --needed <= 0)) return true
        }
        return false
      }
      const responses = await Promise.all(
        Array.from({ length: width }, async (_, index) => {
          if (supplement && stop()) return
          if (index) await new Promise<void>((resolve) => setTimeout(resolve, index * 200))
          if (supplement && stop()) return
          const response = await lookup()
          if (probe && index === 0) return response
          if ((!replaceLost && !supplement) || !current() || (response !== null && response?.code !== 1))
            return response
          await new Promise<void>((resolve) => setTimeout(resolve, 300))
          if (supplement && stop()) return response
          return lookup()
        })
      )
      if (initial) responses.push(initial)
      // HTTP 先报错时，副本可能在下一轮中到达。只保留保护期之后的未决编号，
      // 最多跨一轮，已计数的编号立即销毁，不延长等待时间也不重发消息。
      for (const [key, result] of copies) {
        if (result) responses.push(result)
        if (result || previous.has(key) || queriedAt < earliestFailure) {
          copies.delete(key)
          checkReplies.delete(key)
        }
      }
      if (!current()) return null
      // 等同一轮全部响应再决定失败。有效回执优先于空结果和权限错误。
      const matches = responses.flatMap((res) => (res?.code === 0 && Array.isArray(res.data) ? res.data : []))
      const match = matches.find((row) => confirmsSend(message, row))
      if (match) {
        await batchInsertMessages(toRows(userId, [match]), true).catch((error) => {
          console.error('[message] failed to cache confirmed send', error)
        })
        return current() ? match : null
      }
      if (responses.some((res) => res && [400, 403, 404, 422].includes(res.code))) break
      // 非空但不匹配的响应也不能证明这条消息未送达。
      const valid = responses.filter(
        (res) => res?.code === 0 && Array.isArray(res.data) && res.data.length === 0
      ).length
      if (valid) {
        // 至少三次有效查询未命中，且最后一次查询发起于截止时间之后。网络错误不计为空。
        misses += valid
        if (misses >= 3 && queriedAt >= earliestFailure) break
        // 已经查通但仍慢丢包时，把最后一轮空闲名额用于交错补查。最多三路各补一次，
        // 仍等齐在途结果再判断。全断、服务端错误和持续丢包均回到原有退避。
        recoverLoss = replaceLost && quickRounds === 1 && slowLoss && !stopSupplement
        if (queriedAt >= earliestFailure && width === 1 && misses === 1) quickRounds = 2
        delay = Math.min(10_000, 1000 * 2 ** (misses - 1), Math.max(1000, earliestFailure - Date.now()))
      }

      if (!pending) {
        pending = true
        // 关窗或重启也能按原标识核对，绝不自动重发正文。
        await batchInsertMessages(toRows(userId, [{ ...message, status: 'sending' }]), true)
        onPending?.()
      }
      // 联网后立即按原发送标识查证。频繁抖动时限制提前唤醒，仍共用四个查询名额。
      const restored = await new Promise<boolean>((resolve) => {
        const wake = () => {
          if (!current() || Date.now() - lastWake < 5000) return
          lastWake = Date.now()
          clearTimeout(timer)
          sleepingChecks.delete(wake)
          resolve(true)
        }
        const timer = setTimeout(
          () => {
            sleepingChecks.delete(wake)
            resolve(false)
          },
          quickRounds > 0 && Date.now() >= earliestFailure ? Math.min(delay, 200) : delay
        )
        sleepingChecks.add(wake)
        // 网络恢复通知可能恰好发生在上一轮查证期间。
        if (sequence !== recoverySequence) wake()
      })
      if (restored) {
        quickRounds = 3
        observedRoundTrip = 0
      }
      delay = restored ? 600 : Math.min(10000, delay * 2)
    }
  } finally {
    for (const key of copies.keys()) checkReplies.delete(key)
  }
  if (!current()) return null
  return persistFailure(message)
}

async function persistFailure(message: Message) {
  const { fromId: userId, sessionId, id } = message
  await batchInsertMessages(toRows(userId, [message]))
  const confirmed = await queryConfirmedMessage(userId, sessionId, id)
  return confirmed && getCurrentUserId() === userId ? mapDbMessageToMessage(confirmed) : null
}

const SYNC_PAGE_SIZE = 400
const MAX_PARALLEL_SESSIONS = 4
type SyncResult = { latestId?: string; complete: boolean; added: boolean }
type SyncJob = {
  task: Promise<SyncResult>
  repeat: boolean
  recovery?: () => boolean
  request?: AbortController
}
const pendingSync = new Map<string, SyncJob>()
const RECOVERY_RETRY_MS = [150, 350, 1800, 3600]
let activeSyncBatches = 0

// 重连时只对同一游标的慢读取补发只读请求。所有会话合计最多两条额外请求，
// 每页仍共用原来的五次额度。正常翻页、发送和确认请求不参与。
let extraHistoryReads = 0
const historyWaiters = new Set<() => void>()
const MAX_EXTRA_HISTORY_READS = 2
const SLOW_HISTORY_MS = 1400

// HTTP 查询仍是唯一数据源。仅补查时监听同一次查询经当前连接回送的副本。
let historyConnection: string | undefined
const historyReplies = new Map<string, (page: Message[]) => void>()
// 只保留短期关联号，不缓存消息。上一轮耗尽 HTTP 次数后，同一连接、账号和游标
// 的下一轮可以接收仍在传输中的副本，不延长超时，也不增加重试次数。
const missedReplies = new Map<
  string,
  { key: string; cursor?: string; expires: number; userId: string; token: string; slowLoss: boolean }
>()

export function setHistoryConnection(id?: string) {
  historyConnection = id
  checkReplies.clear()
  historyReplies.clear()
  missedReplies.clear()
}

export function acceptHistoryReply(key: string, page: unknown) {
  if (Array.isArray(page)) checkReplies.get(key)?.(page)
  if (Array.isArray(page) && page.length && page.length <= SYNC_PAGE_SIZE) historyReplies.get(key)?.(page)
}

async function recoverPage(
  sessionId: string,
  sinceMsgId: string | undefined,
  request: AbortController,
  current: () => boolean
) {
  type Reply = Awaited<ReturnType<typeof messageApi.list>>
  type ReadResult = { attempt: number; res: Reply; elapsed: number }
  const pending = new Map<number, Promise<ReadResult>>()
  let recoveryKey: string | undefined
  let copy: Promise<ReadResult> | undefined
  const { userId, token } = useUserStore().authInfo
  const missed = missedReplies.get(sessionId)
  missedReplies.delete(sessionId)
  const previousKey =
    missed &&
    missed.cursor === sinceMsgId &&
    missed.userId === userId &&
    missed.token === token &&
    missed.expires > Date.now()
      ? missed.key
      : undefined
  let attempts = 0
  // 只有同一游标已用尽整轮且确实经历慢丢包，才继承丢包状态。
  // 复查时可借用无人等待的第二个共享名额，不重置为首次慢查询。
  const depleted = Boolean(previousKey && missed?.slowLoss)
  const startedBeforeConnect = !historyConnection
  let slowLoss = depleted
  let overloaded = false
  const releaseExtra = (count = 1) => {
    extraHistoryReads -= count
    for (const wake of historyWaiters) wake()
  }
  const start = () => {
    const attempt = ++attempts
    const started = Date.now()
    const timeout = attempt <= 2 ? 8000 * attempt : undefined
    if ((attempt > 1 || previousKey) && historyConnection && !overloaded && !recoveryKey) {
      const key = previousKey ?? `${historyConnection}:${crypto.randomUUID()}`
      recoveryKey = key
      copy = new Promise((resolve) => {
        historyReplies.set(key, (data) => {
          if (
            data.every(
              (row) => row?.sessionId === sessionId && /^\d+$/.test(row.id) && (!sinceMsgId || row.id > sinceMsgId)
            )
          ) {
            resolve({ attempt: 0, res: { code: 0, msg: '', data }, elapsed: 0 })
          }
        })
      })
    }
    const params = { sessionId, sinceMsgId, limit: SYNC_PAGE_SIZE }
    const read = messageApi.list(
      recoveryKey && !overloaded ? { ...params, recoveryKey } : params,
      timeout,
      request.signal
    )
    pending.set(
      attempt,
      read.then((res) => ({ attempt, res, elapsed: Date.now() - started }))
    )
  }
  let delay: number | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let wake: (() => void) | undefined
  try {
    start()
    while (current() && !request.signal.aborted) {
      const waits: Promise<ReadResult | undefined>[] = [...pending.values()]
      if (copy) waits.push(copy)
      // 握手前的在途请求没有实时回传通道。已丢过慢请求且新连接就绪时，
      // 允许这一页使用空闲名额，不必先等整轮旧请求耗尽。仍共用五次额度。
      const canBorrow =
        (depleted || (startedBeforeConnect && historyConnection)) &&
        slowLoss &&
        pending.size === 2 &&
        !historyWaiters.size &&
        extraHistoryReads < MAX_EXTRA_HISTORY_READS
      const canStart = !pending.size || (!overloaded && (pending.size === 1 || canBorrow))
      if (canStart && attempts <= RECOVERY_RETRY_MS.length) {
        // 正常慢响应先等一轮。已观察到慢链路丢包时，缩短下一次错开的间隔。
        waits.push(
          new Promise((resolve) => {
            timer = setTimeout(
              () => {
                wake = () => resolve(undefined)
                if (pending.size === 1 && extraHistoryReads >= MAX_EXTRA_HISTORY_READS) historyWaiters.add(wake)
                else wake()
              },
              delay ?? (slowLoss ? 200 : SLOW_HISTORY_MS)
            )
          })
        )
      }
      const reply = await Promise.race(waits)
      clearTimeout(timer)
      if (wake) historyWaiters.delete(wake)
      if (!current() || request.signal.aborted) return
      if (!reply) {
        if (pending.size === 2 && (historyWaiters.size || extraHistoryReads >= MAX_EXTRA_HISTORY_READS)) continue
        if (pending.size && extraHistoryReads >= MAX_EXTRA_HISTORY_READS) {
          // 同时唤醒时名额可能被其他会话抢先使用。已等够的会话直接重新排队。
          delay = 0
          continue
        }
        start()
        if (pending.size > 1) extraHistoryReads++
        delay = undefined
        continue
      }
      if (reply.attempt === 0) return reply.res
      if (pending.size > 1) releaseExtra()
      pending.delete(reply.attempt)
      const { res, elapsed } = reply
      if (!(res.code === 1 || res.code === 408 || res.code >= 500)) return res
      if (res.code !== 1) overloaded = true
      slowLoss = !overloaded && res.code === 1 && elapsed >= 750
      const backoff = RECOVERY_RETRY_MS[attempts - 1]
      if (backoff === undefined) {
        if (!pending.size) {
          if (!overloaded && recoveryKey && historyReplies.has(recoveryKey)) {
            if (missedReplies.size >= 16) missedReplies.delete(missedReplies.keys().next().value!)
            missedReplies.set(sessionId, {
              key: recoveryKey,
              cursor: sinceMsgId,
              expires: Date.now() + 8000,
              userId,
              token,
              slowLoss
            })
          }
          return res
        }
        continue
      }
      delay = slowLoss ? 80 : backoff
    }
  } finally {
    if (recoveryKey) historyReplies.delete(recoveryKey)
    clearTimeout(timer)
    if (pending.size) request.abort()
    if (wake) historyWaiters.delete(wake)
    if (pending.size > 1) releaseExtra(pending.size - 1)
  }
}

async function pullHistory(
  userId: string,
  sessionId: string,
  token: string,
  background: boolean,
  result: SyncResult,
  job: SyncJob
) {
  const { recovery } = job
  let sinceMsgId = await getSyncCursor(userId, sessionId)
  const current = () => getCurrentUserId() === userId && useUserStore().authInfo.token === token
  while (current()) {
    // 重连时只重试当前丢失的页。最后一次仍给大页保留正常的传输时间。
    if ((recovery && !recovery()) || (job.repeat && job.recovery !== recovery)) {
      result.complete = false
      return
    }
    const request = new AbortController()
    job.request = request
    const res = recovery
      ? await recoverPage(sessionId, sinceMsgId, request, () => current() && recovery())
      : await messageApi.list({ sessionId, sinceMsgId, limit: SYNC_PAGE_SIZE }, undefined, request.signal)
    job.request = undefined
    if (!current()) return
    if (!res || res.code !== 0 || (recovery ? !recovery() : request.signal.aborted)) {
      result.complete = false
      return
    }
    if (!res.data?.length) return

    // 兼容未实现 limit、只按时间排序的旧服务端。
    let last = sinceMsgId ?? ''
    for (const message of res.data) {
      if (message.sessionId !== sessionId || !/^\d+$/.test(message.id)) {
        throw new Error('Invalid message history response')
      }
      if (message.id > last) last = message.id
    }
    if (last === sinceMsgId) return

    // 后台核对只补缺口，重复记录不触发窗口刷新。
    const inserted = await batchInsertMessages(toRows(userId, res.data), background)
    if (inserted) result.added = true
    result.latestId = last
    await advanceSyncCursor(userId, sessionId, last)
    if (res.data.length !== SYNC_PAGE_SIZE) return
    sinceMsgId = last
  }
}

type MessageDbStore = {
  syncingMessages: boolean
  historyRevisionBySession: Record<string, number>
}

export const useMessageDbStore = defineStore('messageDb', {
  persist: false,
  share: { enable: true, initialize: true },
  state: (): MessageDbStore => ({
    syncingMessages: false,
    historyRevisionBySession: {}
  }),
  actions: {
    /**
     * 将消息保存到本地数据库
     */
    async saveMessages(messages: Message[]) {
      if (messages.length === 0) return

      const userId = getCurrentUserId()
      if (!userId) return

      await batchInsertMessages(toRows(userId, messages))
    },

    async insertIncomingMessage(msg: Message) {
      const userId = getCurrentUserId()
      if (!userId) return false
      return (await batchInsertMessages(toRows(userId, [msg]), true)) > 0
    },

    async saveFailedMessage(
      message: Message,
      verifyServer = false,
      onPending?: () => void,
      sentAt = Date.now()
    ): Promise<Message | null> {
      const userId = getCurrentUserId()
      if (!userId || userId !== message.fromId || !message.id.startsWith('local-')) return null
      if (!verifyServer) return persistFailure(message)
      const { token } = useUserStore().authInfo
      const key = checkKey(userId, token, message.id)
      const existing = checks.get(key)
      if (existing) return existing
      const task = resolveSend(message, token, sentAt, onPending).finally(() => checks.delete(key))
      checks.set(key, task)
      return task
    },

    wakePendingChecks() {
      recoverySequence++
      for (const wake of sleepingChecks) wake()
    },

    async resumeUnconfirmedSends() {
      const { userId, token } = useUserStore().authInfo
      if (!userId || !token) return
      const current = () => userId === getCurrentUserId() && token === useUserStore().authInfo.token
      const rows = await queryUnconfirmedSends(userId)
      for (const row of rows) {
        if (!current()) return
        if (checks.has(checkKey(userId, token, row.id))) continue
        const msg = mapDbMessageToMessage(row)
        void this.saveFailedMessage({ ...msg, status: 'failed' }, true)
          .then((confirmed) => {
            if (!current()) return
            const sending = useSendingMessagesStore()
            if (
              sending
                .getMessages(row.toId)
                .some((m) => m.id === row.id && m.sessionId === row.sessionId && m.fromId === userId)
            ) {
              sending.removeMessage(row.toId, row.id)
            }
            if (confirmed) useChatStore().onReceiveMessage(confirmed)
            this.historyRevisionBySession[row.sessionId] = (this.historyRevisionBySession[row.sessionId] ?? 0) + 1
          })
          .catch((error) => console.error('[message] failed to resume send confirmation', error))
      }
    },

    async replaceLocalWithServer(localId: string, serverMsg: Message) {
      const userId = getCurrentUserId()
      if (!userId) return
      await batchInsertMessages(toRows(userId, [serverMsg]))
      if (localId !== serverMsg.id) await deleteMessageById(userId, localId)
    },

    async updateFileMessageLocalExt(messageId: string, localExt: FileMessageLocalExt) {
      const serialized = serializeMessageLocalExt('file', localExt)
      if (!serialized) return
      await updateMessageLocalExt(getCurrentUserId(), messageId, serialized)
    },

    async updateImageMessageLocalExt(messageId: string, localExt: ImageMessageLocalExt) {
      const serialized = serializeMessageLocalExt('image', localExt)
      if (!serialized) return
      await updateMessageLocalExt(getCurrentUserId(), messageId, serialized)
    },

    async updateVideoMessageLocalExt(messageId: string, localExt: VideoMessageLocalExt) {
      const serialized = serializeMessageLocalExt('video', localExt)
      if (!serialized) return
      await updateMessageLocalExt(getCurrentUserId(), messageId, serialized)
    },

    async updateStickerMessageLocalExt(messageId: string, localExt: StickerMessageLocalExt) {
      const serialized = serializeMessageLocalExt('sticker', localExt)
      if (!serialized) return
      await updateMessageLocalExt(getCurrentUserId(), messageId, serialized)
    },

    /**
     * 根据 id 从本地库查询单条消息
     */
    async getMessageById(id: string): Promise<Message | null> {
      if (!id) return null
      const dbMsg = await queryMessageById(getCurrentUserId(), id)
      if (!dbMsg) return null
      return mapDbMessageToMessage(dbMsg)
    },

    /**
     * 根据 ids 批量从本地库查询消息
     */
    async getMessagesByIds(ids: string[]): Promise<Map<string, Message>> {
      const dbMsgs = await queryMessagesByIds(getCurrentUserId(), ids)
      const map = new Map<string, Message>()
      dbMsgs.forEach((dbMsg) => {
        map.set(dbMsg.id, mapDbMessageToMessage(dbMsg))
      })
      return map
    },

    /**
     * 从本地数据库加载消息（分页）
     */
    async loadMessagesFromDb(
      sessionId: string,
      page: number,
      pageSize: number,
      msgType?: string,
      dateRange?: MessageDateRange,
      keyword?: string,
      before?: { createdAt: string; id: string }
    ) {
      const userId = getCurrentUserId()
      if (!userId || !sessionId) {
        return { records: [] as Message[], page, pageSize, hasMore: false }
      }

      const result = await queryMessagesByPage({
        userId,
        sessionId,
        page,
        pageSize,
        msgType,
        dateRange,
        keyword,
        before
      })
      const messages = result.records.map(mapDbMessageToMessage)
      return {
        records: messages,
        page: result.page,
        pageSize: result.pageSize,
        hasMore: messages.length > 0 && messages.length >= pageSize
      }
    },

    /**
     * 跨会话关键词搜索（按 session 聚合）
     */
    async searchSessionsByKeyword(keyword: string): Promise<MessageSessionSearchHit[]> {
      const userId = getCurrentUserId()
      if (!userId || !keyword.trim()) return []
      return searchSessionsByKeyword(userId, keyword)
    },

    /**
     * 软删除本地单条消息
     */
    async deleteLocalMessage(id: string) {
      if (!id) return
      await softDeleteMessageById(getCurrentUserId(), id, nowBackendDatetime())
    },

    /**
     * 软删除指定会话的聊天记录（设置 deletedAt 为当前时间）
     */
    async deleteChatHistoryBySession(sessionId: string) {
      const userId = getCurrentUserId()
      if (!userId || !sessionId) return
      await softDeleteMessagesBySessionId(userId, sessionId, nowBackendDatetime())
    },

    async syncMessagesFromCloud(sessionId: string, background = false, recovery?: () => boolean): Promise<SyncResult> {
      const userId = getCurrentUserId()
      const { token } = useUserStore().authInfo
      const result: SyncResult = { complete: true, added: false }
      if (!userId || !sessionId) return result
      const key = JSON.stringify([userId, token, sessionId])
      const existing = pendingSync.get(key)
      if (existing) {
        // 重连撞上旧请求时必须再核对一次，即使旧请求还未开始写入。
        existing.repeat = true
        // 只取消旧连接在途的只读请求。已开始的本地写入和游标更新必须完整执行。
        if (recovery && !existing.recovery?.()) {
          existing.recovery = recovery
          existing.request?.abort()
        } else if (!recovery && existing.recovery && !existing.recovery()) {
          existing.recovery = undefined
        }
        return existing.task
      }
      const job: SyncJob = { task: Promise.resolve(result), repeat: false, recovery }
      const execute = async () => {
        try {
          do {
            job.repeat = false
            result.complete = true
            await pullHistory(userId, sessionId, token, background, result, job)
          } while (job.repeat && getCurrentUserId() === userId && useUserStore().authInfo.token === token)
          return result
        } finally {
          pendingSync.delete(key)
          if (background && result.added && getCurrentUserId() === userId && useUserStore().authInfo.token === token) {
            this.historyRevisionBySession[sessionId] = (this.historyRevisionBySession[sessionId] ?? 0) + 1
          }
        }
      }
      job.task = execute()
      pendingSync.set(key, job)
      return job.task
    },

    async syncAllMessagesFromCloud(
      sessionIds: string[],
      backgroundHeads?: Map<string, string>,
      recovery?: () => boolean
    ) {
      const userId = getCurrentUserId()
      const { token } = useUserStore().authInfo
      const summary = { complete: true, latest: new Map<string, string>() }
      void this.resumeUnconfirmedSends().catch((error) =>
        console.error('[message] failed to load unconfirmed sends', error)
      )
      if (!userId || sessionIds.length === 0) return summary

      let sessions = [...new Set(sessionIds)]
      if (backgroundHeads) {
        // 每轮只查一次本地进度，避免向所有没有新消息的会话逐个发送 HTTP 请求。
        const cursors = await getSyncCursors(userId)
        sessions = sessions.filter((id) => {
          const head = backgroundHeads.get(id)
          return head !== undefined && head !== cursors.get(id)
        })
      }
      let index = 0
      const worker = async () => {
        while (index < sessions.length && getCurrentUserId() === userId && useUserStore().authInfo.token === token) {
          if (recovery && !recovery()) {
            summary.complete = false
            return
          }
          const sessionId = sessions[index++]
          try {
            const result = await this.syncMessagesFromCloud(sessionId, !!backgroundHeads, recovery)
            if (!result.complete) summary.complete = false
            if (result.latestId) summary.latest.set(sessionId, result.latestId)
          } catch (error) {
            summary.complete = false
            console.error('[message] sync failed', error)
          }
        }
      }

      if (!backgroundHeads) {
        activeSyncBatches++
        this.syncingMessages = true
      }
      try {
        await Promise.all(Array.from({ length: Math.min(sessions.length, MAX_PARALLEL_SESSIONS) }, worker))
        return summary
      } finally {
        if (!backgroundHeads) this.syncingMessages = --activeSyncBatches > 0
      }
    }
  }
})
