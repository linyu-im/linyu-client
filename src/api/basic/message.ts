import type {
  ForwardMessageParam,
  MergeMessageFileParam,
  Message,
  MessageListParam,
  MessagePageParam,
  MessagePageResult,
  SendMessageParam,
  UploadMessageFileChunkParam
} from '@/types/api/message'
import { ApiResponse, formData, post } from '@/utils/network/http'

export const SEND_TIMEOUT_MS = 30_000

export function sendMsg(data: SendMessageParam): Promise<ApiResponse<Message>> {
  return post<Message, SendMessageParam>('/api/basic/v1/message/send', data, SEND_TIMEOUT_MS)
}

export function forward(data: ForwardMessageParam): Promise<ApiResponse<void>> {
  return post<void, ForwardMessageParam>('/api/basic/v1/message/forward', data)
}

export function page(data: MessagePageParam): Promise<ApiResponse<MessagePageResult>> {
  return post<MessagePageResult, MessagePageParam>('/api/basic/v1/message/page', data)
}

export function uploadFileChunk(data: UploadMessageFileChunkParam): Promise<ApiResponse<void>> {
  const payload = new FormData()
  payload.append('fileHash', data.fileHash)
  payload.append('chunkIndex', data.chunkIndex)
  payload.append('file', data.file, `chunk-${data.chunkIndex}`)
  return formData<void>('/api/basic/v1/message/file/upload', payload)
}

export function mergeFileChunks(data: MergeMessageFileParam): Promise<ApiResponse<string>> {
  return post<string, MergeMessageFileParam>('/api/basic/v1/message/file/merge', data)
}

export function list(
  data: MessageListParam,
  timeoutMs = 45_000,
  signal?: AbortSignal
): Promise<ApiResponse<Message[]>> {
  return post<Message[], MessageListParam>(
    '/api/basic/v1/message/list',
    data,
    data.clientMsgId ? 3000 : timeoutMs,
    signal
  )
}
