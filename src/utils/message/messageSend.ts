import type { ComposerTranslation } from 'vue-i18n'
import type { SceneType } from '@/constants/common'
import type { EditorSendUnit } from '@/utils/message/editorMessage'
import type { Message, SendMessageContent, SendMessageMsgType } from '@/types/api/message'
import type { FromType } from '@/types/common'
import { isValidBackendTime, nowBackendDatetime, parseBackendTime } from '@/utils/common/time'

/** 根据会话最近一条消息时间，判断当前消息是否应展示时间 */
export const shouldShowMessageTime = (previousCreatedAt?: string | null): boolean => {
  if (!isValidBackendTime(previousCreatedAt)) return true
  const prev = parseBackendTime(previousCreatedAt!).getTime()
  return Date.now() - prev >= 10 * 60 * 1000
}

// 请求超时、连接中断或代理超时时，服务端可能已经提交。明确的业务拒绝仍按原路径处理。
export const needsSendConfirmation = (code?: number) =>
  code === undefined || code === 1 || code === 408 || code === 502 || code === 503 || code === 504

// 本次发送完成或转入后台核对后，后续转发和语音输入无需等网络恢复。
export const waitForDispatch = (send: (onPending: () => void) => Promise<unknown>) =>
  new Promise<void>((resolve, reject) => {
    send(resolve).then(() => resolve(), reject)
  })

const createLocalId = () => `local-${Date.now()}-${Math.random().toString(36).slice(2, 9)}`

const createLocalMessageBase = (fromId: string, toId: string, sceneType: SceneType, isShowTime = false) => {
  const now = nowBackendDatetime()
  const id = createLocalId()
  return {
    id,
    clientMsgId: id,
    renderKey: id,
    sessionId: '',
    fromId,
    toId,
    fromType: 'user' as FromType,
    isShowTime,
    status: 'sending',
    sceneType,
    createdAt: now,
    updatedAt: now
  }
}

export const createLocalMessageFromUnit = (
  unit: EditorSendUnit,
  fromId: string,
  toId: string,
  sceneType: SceneType,
  isShowTime = false
): Message => {
  const base = createLocalMessageBase(fromId, toId, sceneType, isShowTime)
  switch (unit.msgType) {
    case 'text':
      return { ...base, msgType: 'text', content: unit.content }
    case 'image':
      return { ...base, msgType: 'image', content: unit.content }
    case 'video':
      return { ...base, msgType: 'video', content: unit.content }
    case 'file':
      return { ...base, msgType: 'file', content: unit.content }
  }
}

export const createLocalMessage = (
  msgType: SendMessageMsgType,
  content: SendMessageContent,
  fromId: string,
  toId: string,
  sceneType: SceneType,
  isShowTime = false
): Message => {
  const base = createLocalMessageBase(fromId, toId, sceneType, isShowTime)
  return { ...base, msgType, content } as Message
}

export const patchMessageById = (messages: Message[], id: string, patch: Partial<Message>): Message[] =>
  messages.map((item) => (item.id === id ? ({ ...item, ...patch } as Message) : item))

export const mergeReplacedServerMessage = (serverMsg: Message, localMsg?: Message): Message => {
  const renderKey = localMsg?.renderKey || localMsg?.id || serverMsg.renderKey
  const sessionId = serverMsg.sessionId || localMsg?.sessionId || ''
  const localExt = serverMsg.localExt ?? localMsg?.localExt

  if (localExt === undefined) {
    return {
      ...serverMsg,
      sessionId,
      renderKey
    } as Message
  }

  return {
    ...serverMsg,
    sessionId,
    renderKey,
    localExt
  } as Message
}

// 同名同大小的两份文件也可能来自不同的发送操作。
export const matchesLocalSend = (local: Message, server: Message) =>
  local.id.startsWith('local-') &&
  server.clientMsgId === local.id &&
  server.id !== local.id &&
  server.fromId === local.fromId &&
  server.sessionId === local.sessionId

export const resolveMessageFailReason = (code: number, msg: string, t: ComposerTranslation): string => {
  const normalized = msg?.trim()
  if (normalized) {
    if (/拉黑|blocked|block/i.test(normalized)) {
      return t('message.sendStatus.blocked')
    }
    if (/网络|network/i.test(normalized)) {
      return t('message.sendStatus.network')
    }
    if (!/^HTTP Error:|^Network Error:/i.test(normalized)) {
      return normalized
    }
  }

  if (/^Network Error:/i.test(normalized)) {
    return t('message.sendStatus.network')
  }

  if (code >= 500) {
    return t('message.sendStatus.network')
  }

  return normalized
}
