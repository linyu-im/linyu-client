import { messageApi } from '@/api'
import { SceneType } from '@/constants/common'
import i18n from '@/services/i18n'
import { useChatStore } from '@/stores/chat/chat'
import { useMessageDbStore } from '@/stores/message/messageDb'
import { useSendingMessagesStore } from '@/stores/message/sendingMessages'
import { useUserStore } from '@/stores/user/user'
import type { Message, SendMessageParam } from '@/types/api/message'
import {
  createLocalMessage,
  mergeReplacedServerMessage,
  resolveMessageFailReason,
  needsSendConfirmation,
  waitForDispatch
} from '@/utils/message/messageSend'
import { buildSessionId } from '@/utils/message/session'
import { defineStore } from 'pinia'

const t = i18n.global.t

/** 转发目标：peerId + 会话场景类型 */
export interface ForwardPeer {
  peerId: string
  sceneType: SceneType
}

/** 通知 Chat 页同步消息列表 */
export interface ForwardSyncPayload {
  sessionId: string
  message: Message
  /** 服务端消息替换本地乐观消息时使用 */
  replaceLocalId?: string
}

type MessageForwardStore = {
  syncSeq: number
  syncPayload: ForwardSyncPayload | null
}

const normalizeMessage = (raw: Message): Message => ({
  ...raw,
  fromType: raw.fromType || 'user'
})

export const useMessageForwardStore = defineStore('messageForward', {
  persist: false,
  share: {
    enable: true,
    initialize: true
  },
  state: (): MessageForwardStore => ({
    syncSeq: 0,
    syncPayload: null
  }),
  actions: {
    syncToSession(payload: ForwardSyncPayload) {
      this.$patch((state) => {
        state.syncPayload = payload
        state.syncSeq += 1
      })
    },

    async forwardToPeer(
      peer: ForwardPeer,
      source: Message,
      currentUserId: string,
      onPending?: () => void
    ): Promise<boolean> {
      const { token } = useUserStore().authInfo
      const current = () => currentUserId === useUserStore().authInfo.userId && token === useUserStore().authInfo.token
      if (!current()) return false
      const sessionId = buildSessionId(peer.peerId, peer.sceneType, currentUserId)
      const localMsg: Message = {
        ...createLocalMessage(source.msgType, source.content, currentUserId, peer.peerId, peer.sceneType),
        sessionId
      }
      const param: SendMessageParam = {
        sessionId,
        clientMsgId: localMsg.id,
        msgType: source.msgType,
        content: source.content,
        isShowTime: false
      }

      const sendingMessagesStore = useSendingMessagesStore()
      sendingMessagesStore.addMessage(peer.peerId, localMsg)
      this.syncToSession({ sessionId, message: localMsg })

      const sentAt = Date.now()
      const res = await messageApi.sendMsg(param).catch(() => null)
      if (!current()) return false
      const db = useMessageDbStore()
      let confirmed = res?.code === 0 ? res.data : null
      if (!confirmed) {
        const reason = res ? resolveMessageFailReason(res.code, res.msg, t) : t('message.sendStatus.network')
        const failedMsg: Message = { ...localMsg, status: 'failed', failReason: reason }
        confirmed = await db
          .saveFailedMessage(failedMsg, needsSendConfirmation(res?.code), onPending, sentAt)
          .catch((error) => {
            console.error('[forward] failed to cache send result', error)
            return null
          })
        if (!current()) return false
        if (!confirmed) {
          sendingMessagesStore.removeMessage(peer.peerId, localMsg.id)
          this.syncToSession({ sessionId, message: failedMsg })
          window.$message.error(reason)
          return false
        }
      }

      const normalized = normalizeMessage(
        mergeReplacedServerMessage({ ...confirmed, clientMsgId: localMsg.id }, localMsg)
      )
      sendingMessagesStore.removeMessage(peer.peerId, localMsg.id)
      if (normalized.status !== 'failed') useChatStore().onReceiveMessage(normalized)
      this.syncToSession({ sessionId, message: normalized, replaceLocalId: localMsg.id })
      await db.replaceLocalWithServer(localMsg.id, normalized).catch((error) => {
        console.error('[forward] failed to cache confirmed message', error)
      })
      return normalized.status !== 'failed'
    },

    forward(peers: ForwardPeer[], source: Message) {
      const { userId: currentUserId, token } = useUserStore().authInfo
      if (!source || !currentUserId || peers.length === 0) return

      peers.reduce<Promise<void>>((chain, peer) => {
        return chain.then(() => {
          if (token !== useUserStore().authInfo.token) return
          return waitForDispatch((onPending) => this.forwardToPeer(peer, source, currentUserId, onPending))
        })
      }, Promise.resolve())
    }
  }
})
