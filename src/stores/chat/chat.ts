import { chatApi } from '@/api'
import router from '@/router'
import { useMessageDbStore } from '@/stores/message/messageDb'
import { useChatDetachedStore } from '@/stores/chat/chatDetached'
import { useUserStore } from '@/stores/user/user'
import type { Chat } from '@/types/api/chat'
import type { Message } from '@/types/api/message'
import { closeChatSessionWindow } from '@/utils/desktop/window'
import { defineStore } from 'pinia'
import { isValidBackendTime, nowBackendDatetime, parseBackendTime } from '@/utils/common/time'

const MESSAGE_TAB_PATH = '/home/message'

type ChatFlag = 'peerIsTop' | 'peerIsMute'
export type RecentHistory = Promise<readonly [string, string | undefined]>[]

// 请求只属于发起它的窗口，不参与 Pinia 跨窗口序列化。
let listRequest = 0
let appliedRequest = 0
let activeReport = Promise.resolve()
let activeReportId = 0
const pendingFlags = new Map<string, { confirmed?: boolean; tail: Promise<void> }>()
const pendingReads = new Map<string, { count: number }[]>()
let unreadRefresh:
  | { userId: string; token: string; sessions: Set<string>; deleted: Set<string>; dirty: boolean }
  | undefined
let nextUnreadRefresh = 0
const UNREAD_REFRESH_INTERVAL = 1200
const READ_INTERVAL = 400
type DisplayedRead = {
  userId: string
  token: string
  sessionId: string
  latest: string
  busy: boolean
  retry: number
  nextAt: number
}
const displayedReads = new Map<string, DisplayedRead>()

function currentRead(chatId: string) {
  const read = displayedReads.get(chatId)
  if (!read) return
  const { userId, token } = useUserStore().authInfo
  if (userId === read.userId && token === read.token) return read
  displayedReads.delete(chatId)
}

// 每个窗口只上报真正展示过的最高 ID。切换会话后可以补发该进度，但不能取新的预览代替它。
async function flushDisplayedRead(chatId: string, read: DisplayedRead) {
  if (read.busy) return
  read.busy = true
  try {
    while (currentRead(chatId) === read) {
      const delay = read.nextAt - Date.now()
      if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay))
      if (currentRead(chatId) !== read) return
      const lastReadId = read.latest
      read.nextAt = Date.now() + READ_INTERVAL
      const result = await chatApi.markRead({ chatId, lastReadId }).catch(() => null)
      if (result?.code === 0) {
        read.retry = 0
        if (lastReadId === read.latest) return
      } else {
        read.nextAt = Date.now() + Math.min(30_000, 3000 * 2 ** read.retry)
        read.retry = Math.min(4, read.retry + 1)
      }
    }
  } finally {
    read.busy = false
  }
}

function serverId(msg?: Message | null) {
  return msg && msg.status !== 'failed' && /^[1-9]\d*$/.test(msg.id) ? msg.id : ''
}

// 雪花 ID 超过 JS 安全整数范围，不能转 Number 比较。
function isNewerId(a: string, b: string) {
  return !!a && !!b && (a.length !== b.length ? a.length > b.length : a > b)
}

// 只记录查询发起时可能与推送、已读或用户修改发生冲突的字段。
function captureChat(item: Chat) {
  return {
    lastId: item.lastMsgContent?.id,
    unreadNum: item.unreadNum,
    reading: pendingReads.has(item.id),
    peerRemark: item.peerRemark,
    peerIsTop: item.peerIsTop,
    peerIsMute: item.peerIsMute,
    settingTop: pendingFlags.has(`peerIsTop:${item.id}`),
    settingMute: pendingFlags.has(`peerIsMute:${item.id}`)
  }
}

function mergeChat(row: Chat, local: Chat, before: ReturnType<typeof captureChat>) {
  const current = captureChat(local)
  const samePreview = current.lastId === row.lastMsgContent?.id
  const received = before.lastId !== current.lastId
  const reading = before.reading || current.reading || (!received && before.unreadNum !== current.unreadNum)
  if (isNewerId(serverId(local.lastMsgContent), serverId(row.lastMsgContent)) || (received && !row.lastMsgContent)) {
    row.lastMsgContent = local.lastMsgContent
    row.updatedAt = local.updatedAt
    row.unreadNum = local.unreadNum
  } else if (samePreview && reading) {
    row.unreadNum = local.unreadNum
  }
  if (before.settingTop || current.settingTop || before.peerIsTop !== local.peerIsTop) row.peerIsTop = local.peerIsTop
  if (before.settingMute || current.settingMute || before.peerIsMute !== local.peerIsMute)
    row.peerIsMute = local.peerIsMute
  if (before.peerRemark !== local.peerRemark) row.peerRemark = local.peerRemark
}

type ChatStore = {
  chatList: Chat[]
  selectedChatId: string
  reopenTick: number
}

function getChatSortTime(chat: Chat) {
  const candidates = [chat.updatedAt, chat.lastMsgContent?.updatedAt, chat.lastMsgContent?.createdAt]
  for (const timeStr of candidates) {
    if (isValidBackendTime(timeStr)) {
      return parseBackendTime(timeStr!).getTime()
    }
  }
  return 0
}

function sortChatList(list: Chat[]) {
  return [...list].sort((a, b) => {
    const aTop = !!a.peerIsTop
    const bTop = !!b.peerIsTop
    if (aTop !== bTop) return aTop ? -1 : 1
    return getChatSortTime(b) - getChatSortTime(a)
  })
}

export const useChatStore = defineStore('chat', {
  persist: {
    pick: ['selectedChatId']
  },
  share: {
    enable: true,
    initialize: true
  },
  state: (): ChatStore => ({
    chatList: [],
    selectedChatId: '',
    reopenTick: 0
  }),
  actions: {
    markReopen() {
      this.$patch((state) => {
        state.reopenTick++
      })
    },

    detachChat(chatId: string) {
      if (!chatId) return
      useChatDetachedStore().detach(chatId)
      // 独立窗打开时主窗不能再选中该会话，保证列表只有一个选中态且右侧为空
      if (this.selectedChatId === chatId) {
        this.clearSelectedChatId()
      }
    },

    attachChat(chatId: string) {
      useChatDetachedStore().attach(chatId)
    },

    isDetachedChat(chatId: string) {
      return useChatDetachedStore().isDetached(chatId)
    },

    /** 是否正在查看该会话（主窗消息页选中或独立窗打开），用于未读/提醒，不用于列表高亮 */
    isChatActive(chatId: string) {
      if (useChatDetachedStore().isDetached(chatId)) return true
      // keep-alive 会保留 selectedChatId；离开消息 Tab 时不应视为正在查看
      return this.selectedChatId === chatId && router.currentRoute.value.path === MESSAGE_TAB_PATH
    },

    setSelectedChatId(chatId: string) {
      if (useChatDetachedStore().isDetached(chatId)) return

      if (this.selectedChatId !== chatId) {
        this.$patch((state) => {
          state.selectedChatId = chatId
        })
      }
    },

    confirmDisplayed(chatId: string, message: Message) {
      const latest = serverId(message)
      if (!latest || !this.isChatActive(chatId)) return
      const chat = this.chatList.find((item) => item.id === chatId)
      if (!chat || chat.sessionId !== message.sessionId) return
      const { userId, token } = useUserStore().authInfo
      if (!userId || !token) return
      if (chat.unreadNum && !isNewerId(serverId(chat.lastMsgContent), latest)) chat.unreadNum = 0
      let read = currentRead(chatId)
      if (!read || read.sessionId !== chat.sessionId) {
        read = { userId, token, sessionId: chat.sessionId, latest, busy: false, retry: 0, nextAt: 0 }
        displayedReads.set(chatId, read)
      } else {
        if (!isNewerId(latest, read.latest)) return
        read.latest = latest
      }
      void flushDisplayedRead(chatId, read)
    },

    clearSelectedChatId() {
      if (!this.selectedChatId) return
      this.$patch((state) => {
        state.selectedChatId = ''
      })
    },

    /** 当前应上报的活跃 sessionId：主窗选中 + 独立窗会话 */
    buildActiveSessionIds(includeSelected = true) {
      const sessionIds: string[] = []
      const seen = new Set<string>()

      const pushByChatId = (chatId: string) => {
        if (!chatId) return
        const chat = this.chatList.find((item) => item.id === chatId)
        const sessionId = chat?.sessionId?.trim()
        if (!sessionId || seen.has(sessionId)) return
        seen.add(sessionId)
        sessionIds.push(sessionId)
      }

      if (includeSelected && this.selectedChatId && !this.isDetachedChat(this.selectedChatId)) {
        pushByChatId(this.selectedChatId)
      }

      useChatDetachedStore().detachedChatIds.forEach(pushByChatId)
      return sessionIds
    },

    reportActiveSessions(includeSelected = true, silent = false, retry = true) {
      const { token, userId } = useUserStore().authInfo
      const id = ++activeReportId
      // 快速切换时合并尚未发送的请求，避免旧请求晚到后又把旧会话设为活跃。
      activeReport = activeReport
        .catch(() => {})
        .then(async () => {
          const auth = useUserStore().authInfo
          if (id !== activeReportId || userId !== auth.userId || token !== auth.token) return
          const res = await chatApi.activeSession({ activeSessionIds: this.buildActiveSessionIds(includeSelected) })
          if (id !== activeReportId || res.code === 0) return
          if (retry) {
            setTimeout(() => {
              const current = useUserStore().authInfo
              if (id === activeReportId && token === current.token && userId === current.userId) {
                void this.reportActiveSessions(includeSelected, true, false)
              }
            }, 3000)
          }
          if (!silent) window.$message.error(res.msg)
        })
      return activeReport
    },

    patchPeerRemark(peerId: string, remark: string) {
      if (!peerId) return
      this.$patch((state) => {
        state.chatList.forEach((item) => {
          if (item.peerId === peerId) {
            item.peerRemark = remark
          }
        })
      })
    },

    // 慢握手时可先读当前和最近会话。连接建立后的列表仍要核对最新游标。
    prefetchRecentHistory(current: () => boolean): RecentHistory {
      const early = new Set(this.buildActiveSessionIds().slice(0, 3))
      const recent = [...this.chatList].sort((a, b) => getChatSortTime(b) - getChatSortTime(a))
      for (const row of recent) {
        if (early.size >= 3) break
        if (row.sessionId) early.add(row.sessionId)
      }
      return [...early].map(async (id) => {
        try {
          const result = await useMessageDbStore().syncMessagesFromCloud(id, true, current)
          return [id, result.latestId] as const
        } catch (error) {
          console.error('[chat] early history sync failed', error)
          return [id, undefined] as const
        }
      })
    },

    loadList(
      fullSync = false,
      background = false,
      recovery?: { current: () => boolean; prefetch: boolean; started?: RecentHistory }
    ): Promise<boolean> {
      const { userId, token } = useUserStore().authInfo
      const request = ++listRequest
      const before = new Map(this.chatList.map((item) => [item.id, captureChat(item)]))
      const started =
        recovery?.prefetch && fullSync && background
          ? (recovery.started ?? this.prefetchRecentHistory(recovery.current))
          : []
      return chatApi.list(recovery ? 8000 : undefined).then(async (res) => {
        const auth = useUserStore().authInfo
        if (auth.userId !== userId || auth.token !== token || (recovery && !recovery.current())) return false
        // 旧网关在最后一个会话被删除后返回 data: null，不能保留旧列表。
        const chats = res.data === null ? [] : res.data
        if (res.code !== 0 || !Array.isArray(chats)) {
          // 握手前的快照可能早于连接登记。列表不可用时无法比对最新 ID，
          // 等各自的预读落库后按游标再核对一次，不阻塞列表重试。
          if (recovery?.started) {
            for (const read of started) {
              void read
                .then(([id]) => {
                  const account = useUserStore().authInfo
                  if (account.userId !== userId || account.token !== token || !recovery.current()) return
                  return useMessageDbStore().syncMessagesFromCloud(id, true, recovery.current)
                })
                .catch((error) => console.error('[chat] post-connect sync failed', error))
            }
          }
          return false
        }
        const heads = new Map<string, string>()
        if (fullSync) {
          for (const row of chats) {
            if (row.lastMsgContent) heads.set(row.sessionId, serverId(row.lastMsgContent))
          }
        }
        if (request > appliedRequest) {
          appliedRequest = request
          const current = new Map(this.chatList.map((item) => [item.id, item]))
          const rows: Chat[] = []
          for (const item of chats) {
            const previous = before.get(item.id)
            const local = current.get(item.id)
            if (previous && !local) continue // 查询期间已删除
            if (local && previous) mergeChat(item, local, previous)
            const shown = currentRead(item.id)
            const preview = serverId(item.lastMsgContent)
            if (shown?.sessionId === item.sessionId && preview && !isNewerId(preview, shown.latest)) {
              item.unreadNum = 0
            }
            rows.push(item)
          }
          const existingIds = new Set(rows.map((row) => row.id))
          for (const id of displayedReads.keys()) {
            if (!existingIds.has(id)) displayedReads.delete(id)
          }
          this.$patch((state) => {
            state.chatList = sortChatList(rows)
          })
        }

        if (!fullSync) return true
        const prefetched = await Promise.all(started)
        if (
          useUserStore().authInfo.token !== token ||
          useUserStore().authInfo.userId !== userId ||
          (recovery && !recovery.current())
        )
          return false
        const result = await useMessageDbStore().syncAllMessagesFromCloud(
          this.chatList.map((chat) => chat.sessionId),
          background ? heads : undefined,
          recovery?.current
        )
        if (
          useUserStore().authInfo.token !== token ||
          useUserStore().authInfo.userId !== userId ||
          (recovery && !recovery.current())
        )
          return false
        for (const [id, latest] of prefetched) {
          if (latest && !result.latest.has(id)) result.latest.set(id, latest)
        }
        // 拉取历史可能比列表多看到一条刚提交的消息。后续推送会被本地去重，须再核对预览与未读。
        for (const [sessionId, latest] of result.latest) {
          const head = heads.get(sessionId)
          if (!head || isNewerId(latest, head)) {
            const refreshed = await this.loadList()
            return result.complete && refreshed
          }
        }
        return result.complete
      })
    },

    refreshList() {
      return this.loadList()
    },

    async reconcileUnread(sessionId: string, deletedChatId?: string) {
      const { userId, token } = useUserStore().authInfo
      if (unreadRefresh && unreadRefresh.userId === userId && unreadRefresh.token === token) {
        unreadRefresh.sessions.add(sessionId)
        if (deletedChatId) unreadRefresh.deleted.add(deletedChatId)
        unreadRefresh.dirty = true
        return
      }

      // 同一批乱序消息只查一次。首次在途快照可以立即补查一次，持续来消息时限制频率，末尾仍核对。
      const batch = { userId, token, sessions: new Set([sessionId]), deleted: new Set<string>(), dirty: true }
      if (deletedChatId) batch.deleted.add(deletedChatId)
      unreadRefresh = batch
      try {
        await Promise.resolve()
        let immediateFollowUp = Date.now() >= nextUnreadRefresh
        while (batch.dirty && unreadRefresh === batch) {
          const delay = nextUnreadRefresh - Date.now()
          if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay))
          const auth = useUserStore().authInfo
          if (auth.userId !== userId || auth.token !== token || unreadRefresh !== batch) return
          batch.dirty = false
          nextUnreadRefresh = Date.now() + UNREAD_REFRESH_INTERVAL
          const refreshed = await this.loadList()
          // 同一会话可能已被新消息恢复，不能仅凭迟到的删除通知关闭窗口。
          if (refreshed && !batch.dirty && unreadRefresh === batch && batch.deleted.size) {
            const current = useUserStore().authInfo
            if (current.userId !== userId || current.token !== token) return
            for (const id of batch.deleted) {
              if (!this.chatList.some((item) => item.id === id)) this.removeChatLocal(id)
            }
          }
          if (batch.dirty && immediateFollowUp) nextUnreadRefresh = 0
          immediateFollowUp = false
        }
      } finally {
        if (unreadRefresh === batch) unreadRefresh = undefined
      }
    },

    onReceiveMessage(msg: Message) {
      const currentUserId = useUserStore().authInfo.userId
      const index = this.chatList.findIndex((item) => item.sessionId === msg.sessionId)

      if (index === -1) {
        void this.reconcileUnread(msg.sessionId)
        void useMessageDbStore()
          .syncMessagesFromCloud(msg.sessionId, true)
          .catch((err) => {
            console.error('[message] sync new session failed', err)
          })
        return
      }

      const chat = this.chatList[index]
      if (chat.lastMsgContent?.id === msg.id) return
      const isActive = this.isChatActive(chat.id)
      const isFromSelf = msg.fromId === currentUserId
      if (isNewerId(serverId(chat.lastMsgContent), serverId(msg))) {
        // 旧消息首次到达时，列表快照可能已包含这条未读，不能直接加一或倒退预览。
        if (!isActive && !isFromSelf) void this.reconcileUnread(msg.sessionId)
        return
      }
      if (unreadRefresh?.sessions.has(msg.sessionId)) unreadRefresh.dirty = true

      this.$patch((state) => {
        const item = state.chatList[index]
        item.lastMsgContent = msg
        const msgTime = msg.updatedAt || msg.createdAt
        item.updatedAt = isValidBackendTime(msgTime) ? msgTime! : nowBackendDatetime()
        if (!isActive && !isFromSelf) {
          item.unreadNum += 1
        }
        state.chatList = sortChatList(state.chatList)
      })
    },

    toggleTop(chatId: string, isTop: boolean) {
      return this.setChatFlag(chatId, 'peerIsTop', isTop)
    },

    toggleMute(chatId: string, isMute: boolean) {
      return this.setChatFlag(chatId, 'peerIsMute', isMute)
    },

    setChatFlag(chatId: string, field: ChatFlag, value: boolean) {
      const chat = this.chatList.find((item) => item.id === chatId)
      if (!chat) return
      const { userId, token } = useUserStore().authInfo
      const key = `${field}:${chatId}`
      const queue = pendingFlags.get(key) ?? { confirmed: chat[field], tail: Promise.resolve() }
      const apply = (flag?: boolean) => {
        this.$patch((state) => {
          const item = state.chatList.find((row) => row.id === chatId)
          if (!item) return
          item[field] = flag
          if (field === 'peerIsTop') state.chatList = sortChatList(state.chatList)
        })
      }

      // 同一项按点击顺序提交，保留最近一次服务端确认值，避免早期失败回滚后续成功。
      const stillCurrent = () => {
        const auth = useUserStore().authInfo
        return auth.userId === userId && auth.token === token
      }
      const task = queue.tail
        .then(async () => {
          if (!stillCurrent()) return
          const res =
            field === 'peerIsTop'
              ? await chatApi.top({ chatId, isTop: value })
              : await chatApi.mute({ chatId, isMute: value })
          if (res.code === 0) queue.confirmed = value
          else if (stillCurrent()) window.$message.error(res.msg)
        })
        .finally(() => {
          if (queue.tail !== task) return
          pendingFlags.delete(key)
          if (stillCurrent() && queue.confirmed !== value) apply(queue.confirmed)
        })
      queue.tail = task
      pendingFlags.set(key, queue)
      apply(value)
      return task
    },

    markRead(chatId: string) {
      const index = this.chatList.findIndex((item) => item.id === chatId)
      if (index === -1) return Promise.resolve()

      const chat = this.chatList[index]
      if (!chat.unreadNum) return Promise.resolve()
      const { userId, token } = useUserStore().authInfo
      const lastReadId = serverId(chat.lastMsgContent)
      const batch = { count: chat.unreadNum }
      const batches = pendingReads.get(chatId) ?? []
      batches.push(batch)
      pendingReads.set(chatId, batches)

      this.$patch((state) => {
        state.chatList[index].unreadNum = 0
      })

      return chatApi.markRead(lastReadId ? { chatId, lastReadId } : { chatId }).then((res) => {
        const position = batches.indexOf(batch)
        if (position < 0) return
        const auth = useUserStore().authInfo
        if (auth.userId !== userId || auth.token !== token) {
          batches.splice(position, 1)
        } else if (res.code === 0) {
          // 本次成功也确认了所有更早的已读请求，保留请求发出后的新未读。
          batches.splice(0, position + 1)
        } else {
          batches.splice(position, 1)
          if (batches[position]) {
            batches[position].count += batch.count
          } else {
            this.$patch((state) => {
              const item = state.chatList.find((row) => row.id === chatId)
              if (item) item.unreadNum += batch.count
            })
            window.$message.error(res.msg)
          }
        }
        if (!batches.length) pendingReads.delete(chatId)
      })
    },

    /**
     * 更新会话最后一条消息预览（本地删除消息后）
     */
    updateLastMsgContent(sessionId: string, msg: Message | null) {
      const index = this.chatList.findIndex((item) => item.sessionId === sessionId)
      if (index === -1) return

      this.$patch((state) => {
        const item = state.chatList[index]
        item.lastMsgContent = msg
        if (msg) {
          const msgTime = msg.updatedAt || msg.createdAt
          if (isValidBackendTime(msgTime)) {
            item.updatedAt = msgTime!
          }
        }
        state.chatList = sortChatList(state.chatList)
      })
    },

    removeItem(chatId: string) {
      const index = this.chatList.findIndex((item) => item.id === chatId)
      if (index === -1) return

      const removed = this.chatList[index]
      displayedReads.delete(chatId)

      if (this.selectedChatId === chatId) {
        this.clearSelectedChatId()
      }

      this.attachChat(chatId)
      void closeChatSessionWindow(chatId)

      this.$patch((state) => {
        state.chatList = state.chatList.filter((item) => item.id !== chatId)
      })

      chatApi.remove({ chatId }).then((res) => {
        if (res.code !== 0) {
          this.$patch((state) => {
            state.chatList.splice(index, 0, removed)
            state.chatList = sortChatList(state.chatList)
          })
          window.$message.error(res.msg)
        }
      })
    },

    /** 仅本地移除会话（删除好友 / 退群 / 解散后，避免等接口再关窗导致主窗列表未同步） */
    removeChatLocal(chatId: string) {
      if (!chatId) return
      displayedReads.delete(chatId)
      if (this.selectedChatId === chatId) {
        this.clearSelectedChatId()
      }
      this.attachChat(chatId)
      void closeChatSessionWindow(chatId)
      this.$patch((state) => {
        state.chatList = state.chatList.filter((item) => item.id !== chatId)
      })
    }
  }
})
