<template>
  <div class="chat-session">
    <!-- 相关用户信息 -->
    <div class="chat-session__header" @click="onHeaderClick">
      <ChatSessionPeerInfo
        ref="peerInfoRef"
        class="chat-session__header-info"
        :peer-id="props.chat.peerId"
        :scene-type="props.chat.sceneType ?? SceneType.User" />
      <div class="chat-session__header-actions" @click.stop>
        <n-tooltip placement="bottom" :show-arrow="false">
          <template #trigger>
            <SvgIconButton href="#record" @click="onOpenChatRecord" />
          </template>
          <span>{{ t('message.toolbar.chatRecord') }}</span>
        </n-tooltip>
        <n-tooltip placement="bottom" :show-arrow="false">
          <template #trigger>
            <SvgIconButton href="#more" :active="settingsDrawerVisible" @click="onMoreClick" />
          </template>
          <span>{{ t('message.toolbar.more') }}</span>
        </n-tooltip>
      </div>
    </div>
    <GroupCallStatusBar
      v-if="props.chat.sceneType === SceneType.Group"
      :session-id="props.chat.sessionId"
      :joining="groupCallJoining"
      @join="onJoinGroupCall" />
    <div class="chat-session__body">
      <Split
        class="chat-session__split"
        direction="vertical"
        fixed="second"
        :min-size="180"
        :max-size="440"
        :default-size="220">
        <template #first>
          <div class="chat-session__content">
            <MessageList
              ref="messageListRef"
              :messages="messages"
              :loading="loading"
              :loading-more="loadingMore"
              :has-more="hasMore"
              @reach-top="onLoadMore"
              @at-bottom-change="onAtBottomChange"
              @forward="onForwardMessage"
              @quote="onQuoteMessage"
              @delete="onDeleteMessage" />
            <button v-if="pendingNewCount > 0" type="button" class="chat-session__new-msg" @click="scrollToLatest">
              {{ t('message.newMessages', { count: pendingNewCount }) }}
            </button>
          </div>
        </template>
        <template #second>
          <div class="chat-session__input">
            <div class="flex-1 flex w-full min-h-0">
              <MessageEditor
                ref="editorRef"
                v-model="draft"
                :quote-msg="quoteMessage"
                :fetch-mentions="onFetchMentions"
                :submit-on-enter="submitOnEnter"
                @submit="onSend"
                @clear-quote="clearQuote"
                @file-rejected="onFileRejected" />
            </div>
            <div class="flex w-full items-center justify-between m-t-10px gap-8px">
              <div class="flex items-center gap-5px flex-1 min-w-0">
                <n-tooltip placement="top" :show-arrow="false">
                  <template #trigger>
                    <n-popover
                      v-model:show="emojiPickerVisible"
                      trigger="click"
                      placement="top-start"
                      display-directive="show"
                      :animated="false"
                      :duration="0"
                      :show-arrow="false"
                      raw
                      :z-index="2000">
                      <template #trigger>
                        <SvgIconButton href="#emotion" :active="emojiPickerVisible" />
                      </template>
                      <EmojiPicker :visible="emojiPickerVisible" @select="onEmojiSelect" />
                    </n-popover>
                  </template>
                  <span>{{ t('message.toolbar.emoji') }}</span>
                </n-tooltip>
                <n-tooltip placement="top" :show-arrow="false">
                  <template #trigger>
                    <SvgIconButton href="#scissor" @click="openScreenshotWindow" />
                  </template>
                  <span>{{ screenshotTip }}</span>
                </n-tooltip>
                <n-tooltip placement="top" :show-arrow="false">
                  <template #trigger>
                    <SvgIconButton href="#folder" @click="onPickFiles" />
                  </template>
                  <span>{{ t('message.toolbar.file') }}</span>
                </n-tooltip>
                <n-tooltip placement="top" :show-arrow="false">
                  <template #trigger>
                    <SvgIconButton href="#image" @click="onPickImages" />
                  </template>
                  <span>{{ t('message.toolbar.image') }}</span>
                </n-tooltip>
                <n-tooltip placement="top" :show-arrow="false">
                  <template #trigger>
                    <SvgIconButton href="#microphone" :active="voiceRecordingVisible" @click="onToggleVoiceRecording" />
                  </template>
                  <span>{{ sendVoiceTip }}</span>
                </n-tooltip>
                <VoiceRecordBar
                  v-if="voiceRecordingVisible"
                  class="chat-session__voice-bar"
                  :duration="voiceDurationSec"
                  :max-duration="VOICE_RECORD_MAX_DURATION"
                  :warn-remaining="VOICE_RECORD_WARN_REMAINING"
                  :sending="voiceSending"
                  @cancel="onVoiceRecordCancel"
                  @send="onVoiceRecordSend" />
              </div>
              <div v-if="!voiceRecordingVisible" class="flex items-center gap-5px">
                <n-tooltip placement="top" :show-arrow="false">
                  <template #trigger>
                    <SvgIconButton href="#phone" @click="onStartCall('audio')" />
                  </template>
                  <span>{{ t('message.toolbar.audioCall') }}</span>
                </n-tooltip>
                <n-tooltip placement="top" :show-arrow="false">
                  <template #trigger>
                    <SvgIconButton href="#video" @click="onStartCall('video')" />
                  </template>
                  <span>{{ t('message.toolbar.videoCall') }}</span>
                </n-tooltip>
                <n-button size="tiny" type="primary" class="w-56px m-l-10px p-y-12px" @click="onSend()">
                  {{ t('message.editor.send') }}
                </n-button>
              </div>
            </div>
          </div>
        </template>
      </Split>
      <ChatSessionSettingsDrawer
        :show="settingsDrawerVisible"
        :chat-id="props.chat.id"
        :scene-type="props.chat.sceneType ?? SceneType.User"
        :user-info="peerInfo"
        :group-info="groupInfo"
        @close="settingsDrawerVisible = false"
        @history-deleted="onChatHistoryDeleted"
        @group-dissolved="onGroupDissolved"
        @friend-deleted="onFriendDeleted" />
      <SelectGroupCallMembersModal
        v-if="props.chat.sceneType === SceneType.Group"
        v-model:show="groupCallModalVisible"
        :group-id="props.chat.peerId"
        @confirm="onGroupCallMembersConfirm" />
    </div>
  </div>
</template>
<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { avCallApi, groupApi, messageApi, robotApi } from '@/api'
import { SceneType } from '@/constants/common'
import { useUserStore } from '@/stores/user/user'
import { useNameStore } from '@/stores/user/name'
import { useChatStore } from '@/stores/chat/chat'
import { useMessageDbStore } from '@/stores/message/messageDb'
import type { Chat } from '@/types/api/chat'
import type { Message, SendMessageContent, SendMessageMsgType, SendMessageParam } from '@/types/api/message'
import { buildSendParam, buildSendUnitsFromSegments, unitNeedsMediaUpload } from '@/utils/message/editorMessage'
import {
  createLocalMessage,
  createLocalMessageFromUnit,
  matchesLocalSend,
  mergeReplacedServerMessage,
  patchMessageById,
  resolveMessageFailReason,
  needsSendConfirmation,
  waitForDispatch,
  shouldShowMessageTime
} from '@/utils/message/messageSend'
import { useMessageUploadStore } from '@/stores/message/messageUpload'
import { useMessageForwardStore } from '@/stores/message/messageForward'
import { useSendingMessagesStore } from '@/stores/message/sendingMessages'
import { useAppSettingsStore } from '@/stores/app/appSettings'
import { useAvCallStore } from '@/stores/app/avCall'
import { useMessageBubbleActions } from '@/composables/useMessageBubbleActions'
import MessageEditor, { type EditorPayload } from '../Message/MessageEditor/index.vue'
import type { MentionItem } from '@/types/common'
import MessageList from '../Message/MessageList/index.vue'
import EmojiPicker from '../Message/EmojiPicker/index.vue'
import VoiceRecordBar from '../Message/VoiceRecordBar.vue'
import ChatSessionSettingsDrawer from './ChatSessionSettingsDrawer/index.vue'
import ChatSessionPeerInfo from './ChatSessionPeerInfo.vue'
import SelectGroupCallMembersModal from '@/components/Modal/group/SelectGroupCallMembersModal.vue'
import GroupCallStatusBar from '@/components/Chat/GroupCallStatusBar.vue'
import type { AvCallType } from '@/types/api/avCall'
import type { Sticker } from '@/types/api/sticker'
import { useEscapeOverlay } from '@/composables/useEscapeOverlayStack'
import {
  buildVoiceFileName,
  useVoiceRecorder,
  VOICE_RECORD_MAX_DURATION,
  VOICE_RECORD_WARN_REMAINING
} from '@/composables/useVoiceRecorder'
import { IMAGE_FILE_EXTENSIONS, pickFiles } from '@/utils/file/filePick'
import { initOsFileDropListener } from '@/utils/file/nativeFileDrop'
import { uploadMessageMediaBlob } from '@/utils/message/messageMediaUpload'
import { resolveMessageStorageRoot, stageSelfSentToStorage } from '@/utils/message/messageFileSave'
import { FILE_MESSAGE_STATUS_DOWNLOADED } from '@/utils/message/messageLocalExt'
import { isValidBackendTime, parseBackendTime } from '@/utils/common/time'
import { openChatRecord } from '@/utils/message/chatRecord'
import { ensureLivekitEnabled, isLivekitDisabledError, livekitErrorI18nKey } from '@/services/livekitCall'
import {
  closeCurrentWindow,
  createCallWindow,
  focusCallWindow,
  isCallWindowOpen,
  isCurrentWindowLabel,
  openScreenshotWindow,
  requestCurrentWindowAttention
} from '@/utils/desktop/window.ts'
import { HOME_WINDOW_LABEL } from '@/constants/window'
import { matchShortcutEvent } from '@/utils/desktop/shortcuts'
import { CHAT_SERVER_MESSAGE_EVENT } from '@/constants/event'
import { emit, listen, type UnlistenFn } from '@tauri-apps/api/event'

const props = defineProps<{
  chat: Chat
}>()

const { t } = useI18n()
const userStore = useUserStore()
const nameStore = useNameStore()
const chatStore = useChatStore()
const messageDbStore = useMessageDbStore()
const messageUploadStore = useMessageUploadStore()
const messageForwardStore = useMessageForwardStore()
const sendingMessagesStore = useSendingMessagesStore()
const appSettingsStore = useAppSettingsStore()
const avCallStore = useAvCallStore()
const messageBubbleActions = useMessageBubbleActions()

const submitOnEnter = computed(() => appSettingsStore.shortcuts.sendMessage !== 'Ctrl+Enter')

const withShortcutTip = (label: string, shortcut: string) => {
  const key = shortcut.trim()
  return key ? `${label} (${key})` : label
}

const screenshotTip = computed(() =>
  withShortcutTip(t('message.toolbar.screenshot'), appSettingsStore.shortcuts.screenshot)
)

const sendVoiceTip = computed(() =>
  withShortcutTip(t('message.toolbar.sendVoice'), appSettingsStore.shortcuts.sendVoice)
)

initOsFileDropListener().catch(() => undefined)

const PAGE_SIZE = 20
const pendingNewCount = ref(0)
// 消息均按行替换，长会话不必为每条历史记录和富文本建立深层代理。
const messages = shallowRef<Message[]>([])
const page = ref(0)
const hasMore = ref(false)
const loading = ref(false)
const loadingMore = ref(false)

const draft = ref('')
const quoteMessage = ref<Message | null>(null)
const emojiPickerVisible = ref(false)
const voiceRecordingVisible = ref(false)
const voiceSending = ref(false)
const groupCallModalVisible = ref(false)
const pendingGroupCallType = ref<AvCallType>('video')
const callStarting = ref(false)
const groupCallJoining = ref(false)
const {
  durationSec: voiceDurationSec,
  start: startVoiceRecord,
  stop: stopVoiceRecord,
  cancel: cancelVoiceRecord
} = useVoiceRecorder()

let voiceMaxDurationHandled = false

const resetVoiceRecordLimitState = () => {
  voiceMaxDurationHandled = false
}

watch(
  voiceDurationSec,
  (sec) => {
    if (!voiceRecordingVisible.value || voiceSending.value || voiceMaxDurationHandled) return

    if (sec >= VOICE_RECORD_MAX_DURATION) {
      voiceMaxDurationHandled = true
      onVoiceRecordCancel()
    }
  },
  { flush: 'sync' }
)

const editorRef = ref<InstanceType<typeof MessageEditor> | null>(null)
const messageListRef = ref<InstanceType<typeof MessageList> | null>(null)

watch(
  () => {
    const { id, sessionId } = props.chat
    if (loading.value || !chatStore.isChatActive(id)) return
    const rows = messageListRef.value?.displayMessages
    if (!rows) return
    // 引用预取完成后才算展示。机器人流式占位和本地发送状态不能作为已读位置。
    for (let i = rows.length - 1; i >= Math.max(0, rows.length - 12); i--) {
      const row = rows[i]!
      if (row.sessionId !== sessionId) return
      if (!row.id || row.id.startsWith('local-') || row.id.startsWith('robot-stream-')) continue
      if (row.status !== 'failed' && row.status !== 'sending') return row
    }
  },
  (row) => {
    if (row) void chatStore.confirmDisplayed(props.chat.id, row)
  },
  { flush: 'post' }
)
const peerInfoRef = ref<InstanceType<typeof ChatSessionPeerInfo> | null>(null)
const peerInfo = computed(() => peerInfoRef.value?.userInfo ?? null)
const groupInfo = computed(() => peerInfoRef.value?.groupInfo ?? null)
const settingsDrawerVisible = ref(false)

const onHeaderClick = () => {
  if (settingsDrawerVisible.value) {
    settingsDrawerVisible.value = false
  }
}

const onMoreClick = () => {
  settingsDrawerVisible.value = !settingsDrawerVisible.value
}

const onOpenChatRecord = () => {
  openChatRecord(props.chat)
}

const resolveCallDisplayName = () => {
  if (props.chat.sceneType === SceneType.Group) {
    return groupInfo.value?.info.name?.trim() || props.chat.peerRemark?.trim() || props.chat.peerId
  }
  return peerInfo.value?.remark?.trim() || peerInfo.value?.username?.trim() || props.chat.peerId
}

const getCallTarget = () =>
  ({
    sceneType: props.chat.sceneType === SceneType.Group ? 'group' : 'user',
    peerId: props.chat.peerId,
    displayName: resolveCallDisplayName(),
    chatSessionId: props.chat.sessionId
  }) as const

const openCallAfterInvite = (
  target: ReturnType<typeof getCallTarget>,
  sessionId: string,
  callType: AvCallType,
  inviteUserIds?: string[]
) => {
  void createCallWindow({
    ...target,
    // 群聊统一进视频通话窗
    mode: target.sceneType === 'group' ? 'video' : callType,
    callType,
    sessionId,
    inviteUserIds: target.sceneType === 'group' ? inviteUserIds : undefined
  })
}

const startUserCall = (callType: AvCallType) => {
  if (callStarting.value) return
  const target = getCallTarget()
  callStarting.value = true
  ensureLivekitEnabled()
    .then(() => avCallApi.inviteUser({ userId: target.peerId, callType }))
    .then((res) => {
      if (res.code === 0 && res.data?.sessionId) {
        openCallAfterInvite(target, res.data.sessionId, callType)
      } else {
        window.$message.error(res.msg)
      }
    })
    .catch((error) => {
      window.$message.error(t(isLivekitDisabledError(error) ? 'audioVideoCall.disabled' : livekitErrorI18nKey(error)))
    })
    .finally(() => {
      callStarting.value = false
    })
}

const onStartCall = (callType: AvCallType) => {
  if (props.chat.sceneType === SceneType.Group) {
    pendingGroupCallType.value = callType
    groupCallModalVisible.value = true
    return
  }
  startUserCall(callType)
}

const onGroupCallMembersConfirm = (userIds: string[]) => {
  if (callStarting.value || userIds.length === 0) return
  const callType = pendingGroupCallType.value
  const target = getCallTarget()
  callStarting.value = true
  ensureLivekitEnabled()
    .then(() => avCallApi.inviteGroup({ groupId: target.peerId, callType, userIds }))
    .then((res) => {
      if (res.code === 0 && res.data?.sessionId) {
        openCallAfterInvite(target, res.data.sessionId, callType, userIds)
      } else {
        window.$message.error(res.msg)
      }
    })
    .catch((error) => {
      window.$message.error(t(isLivekitDisabledError(error) ? 'audioVideoCall.disabled' : livekitErrorI18nKey(error)))
    })
    .finally(() => {
      callStarting.value = false
    })
}

const onJoinGroupCall = () => {
  if (groupCallJoining.value || props.chat.sceneType !== SceneType.Group) return
  const target = getCallTarget()
  groupCallJoining.value = true
  ensureLivekitEnabled()
    .then(() => isCallWindowOpen())
    .then(async (busy) => {
      if (busy) {
        const sameGroup = avCallStore.sceneType === 'group' && avCallStore.peerId === target.peerId
        if (sameGroup) {
          await focusCallWindow()
          return
        }
        window.$message?.warning(t('callInvite.inCallBusy'))
        return
      }
      openCallAfterInvite(target, target.chatSessionId, 'video')
    })
    .catch((error) => {
      window.$message?.error(
        t(isLivekitDisabledError(error) ? 'audioVideoCall.disabled' : 'audioVideoCall.connectFailed')
      )
    })
    .finally(() => {
      groupCallJoining.value = false
    })
}

const onForwardMessage = (message: Message) => {
  messageBubbleActions.forwardMessage(message)
}

const getActiveQuoteMsgId = () => {
  const id = quoteMessage.value?.id?.trim()
  if (!id || id.startsWith('local-') || id.startsWith('robot-stream-')) return undefined
  return id
}

const clearQuote = () => {
  quoteMessage.value = null
}

const onQuoteMessage = (message: Message) => {
  quoteMessage.value = message
  nextTick(() => {
    editorRef.value?.focus()
  })
}

const onDeleteMessage = (message: Message) => {
  const messageId = message.id
  if (!messageId) return

  messageBubbleActions.deleteMessage(message, {
    onBeforeDelete: () => {
      messages.value = messages.value.filter((item) => item.id !== messageId)
      if (quoteMessage.value?.id === messageId) {
        clearQuote()
      }

      const peerId = props.chat.peerId
      if (peerId) {
        sendingMessagesStore.removeMessage(peerId, messageId)
      }
    }
  })
}

const onChatHistoryDeleted = () => {
  settingsDrawerVisible.value = false
  loadInitialMessages()
}

const closeIfNotHomeWindow = () => {
  if (!isCurrentWindowLabel(HOME_WINDOW_LABEL)) {
    closeCurrentWindow()
  }
}

const onGroupDissolved = () => {
  settingsDrawerVisible.value = false
  chatStore.attachChat(props.chat.id)
  closeIfNotHomeWindow()
}

const onFriendDeleted = () => {
  settingsDrawerVisible.value = false
  chatStore.attachChat(props.chat.id)
  closeIfNotHomeWindow()
}

useEscapeOverlay(() => {
  emojiPickerVisible.value = false
}, emojiPickerVisible)

useEscapeOverlay(() => {
  onVoiceRecordCancel()
}, voiceRecordingVisible)

useEscapeOverlay(() => {
  settingsDrawerVisible.value = false
}, settingsDrawerVisible)

const normalizeMessage = (raw: Message): Message => {
  return {
    ...raw,
    fromType: raw.fromType || 'user'
  }
}

const toDisplayOrder = (records: Message[]) => records.slice().reverse()

const getMessageSortTime = (msg: Message) => {
  for (const timeStr of [msg.createdAt, msg.updatedAt]) {
    if (isValidBackendTime(timeStr)) {
      return parseBackendTime(timeStr!).getTime()
    }
  }
  return 0
}

const compareMessages = (a: Message, b: Message) => {
  const diff = a.createdAt && a.createdAt === b.createdAt ? 0 : getMessageSortTime(a) - getMessageSortTime(b)
  if (diff !== 0) return diff
  if (a.id.startsWith('local-') && b.id.startsWith('local-')) return 0
  return a.id.localeCompare(b.id)
}

// 实时消息和回执仅移动一行，保留同一时间内本地发送的稳定顺序。
const insertMessage = (msg: Message, replaceIndex = -1) => {
  const rows = messages.value.slice()
  if (replaceIndex >= 0) rows.splice(replaceIndex, 1)
  let lo = 0
  let hi = rows.length
  if (msg.createdAt && hi && compareMessages(rows[hi - 1]!, msg) > 0) {
    while (lo < hi) {
      const mid = (lo + hi) >>> 1
      if (compareMessages(rows[mid]!, msg) <= 0) lo = mid + 1
      else hi = mid
    }
  }
  rows.splice(hi, 0, msg)
  messages.value = rows
}

const mergeMessages = (incoming: Message[], existing: Message[]) => {
  const older = toDisplayOrder(incoming)
  const map = new Map<string, Message>()
  for (const msg of [...older, ...existing]) {
    if (msg.status === 'sending' && map.get(msg.id)?.status === 'failed') continue
    map.set(msg.id, msg)
  }
  for (const msg of map.values()) {
    if (!msg.clientMsgId || !isSelfMessage(msg)) continue
    const local = map.get(msg.clientMsgId)
    if (!local || !matchesLocalSend(local, msg)) continue
    map.delete(local.id)
    map.set(msg.id, mergeReplacedServerMessage(msg, local))
  }
  return [...map.values()].sort(compareMessages)
}

const isSelfMessage = (msg: Message) => {
  const uid = userStore.authInfo.userId
  return !!uid && msg.fromId === uid
}

const isPeerMessage = (msg: Message) =>
  props.chat.sceneType === SceneType.Group ? msg.sessionId === props.chat.sessionId : msg.fromId === props.chat.peerId

const onAtBottomChange = (atBottom: boolean) => {
  if (atBottom) pendingNewCount.value = 0
}

const scrollToLatest = () => {
  pendingNewCount.value = 0
  messageListRef.value?.scrollToBottom()
}

/** 追加实时消息；自己发送或已在底部时自动滚到底部，否则累计新消息提示 */
const appendMessage = (raw: Message) => {
  const msg = normalizeMessage(raw as Message)
  const existing = messages.value.find((item) => item.id === msg.id)
  if (existing) {
    if (existing.status === 'sending' && msg.status === 'failed' && isSelfMessage(msg)) {
      messages.value = patchMessageById(messages.value, msg.id, { status: msg.status, failReason: msg.failReason })
    }
    return
  }

  const atBottom = messageListRef.value?.isAtBottom() ?? false
  const fromSelf = isSelfMessage(msg)
  const fromPeer = isPeerMessage(msg)
  if (fromSelf && msg.id.startsWith('local-') && messages.value.some((item) => matchesLocalSend(msg, item))) return
  if (fromSelf && msg.clientMsgId) {
    const index = messages.value.findIndex((item) => matchesLocalSend(item, msg))
    if (index >= 0) {
      insertMessage(mergeReplacedServerMessage(msg, messages.value[index]), index)
      return
    }
  }
  insertMessage(msg)

  const version = sessionVersion
  nextTick(() => {
    if (version !== sessionVersion) return
    if (fromSelf || atBottom) {
      messageListRef.value?.scrollToBottom()
      pendingNewCount.value = 0
    } else if (fromPeer) {
      pendingNewCount.value += 1
    }
  })
}

let unlistenServerMessage: UnlistenFn | undefined
let disposed = false
let sessionVersion = 0
let loadSeq = 0

onMounted(() => {
  listen<Message>(CHAT_SERVER_MESSAGE_EVENT, (event) => {
    const msg = event.payload
    if (!msg?.sessionId || msg.sessionId !== props.chat.sessionId) return
    appendMessage(msg)
    // 仅真正在查看该会话时才闪任务栏；其它 Tab 的未读改由托盘闪烁提醒
    if (!isSelfMessage(msg) && chatStore.isChatActive(props.chat.id)) {
      void requestCurrentWindowAttention()
    }
  }).then((unlisten) => {
    if (disposed) unlisten()
    else unlistenServerMessage = unlisten
  })
})

onBeforeUnmount(() => {
  disposed = true
  sessionVersion++
  loadSeq++
  unlistenServerMessage?.()
})

type HistoryBoundary = Pick<Message, 'createdAt' | 'id'>
let historyBoundary: HistoryBoundary | undefined

const fetchMessagePage = async (targetPage: number, before?: HistoryBoundary, size = PAGE_SIZE) => {
  const result = await messageDbStore.loadMessagesFromDb(
    props.chat.sessionId,
    targetPage,
    size,
    undefined,
    undefined,
    undefined,
    before
  )

  const records = result.records.map((item) => normalizeMessage(item as Message))
  const oldest = records[records.length - 1]
  return {
    records,
    boundary: oldest ? { createdAt: oldest.createdAt, id: oldest.id } : undefined,
    page: result.page,
    hasMore: result.hasMore
  }
}

const pendingForSession = (peerId: string, sessionId: string, records: Message[]) =>
  sendingMessagesStore.getMessages(peerId).filter((item) => {
    if (item.sessionId !== sessionId || !isSelfMessage(item) || item.status !== 'sending') return false
    if (!records.some((server) => matchesLocalSend(item, server))) return true
    sendingMessagesStore.removeMessage(peerId, item.id)
    return false
  })

const loadInitialMessages = async () => {
  const seq = ++loadSeq
  const { peerId, sessionId } = props.chat
  const existing = new Set(messages.value.map((msg) => msg.id))

  page.value = 0
  historyBoundary = undefined
  hasMore.value = false
  loadingMore.value = false
  pendingNewCount.value = 0
  loading.value = true

  try {
    const result = await fetchMessagePage(1)
    if (seq !== loadSeq || sessionId !== props.chat.sessionId || !result) return

    const uniquePending = pendingForSession(peerId, sessionId, result.records)

    // 首屏读取期间可能已经收到实时消息，只保留这次读取之后新增的记录。
    const arrived = messages.value.filter((msg) => !existing.has(msg.id) && msg.status !== 'sending')
    messages.value = mergeMessages(result.records, [...uniquePending, ...arrived])
    historyBoundary = result.boundary
    page.value = result.page
    hasMore.value = result.hasMore
  } finally {
    if (seq === loadSeq && sessionId === props.chat.sessionId) {
      loading.value = false
      nextTick(() => {
        if (seq === loadSeq) messageListRef.value?.scrollToBottom()
      })
    }
  }
}

// 静默补拉只核对当前已展示的区间，不重置翻页位置，也不主动滚动。
const olderThan = (a: HistoryBoundary, b: HistoryBoundary) =>
  a.createdAt < b.createdAt || (a.createdAt === b.createdAt && a.id < b.id)

const mergeVisibleHistory = async () => {
  const seq = loadSeq
  const { sessionId, peerId } = props.chat
  const oldest = historyBoundary
  let visibleFrom = oldest
  const locals = new Map(
    messages.value.filter((m) => m.id.startsWith('local-') && isSelfMessage(m)).map((m) => [m.id, m])
  )
  const records: Message[] = []
  let cursor: HistoryBoundary | undefined
  do {
    const batch = await fetchMessagePage(1, cursor, oldest ? 200 : PAGE_SIZE)
    if (seq !== loadSeq || sessionId !== props.chat.sessionId) return
    if (!oldest) {
      historyBoundary = batch.boundary
      hasMore.value = batch.hasMore
      records.push(...batch.records)
      break
    }
    // 同秒内数字 ID 排在 local- 占位之前。匹配的回执不受分页边界过滤，普通历史仍按原游标翻页。
    records.push(...batch.records)
    for (const item of batch.records) {
      if (!locals.size) break
      const local = item.clientMsgId && locals.get(item.clientMsgId)
      if (local && matchesLocalSend(local, item)) {
        locals.delete(local.id)
        if (visibleFrom && olderThan(item, visibleFrom)) visibleFrom = item
      }
    }
    if (batch.boundary && !olderThan(oldest, batch.boundary)) {
      if (historyBoundary === oldest && batch.hasMore) hasMore.value = true
      if (!locals.size || batch.boundary.createdAt < oldest.createdAt) break
    }
    if (!batch.hasMore || !batch.boundary || (cursor && !olderThan(batch.boundary, cursor))) break
    cursor = batch.boundary
  } while (cursor)
  if (oldest && visibleFrom) {
    // 占位替换后同步向前移动游标，保留新旧边界间的消息，避免下次翻页重复。
    const stillCurrent = historyBoundary === oldest
    if (stillCurrent) historyBoundary = { createdAt: visibleFrom.createdAt, id: visibleFrom.id }
    while (records.length && olderThan(records[records.length - 1]!, visibleFrom)) {
      records.pop()
      if (stillCurrent) hasMore.value = true
    }
  }
  const pending = pendingForSession(peerId, sessionId, records)
  messages.value = mergeMessages(records, [...pending, ...messages.value])
}

let refreshRequested = false
let refreshingHistory = false
const refreshHistory = async () => {
  if (refreshingHistory || loading.value || !refreshRequested) return
  refreshingHistory = true
  try {
    while (refreshRequested && !loading.value && !disposed) {
      refreshRequested = false
      await mergeVisibleHistory()
    }
  } catch (error) {
    console.error('[chat] failed to refresh visible history', error)
  } finally {
    refreshingHistory = false
  }
}

watch(
  [() => props.chat.sessionId, () => messageDbStore.historyRevisionBySession[props.chat.sessionId]],
  ([session], [previousSession]) => {
    refreshRequested = session === previousSession
    if (refreshRequested) void refreshHistory()
  }
)
watch(loading, (busy) => {
  if (!busy && refreshRequested) void refreshHistory()
})

// 主窗由消息页刷新，独立聊天窗也需在主窗完成补拉后读取新记录。
watch(
  () => messageDbStore.syncingMessages,
  (syncing, previous) => {
    if (previous && !syncing && chatStore.isDetachedChat(props.chat.id)) void loadInitialMessages()
  }
)

const onLoadMore = async () => {
  if (loading.value || loadingMore.value || !hasMore.value) return

  const seq = loadSeq
  const { sessionId } = props.chat
  loadingMore.value = true
  try {
    const result = await fetchMessagePage(page.value + 1, historyBoundary)
    if (seq !== loadSeq || sessionId !== props.chat.sessionId || !result) return

    messages.value = mergeMessages(result.records, messages.value)
    historyBoundary = result.boundary ?? historyBoundary
    page.value = result.page
    hasMore.value = result.hasMore
  } finally {
    if (seq === loadSeq && sessionId === props.chat.sessionId) loadingMore.value = false
  }
}

watch(
  [() => props.chat.id, () => props.chat.sessionId],
  () => {
    sessionVersion++
    messages.value = []
    groupCallModalVisible.value = false
    settingsDrawerVisible.value = false
    emojiPickerVisible.value = false
    draft.value = ''
    clearQuote()
    editorRef.value?.clear()

    if (voiceRecordingVisible.value) {
      cancelVoiceRecord()
      voiceSending.value = false
      voiceRecordingVisible.value = false
      resetVoiceRecordLimitState()
    }

    loadInitialMessages()
  },
  { immediate: true }
)

watch(
  () => chatStore.reopenTick,
  () => {
    settingsDrawerVisible.value = false
  }
)

defineExpose({ appendMessage, reloadMessages: loadInitialMessages })

const mentionableItems = ref<MentionItem[]>([])

const buildRobotMentions = (): Promise<MentionItem[]> => {
  return robotApi.listRobots().then((res) => {
    if (res.code === 0 && res.data) {
      return res.data.map((robot) => ({
        id: robot.id,
        name: robot.robotName,
        type: 'robot' as const,
        tag: t('message.robotTag')
      }))
    }
    window.$message.error(res.msg)
    return []
  })
}

const buildGroupMemberMentions = (groupId: string, version: number): Promise<MentionItem[]> => {
  return groupApi.listMembers({ groupId }).then((res) => {
    if (version !== sessionVersion) return []
    if (res.code !== 0 || !res.data) {
      if (res.code !== 0) window.$message.error(res.msg)
      return []
    }

    const selfId = userStore.authInfo.userId
    const members = res.data.filter((member) => member.userId && member.userId !== selfId)

    const items: MentionItem[] = members.map((member) => ({
      id: member.userId,
      name: nameStore.getCachedName('user', member.userId, groupId) || '',
      type: 'user' as const
    }))

    members.forEach((member) => {
      if (nameStore.getCachedName('user', member.userId, groupId)) return
      nameStore.resolveName('user', member.userId, groupId).then((name) => {
        if (!name || version !== sessionVersion) return
        mentionableItems.value = mentionableItems.value.map((item) =>
          item.type === 'user' && item.id === member.userId ? { ...item, name } : item
        )
      })
    })

    return items
  })
}

const loadMentionableItems = () => {
  const version = sessionVersion
  mentionableItems.value = []
  buildRobotMentions().then((robots) => {
    if (version !== sessionVersion) return
    if (props.chat.sceneType !== SceneType.Group) {
      mentionableItems.value = robots
      return
    }

    buildGroupMemberMentions(props.chat.peerId, version).then((members) => {
      if (version !== sessionVersion) return
      mentionableItems.value = [...robots, ...members]
    })
  })
}

const onFetchMentions = (query: string) => {
  const q = query.trim().toLowerCase()
  if (!q) return mentionableItems.value
  return mentionableItems.value.filter((item) => item.name.toLowerCase().includes(q))
}

watch(
  [() => props.chat.id, () => props.chat.sessionId],
  () => {
    loadMentionableItems()
  },
  { immediate: true }
)

// HTTP 可能在发起请求的聊天组件销毁、切换或拆窗后返回。只在原组件不再显示该会话时跨窗转交。
const showSendResult = (message: Message) => {
  if (!disposed && props.chat.sessionId === message.sessionId) {
    appendMessage(message)
  } else {
    void emit(CHAT_SERVER_MESSAGE_EVENT, message).catch((error) =>
      console.error('[chat] send result event failed', error)
    )
  }
}

const confirmSentMessage = (localId: string, serverMsg: Message, peerId: string) => {
  messageUploadStore.clearProgress(localId)
  const localMsg =
    messages.value.find((item) => item.id === localId) ??
    sendingMessagesStore.getMessages(peerId).find((item) => item.id === localId)
  sendingMessagesStore.removeMessage(peerId, localId)
  const normalized = normalizeMessage(mergeReplacedServerMessage({ ...serverMsg, clientMsgId: localId }, localMsg))
  if (normalized.status !== 'failed') chatStore.onReceiveMessage(normalized)
  if (localMsg && matchesLocalSend(localMsg, normalized)) showSendResult(normalized)
  return normalized
}

const replaceLocalMessage = async (localId: string, serverMsg: Message, peerId: string): Promise<void> => {
  const normalized = confirmSentMessage(localId, serverMsg, peerId)
  try {
    await messageDbStore.replaceLocalWithServer(localId, normalized)
  } catch (error) {
    // 服务端已经确认，不能把本地写入错误误报为发送失败。
    console.error('[chat] failed to cache confirmed message', error)
  }
}

const markLocalMessageFailed = async (
  localId: string,
  reason: string,
  peerId: string,
  sessionId: string,
  verifyServer = false,
  onPending?: () => void,
  sentAt?: number
) => {
  const { token } = userStore.authInfo
  messageUploadStore.clearProgress(localId)
  const findConfirmation = () =>
    messages.value.find(
      (m) => m.id !== localId && m.clientMsgId === localId && m.sessionId === sessionId && isSelfMessage(m)
    )
  const delivered = findConfirmation()
  if (delivered) return delivered.id
  const failedMsg =
    messages.value.find((item) => item.id === localId) ??
    sendingMessagesStore.getMessages(peerId).find((item) => item.id === localId)
  if (!failedMsg || !isSelfMessage(failedMsg)) return

  const msgToSave = {
    ...failedMsg,
    clientMsgId: localId,
    sessionId: failedMsg.sessionId || sessionId,
    status: 'failed' as const,
    failReason: reason
  }
  // 超时和 WebSocket 到达可能交错。先核对已入库的回执，再决定是否标记失败。
  const saved = await messageDbStore.saveFailedMessage(msgToSave, verifyServer, onPending, sentAt).catch((error) => {
    console.error('[chat] failed to cache send result', error)
    return null
  })
  if (!isSelfMessage(failedMsg) || token !== userStore.authInfo.token) return
  const confirmed = saved ?? findConfirmation()
  if (confirmed) return confirmSentMessage(localId, confirmed, peerId).id
  sendingMessagesStore.removeMessage(peerId, localId)
  showSendResult(msgToSave)
}

type SendContext = {
  fromId: string
  toId: string
  sessionId: string
  sceneType: SceneType
}

const getSendContext = (): SendContext | null => {
  const fromId = userStore.authInfo.userId
  if (!fromId) return null
  return {
    fromId,
    toId: props.chat.peerId,
    sessionId: props.chat.sessionId,
    sceneType: props.chat.sceneType ?? SceneType.User
  }
}

const stageLocalMessage = (message: Message) => {
  if (message.sessionId === props.chat.sessionId) appendMessage(message)
  sendingMessagesStore.addMessage(message.toId, message)
  return message
}

const scrollForwardMessageIntoView = () => {
  pendingNewCount.value = 0
  nextTick(() => {
    messageListRef.value?.scrollToBottom()
    requestAnimationFrame(() => {
      messageListRef.value?.scrollToBottom()
    })
  })
}

const replaceForwardMessageInUi = (localId: string, serverMsg: Message) => {
  const normalized = normalizeMessage({
    ...serverMsg,
    sessionId: serverMsg.sessionId || messages.value.find((item) => item.id === localId)?.sessionId || ''
  })
  if (messages.value.some((item) => matchesLocalSend(item, normalized) && item.id === localId)) {
    appendMessage(normalized)
    return true
  }
  return false
}

const markForwardFailedInUi = (localId: string, message: Message) => {
  messages.value = patchMessageById(messages.value, localId, {
    status: message.status,
    failReason: message.failReason
  })
}

/** 应用转发同步；replace 时若乐观消息不在列表则直接追加，避免静默丢消息 */
const applyForwardSync = (payload: { sessionId: string; message: Message; replaceLocalId?: string }): boolean => {
  if (payload.sessionId !== props.chat.sessionId) return false

  const { message, replaceLocalId } = payload
  if (replaceLocalId) {
    if (replaceForwardMessageInUi(replaceLocalId, message)) {
      scrollForwardMessageIntoView()
      return true
    }
    const beforeLen = messages.value.length
    appendMessage(message)
    return messages.value.length > beforeLen
  }
  if (messages.value.some((item) => item.id === message.id)) {
    markForwardFailedInUi(message.id, message)
    if (isSelfMessage(message)) scrollForwardMessageIntoView()
    return true
  }
  const beforeLen = messages.value.length
  appendMessage(message)
  return messages.value.length > beforeLen
}

/**
 * keep-alive 停用期间 watch 会暂停，回到会话页时补齐：
 * 1) 最后一次转发 syncPayload
 * 2) 仍在发送中的本地消息
 * 3) 会话列表已更新的 lastMsgContent
 */
const reconcileMissedForwardMessages = (): boolean => {
  let changed = false
  const payload = messageForwardStore.syncPayload
  if (payload) changed = applyForwardSync(payload) || changed

  const peerId = props.chat.peerId
  if (peerId) {
    for (const pending of sendingMessagesStore.getMessages(peerId)) {
      if (pending.sessionId && pending.sessionId !== props.chat.sessionId) continue
      if (messages.value.some((item) => item.id === pending.id)) continue
      const beforeLen = messages.value.length
      appendMessage(pending)
      changed = messages.value.length > beforeLen || changed
    }
  }

  const lastMsg = props.chat.lastMsgContent
  if (lastMsg?.id && lastMsg.sessionId === props.chat.sessionId) {
    if (!messages.value.some((item) => item.id === lastMsg.id)) {
      const replaceLocalId = messageForwardStore.syncPayload?.replaceLocalId
      if (replaceLocalId && messages.value.some((item) => item.id === replaceLocalId)) {
        if (replaceForwardMessageInUi(replaceLocalId, lastMsg)) {
          changed = true
        }
      } else {
        const beforeLen = messages.value.length
        appendMessage(lastMsg)
        changed = messages.value.length > beforeLen || changed
      }
    }
  }

  return changed
}

watch(
  () => messageForwardStore.syncSeq,
  () => {
    const payload = messageForwardStore.syncPayload
    if (!payload) return
    applyForwardSync(payload)
  }
)

onActivated(() => {
  const changed = reconcileMissedForwardMessages()
  if (!changed) return
  // 等 keep-alive 恢复后布局完成再滚底，避免隐藏态 clientHeight=0 导致滚底失效
  nextTick(() => {
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        scrollForwardMessageIntoView()
      })
    })
  })
})

const createAndStageLocalMessage = (msgType: SendMessageMsgType, content: SendMessageContent): Message | null => {
  const ctx = getSendContext()
  if (!ctx) return null
  const isShowTime = shouldShowMessageTime(messages.value[messages.value.length - 1]?.createdAt)
  const quoteMsgId = getActiveQuoteMsgId()
  return stageLocalMessage({
    ...createLocalMessage(msgType, content, ctx.fromId, ctx.toId, ctx.sceneType, isShowTime),
    sessionId: ctx.sessionId,
    ...(quoteMsgId ? { quoteMsgId } : {})
  })
}

const createAndStageLocalMessageFromUnit = (
  unit: ReturnType<typeof buildSendUnitsFromSegments>[number]
): Message | null => {
  const ctx = getSendContext()
  if (!ctx) return null
  const isShowTime = shouldShowMessageTime(messages.value[messages.value.length - 1]?.createdAt)
  const quoteMsgId = getActiveQuoteMsgId()
  return stageLocalMessage({
    ...createLocalMessageFromUnit(unit, ctx.fromId, ctx.toId, ctx.sceneType, isShowTime),
    sessionId: ctx.sessionId,
    ...(quoteMsgId ? { quoteMsgId } : {})
  })
}

const dispatchSendMessage = async (
  localId: string,
  param: SendMessageParam,
  peerId: string,
  sessionId: string,
  onPending?: () => void
): Promise<string | undefined> => {
  const { userId: sender, token } = userStore.authInfo
  const sentAt = Date.now()
  const res = await messageApi.sendMsg({ ...param, clientMsgId: localId }).catch(() => null)
  if (!sender || userStore.authInfo.userId !== sender || userStore.authInfo.token !== token) return
  if (res?.code === 0 && res.data) {
    await replaceLocalMessage(localId, res.data, peerId)
    return res.data.id
  }
  const reason = res ? resolveMessageFailReason(res.code, res.msg, t) : t('message.sendStatus.network')
  return markLocalMessageFailed(localId, reason, peerId, sessionId, needsSendConfirmation(res?.code), onPending, sentAt)
}

const sendLocalMessage = (
  localId: string,
  unit: ReturnType<typeof buildSendUnitsFromSegments>[number],
  peerId: string,
  sessionId: string
): Promise<string | undefined> => {
  if (unitNeedsMediaUpload(unit)) {
    messageUploadStore.setProgress(localId, 0)
  }

  let uploadError: string | null = null

  const onProgress = (progress: number) => {
    messageUploadStore.setProgress(localId, progress)
  }

  const onUploadError = (message: string) => {
    uploadError = message
  }

  return buildSendParam(unit, sessionId, {
    onProgress,
    onError: onUploadError,
    isShowTime: messages.value.find((item) => item.id === localId)?.isShowTime ?? false,
    quoteMsgId: messages.value.find((item) => item.id === localId)?.quoteMsgId
  })
    .then((param) => {
      messageUploadStore.clearProgress(localId)
      if (!param) {
        const reason = uploadError || t('message.sendStatus.uploadFailed')
        return markLocalMessageFailed(localId, reason, peerId, sessionId)
      }

      return dispatchSendMessage(localId, param, peerId, sessionId)
    })
    .catch(() => {
      messageUploadStore.clearProgress(localId)
      return markLocalMessageFailed(localId, t('message.sendStatus.network'), peerId, sessionId)
    })
}

type SelfStagedFileUnit = Extract<ReturnType<typeof buildSendUnitsFromSegments>[number], { msgType: 'file' }>

const persistSelfSentFileLocalExt = (serverMessageId: string, localPath: string) => {
  const localExt = { status: FILE_MESSAGE_STATUS_DOWNLOADED, localPath }
  messages.value = patchMessageById(messages.value, serverMessageId, { localExt })
  return messageDbStore.updateFileMessageLocalExt(serverMessageId, localExt)
}

const sendSelfFileMessage = (localId: string, unit: SelfStagedFileUnit, peerId: string, sessionId: string) => {
  return resolveMessageStorageRoot(appSettingsStore.storage.path)
    .then((storageRoot) =>
      stageSelfSentToStorage({
        storageRoot,
        category: 'file',
        sourceUrl: unit.content.fileUrl,
        fileName: unit.content.fileName
      })
    )
    .catch(() => {
      return null
    })
    .then((localPath) =>
      sendLocalMessage(localId, unit, peerId, sessionId).then((serverMessageId) => {
        if (!serverMessageId || !localPath) return
        return persistSelfSentFileLocalExt(serverMessageId, localPath)
      })
    )
}

const sendRobotAnswers = (
  unit: Extract<ReturnType<typeof buildSendUnitsFromSegments>[number], { msgType: 'text' }>
) => {
  if (!props.chat.peerId) return []
  const version = sessionVersion

  const question = unit.content.text.trim()
  if (!question) return []

  const removeStreamPlaceholder = (streamId: string) => {
    messages.value = messages.value.filter((item) => item.id !== streamId)
  }

  const resolveStreamDone = (streamId: string, raw: Message, streamStarted: boolean) => {
    const msg = normalizeMessage(raw as Message)
    if (messages.value.some((item) => item.id === msg.id)) {
      if (streamStarted) removeStreamPlaceholder(streamId)
      return
    }
    if (streamStarted) {
      messages.value = messages.value.map((item) => (item.id === streamId ? msg : item))
      return
    }
    appendMessage(msg)
  }

  const syncStreamScroll = (followScroll: { active: boolean }) => {
    const atBottom = messageListRef.value?.isAtBottom() ?? false
    if (!followScroll.active && atBottom) {
      followScroll.active = true
    } else if (followScroll.active && !atBottom) {
      followScroll.active = false
      return
    }
    if (followScroll.active) {
      nextTick(() => scrollToLatest())
    }
  }

  return unit.mentions
    .filter((mention) => mention.mentionType === 'robot')
    .map((mention) => {
      const streamId = `robot-stream-${mention.id}-${Date.now()}`
      let streamStarted = false
      let accumulated = ''
      const followScroll = { active: false }

      return robotApi
        .answersStream(
          {
            peerId: props.chat.peerId,
            robotId: mention.id,
            question,
            sceneType: props.chat.sceneType ?? SceneType.User
          },
          {
            onDelta: (content) => {
              if (version !== sessionVersion) return
              accumulated += content
              if (!streamStarted) {
                streamStarted = true
                appendMessage({
                  id: streamId,
                  sessionId: '',
                  fromId: mention.id,
                  toId: props.chat.peerId,
                  msgType: 'text',
                  content: { text: accumulated },
                  fromType: 'robot',
                  isShowTime: false,
                  sceneType: props.chat.sceneType ?? SceneType.User,
                  createdAt: '',
                  updatedAt: ''
                })
                nextTick(() => {
                  followScroll.active = messageListRef.value?.isAtBottom() ?? false
                })
                return
              }
              messages.value = patchMessageById(messages.value, streamId, {
                content: { text: accumulated }
              })
              syncStreamScroll(followScroll)
            },
            onDone: (raw) => {
              if (version !== sessionVersion) return
              resolveStreamDone(streamId, raw, streamStarted)
              syncStreamScroll(followScroll)
            },
            onError: (msg) => {
              if (version !== sessionVersion) return
              window.$message.error(msg)
              if (streamStarted) removeStreamPlaceholder(streamId)
            }
          }
        )
        .catch((error: unknown) => {
          const msg = error instanceof Error ? error.message : String(error)
          window.$message.error(msg)
          if (streamStarted) removeStreamPlaceholder(streamId)
        })
    })
}

const onSend = (payload?: EditorPayload) => {
  if (!editorRef.value) return
  if (!payload) {
    editorRef.value.submit()
    return
  }

  if (payload.isEmpty) return

  const sendCtx = getSendContext()
  if (!sendCtx) return

  const units = buildSendUnitsFromSegments(payload.segments)
  if (!units.length) return

  const localMessages: Message[] = []
  for (const unit of units) {
    const localMsg = createAndStageLocalMessageFromUnit(unit)
    if (!localMsg) return
    localMessages.push(localMsg)
    // 同一批只让第一条消息带引用
    clearQuote()
  }

  editorRef.value.clear({ keepBlobs: true })

  const { toId: peerId, sessionId } = sendCtx
  const version = sessionVersion
  const sendTasks = units.flatMap((unit, index) => {
    const localId = localMessages[index].id
    if (unit.msgType === 'file') {
      return [sendSelfFileMessage(localId, unit, peerId, sessionId)]
    }
    const tasks: Promise<void | undefined>[] = [
      sendLocalMessage(localId, unit, peerId, sessionId).then(() => undefined)
    ]
    if (unit.msgType === 'text') {
      tasks.push(...sendRobotAnswers(unit))
    }
    return tasks
  })

  Promise.all(sendTasks).then(() => {
    if (version === sessionVersion && !draft.value) editorRef.value?.clear()
  })
}

const onFileRejected = ({ file, reason }: { file: File; reason: string }) => {
  const tip = reason === 'image-too-large' ? t('message.editor.imageTooLarge') : t('message.editor.fileTooLarge')
  window.$message?.warning(`${tip}：${file.name}`)
}

const insertPickedFiles = (files: File[], mode: 'image' | 'file') => {
  if (!files.length || !editorRef.value) return
  for (const file of files) {
    if (mode === 'image') {
      editorRef.value.insertImage(file)
    } else {
      editorRef.value.insertFile(file)
    }
  }
  editorRef.value.focus()
}

const onPickImages = () => {
  pickFiles({
    title: t('message.editor.pickImage'),
    multiple: true,
    filters: [{ name: 'Images', extensions: IMAGE_FILE_EXTENSIONS }]
  })
    .then((files) => insertPickedFiles(files, 'image'))
    .catch(() => {
      window.$message?.error(t('message.editor.pickFailed'))
    })
}

const onPickFiles = () => {
  pickFiles({
    title: t('message.editor.pickFile'),
    multiple: true,
    filters: [{ name: 'All Files', extensions: ['*'] }]
  })
    .then((files) => insertPickedFiles(files, 'file'))
    .catch(() => {
      window.$message?.error(t('message.editor.pickFailed'))
    })
}

const onToggleVoiceRecording = () => {
  if (voiceRecordingVisible.value) {
    onVoiceRecordCancel()
    return
  }

  startVoiceRecord()
    .then(() => {
      resetVoiceRecordLimitState()
      voiceRecordingVisible.value = true
    })
    .catch(() => {
      window.$message?.error(t('message.voiceRecord.startFailed'))
    })
}

const onVoiceRecordCancel = () => {
  cancelVoiceRecord()
  voiceSending.value = false
  voiceRecordingVisible.value = false
  resetVoiceRecordLimitState()
}

const onVoiceRecordSend = () => {
  if (voiceSending.value) return

  // 录音上传期间可以切换会话，收件人、引用和时间标记必须在按下发送时确定。
  const voiceCtx = getSendContext()
  if (!voiceCtx) return onVoiceRecordCancel()
  const version = sessionVersion
  const isShowTime = shouldShowMessageTime(messages.value[messages.value.length - 1]?.createdAt)
  const quoteMsgId = getActiveQuoteMsgId()
  voiceSending.value = true
  stopVoiceRecord()
    .then((result) => {
      if (userStore.authInfo.userId !== voiceCtx.fromId) return
      if (!result) {
        window.$message?.warning(t('message.voiceRecord.tooShort'))
        return
      }

      const fileName = buildVoiceFileName(result.mimeType)
      return uploadMessageMediaBlob(result.blob, fileName).then((voiceUrl) => {
        if (userStore.authInfo.userId !== voiceCtx.fromId) return
        if (!voiceUrl) {
          window.$message?.error(t('message.voiceRecord.uploadFailed'))
          return
        }

        const voiceContent = {
          voiceUrl,
          voiceDuration: String(result.durationSec)
        }
        const { fromId, toId, sessionId, sceneType } = voiceCtx
        const localMsg = stageLocalMessage({
          ...createLocalMessage('voice', voiceContent, fromId, toId, sceneType, isShowTime),
          sessionId,
          ...(quoteMsgId ? { quoteMsgId } : {})
        })
        if (version === sessionVersion && quoteMsgId === getActiveQuoteMsgId()) clearQuote()

        return waitForDispatch((onPending) =>
          dispatchSendMessage(
            localMsg.id,
            {
              sessionId: voiceCtx.sessionId,
              msgType: 'voice',
              content: voiceContent,
              isShowTime: localMsg.isShowTime,
              ...(localMsg.quoteMsgId ? { quoteMsgId: localMsg.quoteMsgId } : {})
            },
            voiceCtx.toId,
            voiceCtx.sessionId,
            onPending
          )
        )
      })
    })
    .catch(() => {
      window.$message?.error(t('message.voiceRecord.uploadFailed'))
    })
    .finally(() => {
      if (version === sessionVersion) onVoiceRecordCancel()
    })
}

const onVoiceShortcutPress = () => {
  if (voiceRecordingVisible.value || voiceSending.value) return
  startVoiceRecord()
    .then(() => {
      resetVoiceRecordLimitState()
      voiceRecordingVisible.value = true
    })
    .catch(() => {
      window.$message?.error(t('message.voiceRecord.startFailed'))
    })
}

const onVoiceShortcutRelease = () => {
  if (!voiceRecordingVisible.value || voiceSending.value) return
  onVoiceRecordSend()
}

const isVoiceShortcutActive = () => Boolean(chatStore.isChatActive(props.chat.id))

const onVoiceShortcutKeyDown = (event: KeyboardEvent) => {
  if (event.repeat || !isVoiceShortcutActive()) return
  if (!matchShortcutEvent(event, appSettingsStore.shortcuts.sendVoice)) return
  event.preventDefault()
  event.stopPropagation()
  onVoiceShortcutPress()
}

const onVoiceShortcutKeyUp = (event: KeyboardEvent) => {
  if (!isVoiceShortcutActive()) return
  if (!matchShortcutEvent(event, appSettingsStore.shortcuts.sendVoice, { ignoreModifiers: true })) return
  event.preventDefault()
  event.stopPropagation()
  onVoiceShortcutRelease()
}

const onVoiceShortcutBlur = () => {
  if (!voiceRecordingVisible.value || voiceSending.value) return
  onVoiceRecordCancel()
}

const onVoiceShortcutVisibilityChange = () => {
  if (document.visibilityState === 'hidden') {
    onVoiceShortcutBlur()
  }
}

onMounted(() => {
  window.addEventListener('keydown', onVoiceShortcutKeyDown, true)
  window.addEventListener('keyup', onVoiceShortcutKeyUp, true)
  window.addEventListener('blur', onVoiceShortcutBlur)
  document.addEventListener('visibilitychange', onVoiceShortcutVisibilityChange)
})

onBeforeUnmount(() => {
  window.removeEventListener('keydown', onVoiceShortcutKeyDown, true)
  window.removeEventListener('keyup', onVoiceShortcutKeyUp, true)
  window.removeEventListener('blur', onVoiceShortcutBlur)
  document.removeEventListener('visibilitychange', onVoiceShortcutVisibilityChange)
  if (voiceRecordingVisible.value) {
    onVoiceRecordCancel()
  }
})

const onEmojiSelect = (item: Sticker) => {
  emojiPickerVisible.value = false
  if (item.type === 'unicode') {
    if (!editorRef.value) return
    editorRef.value.insertText(item.iconValue)
    return
  }

  const stickerContent = {
    stickerId: item.id,
    stickerUrl: item.iconUrl,
    stickerName: item.name
  }
  const stickerCtx = getSendContext()
  if (!stickerCtx) return

  const localMsg = createAndStageLocalMessage('sticker', stickerContent)
  if (!localMsg) return
  clearQuote()

  void dispatchSendMessage(
    localMsg.id,
    {
      sessionId: stickerCtx.sessionId,
      msgType: 'sticker',
      content: stickerContent,
      isShowTime: localMsg.isShowTime,
      ...(localMsg.quoteMsgId ? { quoteMsgId: localMsg.quoteMsgId } : {})
    },
    stickerCtx.toId,
    stickerCtx.sessionId
  )
}
</script>
<style scoped lang="scss">
  .chat-session {
    position: relative;
    height: 100%;
    width: 100%;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    color: var(--text-color);
    background-color: var(--bg-content-color);

    .chat-session__header {
      position: relative;
      z-index: 2;
      height: 48px;
      display: flex;
      align-items: center;
      border-bottom: 1px var(--divider-color) solid;
      padding: 0 10px;
      justify-content: space-between;
      flex-shrink: 0;
    }

    .chat-session__header-info {
      display: flex;
      align-items: center;
      align-self: stretch;
      min-width: 0;
      flex: 1;
      user-select: none;
    }

    .chat-session__header-actions {
      display: flex;
      align-items: center;
      flex-shrink: 0;
    }

    .chat-session__body {
      position: relative;
      flex: 1;
      min-height: 0;
      overflow: hidden;
    }

    .chat-session__split {
      flex: 1;
      min-height: 0;
    }

    .chat-session__content {
      position: relative;
      height: 100%;
      min-height: 0;
      overflow: hidden;
      display: flex;
      flex-direction: column;
    }

    .chat-session__new-msg {
      position: absolute;
      left: 50%;
      bottom: 12px;
      z-index: 2;
      transform: translateX(-50%);
      padding: 4px 24px;
      border: none;
      border-radius: 18px;
      font-size: 12px;
      line-height: 1.4;
      color: var(--primary-color);
      background: color-mix(in srgb, var(--bg-primary-color) 80%, transparent);
      backdrop-filter: blur(5px);
      cursor: pointer;
      user-select: none;
      white-space: nowrap;
      border: 1px solid color-mix(in srgb, var(--border-color) 50%, transparent);

      &:hover {
        background: color-mix(in srgb, var(--primary-color) 8%, var(--bg-muted-color));
      }
    }

    .chat-session__input {
      display: flex;
      flex-direction: column;
      box-sizing: border-box;
      padding: 5px 15px 10px 15px;
      align-items: flex-start;
      height: 100%;
      min-height: 0;
      overflow: hidden;

      .chat-session__voice-bar {
        flex: 1;
        min-width: 0;
      }
    }
  }
</style>
