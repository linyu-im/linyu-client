import {
  Chat,
  ChatActiveSessionParam,
  ChatCreateParam,
  ChatDeleteParam,
  ChatMarkReadParam,
  ChatMuteParam,
  ChatTopParam
} from '@/types/api/chat'
import { ApiResponse, post } from '@/utils/network/http'

export function list(timeoutMs = 30_000): Promise<ApiResponse<Chat[]>> {
  return post<Chat[], void>('/api/basic/v1/chat/list', undefined, timeoutMs)
}

export function create(data: ChatCreateParam): Promise<ApiResponse<Chat>> {
  return post<Chat, ChatCreateParam>('/api/basic/v1/chat/create', data)
}

export function top(data: ChatTopParam): Promise<ApiResponse<void>> {
  return post<void, ChatTopParam>('/api/basic/v1/chat/top', data)
}

export function mute(data: ChatMuteParam): Promise<ApiResponse<void>> {
  return post<void, ChatMuteParam>('/api/basic/v1/chat/mute', data)
}

export function markRead(data: ChatMarkReadParam): Promise<ApiResponse<void>> {
  return post<void, ChatMarkReadParam>('/api/basic/v1/chat/mark-read', data, 15_000)
}

export function activeSession(data: ChatActiveSessionParam): Promise<ApiResponse<void>> {
  return post<void, ChatActiveSessionParam>('/api/basic/v1/chat/active-session', data, 10_000)
}

export function remove(data: ChatDeleteParam): Promise<ApiResponse<void>> {
  return post<void, ChatDeleteParam>('/api/basic/v1/chat/delete', data)
}
