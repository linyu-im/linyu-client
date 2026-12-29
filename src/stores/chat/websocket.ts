import { emit } from '@tauri-apps/api/event'
import { useChatStore } from '@/stores/chat/chat'
import { useMessageDbStore } from '@/stores/message/messageDb'
import { useMessageRemindStore } from '@/stores/message/messageRemind'
import { CHAT_SERVER_MESSAGE_EVENT } from '@/constants/event'
import { Message } from '@/types/api/message'
import { useSendingMessagesStore } from '@/stores/message/sendingMessages'
import { useUserStore } from '@/stores/user/user'
import { defineStore } from 'pinia'

export const useWebSocketStore = defineStore('websocket', {
  persist: false,
  state: () => ({
    lastServerMessage: null as Message | null
  }),
  actions: {
    async receiveMsg(msg: Message | null) {
      if (!msg?.id || !msg.sessionId) return
      const currentUserId = useUserStore().authInfo.userId
      const inserted = await useMessageDbStore().insertIncomingMessage(msg)
      if (!inserted || currentUserId !== useUserStore().authInfo.userId) return

      // 通知 Chat 页同步消息列表
      useChatStore().onReceiveMessage(msg)

      // 保存消息到消息提醒列表
      useMessageRemindStore().pushFromMessage(msg)

      if (msg.fromId === currentUserId && msg.clientMsgId && msg.status !== 'failed') {
        const sending = useSendingMessagesStore()
        const pending = sending.getMessages(msg.toId)
        if (pending.some((item) => item.id === msg.clientMsgId && item.sessionId === msg.sessionId)) {
          sending.removeMessage(msg.toId, msg.clientMsgId)
        }
      }

      this.$patch((state) => {
        state.lastServerMessage = msg
      })

      // WS 只在 home 窗口连接，用 Tauri 事件同步到独立聊天窗等
      void emit(CHAT_SERVER_MESSAGE_EVENT, msg)
    },
    clearMsg() {
      this.$patch((state) => {
        state.lastServerMessage = null
      })
    }
  }
})
