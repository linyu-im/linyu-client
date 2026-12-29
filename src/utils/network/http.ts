import { fetch } from '@tauri-apps/plugin-http'
import { getServiceUrl, HTTP_RESTORED_EVENT } from '@/constants/network'
import { useUserStore } from '@/stores/user/user'
import { useSystemSettingStore } from '@/stores/app/systemSetting'
import i18n from '@/services/i18n'

const t = i18n.global.t
let transportFailureFor = ''

export interface RequestConfig<T = any> {
  url: string
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  data?: T
  headers?: Record<string, string>
  timeoutMs?: number
  signal?: AbortSignal
}

export interface ApiResponse<T = any> {
  code: number
  msg: string
  data?: T
}

function getToken(): string {
  const userStore = useUserStore()
  return userStore.authInfo.token || ''
}

/** 后台补拉可能晚于切换账号结束，只处理当前登录的 401。 */
function handleUnauthorized(code: number, requestToken: string) {
  if (code !== 401 || getToken() !== requestToken) return
  const userStore = useUserStore()
  if (!userStore.authInfo.isLoggedIn && !userStore.authInfo.token) return
  void import('@/utils/auth/returnToLogin').then(({ returnToLogin }) => {
    if (getToken() !== requestToken) return
    void returnToLogin({ reason: 'unauthorized' })
  })
}

function getLang(): string {
  const systemSetting = useSystemSettingStore()
  return systemSetting.preferences.lang || 'zh'
}

async function send<T = any>(config: RequestConfig): Promise<ApiResponse<T>> {
  const { url, method = 'GET', data, headers = {} } = config
  const requestToken = headers.Authorization ?? getToken()
  const controller = config.timeoutMs ? new AbortController() : undefined
  const abort = () => controller?.abort()
  const timeout = controller && setTimeout(abort, config.timeoutMs)
  if (controller && config.signal) {
    if (config.signal.aborted) abort()
    else config.signal.addEventListener('abort', abort, { once: true })
  }
  try {
    const response = await fetch(url, {
      method,
      signal: controller?.signal ?? config.signal,
      body: data ? JSON.stringify(data) : undefined,
      headers: {
        'Content-Type': 'application/json; charset=utf-8',
        'Accept-Language': getLang(),
        Authorization: requestToken,
        ...headers
      }
    })

    if (!response.ok) {
      const failed: ApiResponse<T> = {
        code: response.status,
        msg: t('http.networkError')
      }
      handleUnauthorized(failed.code, requestToken)
      return failed
    }

    const result: ApiResponse<T> = await response.json()
    handleUnauthorized(result.code, requestToken)
    // 网络切换时系统不一定发出 online。仅用当前账号的首次成功响应唤醒断线重试。
    if (requestToken && result.code === 0 && transportFailureFor === requestToken && getToken() === requestToken) {
      transportFailureFor = ''
      if (typeof window !== 'undefined') window.dispatchEvent?.(new Event(HTTP_RESTORED_EVENT))
    }
    return result
  } catch (error: unknown) {
    if (!config.signal?.aborted && requestToken && getToken() === requestToken) transportFailureFor = requestToken
    // 仅原生发送命令能证明请求从未建立连接。断线、超时、代理回执丢失仍须核对。
    const notDispatched =
      error === 'LINYU_MESSAGE_NOT_DISPATCHED' &&
      method === 'POST' &&
      url.split('?')[0]?.endsWith('/api/basic/v1/message/send')
    return {
      code: notDispatched ? -1 : 1,
      msg: t('http.networkError')
    }
  } finally {
    if (timeout !== undefined) clearTimeout(timeout)
    config.signal?.removeEventListener('abort', abort)
  }
}

function buildUrl(url: string, params?: Record<string, any>): string {
  const query = new URLSearchParams({
    ...(params || {}),
    _t: Date.now().toString()
  }).toString()

  return `${getServiceUrl()}${url}${query ? `?${query}` : ''}`
}

export function resolveResourceUrl(url: string): string {
  if (/^https?:\/\//i.test(url)) return url
  const path = url.startsWith('/') ? url : `/${url}`
  return `${getServiceUrl()}${path}`
}

const getServiceOrigin = () => {
  try {
    return new URL(getServiceUrl()).origin
  } catch {
    return ''
  }
}

export const isApiOriginUrl = (requestUrl: string) => {
  const serviceOrigin = getServiceOrigin()
  if (!serviceOrigin) return false
  try {
    return new URL(requestUrl).origin === serviceOrigin
  } catch {
    return false
  }
}

const buildBinaryFetchHeaders = (requestUrl: string): Record<string, string> => {
  if (isApiOriginUrl(requestUrl)) {
    return {
      'Accept-Language': getLang(),
      Authorization: getToken()
    }
  }

  const headers: Record<string, string> = {
    Accept: 'image/avif,image/webp,image/apng,image/svg+xml,image/*,*/*;q=0.8'
  }

  try {
    const parsed = new URL(requestUrl)
    headers.Referer = `${parsed.origin}/`
    headers['User-Agent'] =
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/122.0.0.0 Safari/537.36'
  } catch {
    // ignore invalid url
  }

  return headers
}

const fetchBinaryViaNative = async (requestUrl: string, onProgress?: (progress: number) => void) => {
  const response = await globalThis.fetch(requestUrl, {
    method: 'GET',
    mode: 'cors',
    credentials: 'omit',
    referrerPolicy: 'no-referrer-when-downgrade'
  })
  if (!response.ok) {
    throw new Error(t('http.networkError'))
  }
  const buffer = await response.arrayBuffer()
  onProgress?.(100)
  return buffer
}

const formatErrorDetail = (error: unknown) => {
  if (error instanceof Error) {
    return { name: error.name, message: error.message, stack: error.stack }
  }
  return { value: String(error) }
}

export class BinarySizeLimitError extends Error {
  readonly maxBytes: number

  constructor(maxBytes: number) {
    super('BINARY_SIZE_LIMIT_EXCEEDED')
    this.name = 'BinarySizeLimitError'
    this.maxBytes = maxBytes
  }
}

const readResponseWithLimit = async (response: Response, maxBytes: number, onProgress?: (progress: number) => void) => {
  const contentLength = Number(response.headers.get('content-length') || 0)
  if (contentLength > maxBytes) {
    throw new BinarySizeLimitError(maxBytes)
  }

  if (!response.body) {
    const buffer = await response.arrayBuffer()
    if (buffer.byteLength > maxBytes) {
      throw new BinarySizeLimitError(maxBytes)
    }
    onProgress?.(100)
    return buffer
  }

  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let receivedBytes = 0

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    receivedBytes += value.byteLength
    if (receivedBytes > maxBytes) {
      await reader.cancel()
      throw new BinarySizeLimitError(maxBytes)
    }
    chunks.push(value)
    if (contentLength > 0) {
      onProgress?.(Math.min(99, Math.round((receivedBytes / contentLength) * 100)))
    }
  }

  const result = new Uint8Array(receivedBytes)
  let offset = 0
  for (const chunk of chunks) {
    result.set(chunk, offset)
    offset += chunk.byteLength
  }
  onProgress?.(100)
  return result.buffer
}

export async function fetchBinary(url: string, onProgress?: (progress: number) => void): Promise<ArrayBuffer> {
  const requestUrl = resolveResourceUrl(url)
  const withAuth = isApiOriginUrl(requestUrl)
  onProgress?.(0)

  try {
    const response = await fetch(requestUrl, {
      method: 'GET',
      headers: buildBinaryFetchHeaders(requestUrl)
    })

    if (!response.ok) {
      throw new Error(t('http.networkError'))
    }

    const buffer = await response.arrayBuffer()
    onProgress?.(100)
    return buffer
  } catch (error) {
    if (!isApiOriginUrl(requestUrl)) {
      try {
        const buffer = await fetchBinaryViaNative(requestUrl, onProgress)
        return buffer
      } catch (fallbackError) {
        console.error('[message-file] fetchBinary native fallback failed', {
          fileUrl: url,
          requestUrl,
          error: formatErrorDetail(fallbackError)
        })
      }
    }
    console.error('[message-file] fetchBinary failed', {
      fileUrl: url,
      requestUrl,
      withAuth,
      error: formatErrorDetail(error)
    })
    throw error
  }
}

export async function fetchBinaryWithLimit(
  url: string,
  maxBytes: number,
  onProgress?: (progress: number) => void
): Promise<ArrayBuffer> {
  const requestUrl = resolveResourceUrl(url)
  onProgress?.(0)

  try {
    const response = await fetch(requestUrl, {
      method: 'GET',
      headers: buildBinaryFetchHeaders(requestUrl)
    })
    if (!response.ok) {
      throw new Error(t('http.networkError'))
    }
    return await readResponseWithLimit(response, maxBytes, onProgress)
  } catch (error) {
    if (error instanceof BinarySizeLimitError) throw error
    if (!isApiOriginUrl(requestUrl)) {
      const response = await globalThis.fetch(requestUrl, {
        method: 'GET',
        mode: 'cors',
        credentials: 'omit',
        referrerPolicy: 'no-referrer-when-downgrade'
      })
      if (!response.ok) {
        throw new Error(t('http.networkError'))
      }
      return readResponseWithLimit(response, maxBytes, onProgress)
    }
    throw error
  }
}

export function get<T = any>(url: string, params?: Record<string, any>): Promise<ApiResponse<T>> {
  return send<T>({
    url: buildUrl(url, params),
    method: 'GET'
  })
}

export function post<T = any, D = any>(
  url: string,
  data?: D,
  timeoutMs?: number,
  signal?: AbortSignal
): Promise<ApiResponse<T>> {
  return send<T>({
    url: buildUrl(url),
    method: 'POST',
    timeoutMs,
    signal,
    data
  })
}

export async function formData<T = any>(
  url: string,
  data: FormData,
  headers?: Record<string, string>
): Promise<ApiResponse<T>> {
  try {
    const response = await fetch(buildUrl(url), {
      method: 'POST',
      body: data,
      headers: {
        'Accept-Language': getLang(),
        Authorization: getToken(),
        ...headers
      }
    })

    if (!response.ok) {
      return {
        code: response.status,
        msg: t('http.networkError')
      }
    }
    return (await response.json()) as ApiResponse<T>
  } catch (_error: unknown) {
    return { code: 1, msg: t('http.networkError') }
  }
}

export type SseEventHandler = (event: string, data: string) => void

function parseSseBlock(block: string): { event: string; data: string } | null {
  const lines = block.split('\n')
  let event = 'message'
  let dataStart = -1

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (line.startsWith('event:')) {
      event = line.slice(6).trim()
    } else if (line.startsWith('data:') && dataStart === -1) {
      dataStart = i
    }
  }

  if (dataStart === -1) return null

  const firstDataLine = lines[dataStart].slice(5).trimStart()
  const restLines = lines.slice(dataStart + 1)
  const data = [firstDataLine, ...restLines].join('\n').trim()

  return { event, data }
}

function consumeSseBuffer(buffer: string, onEvent: SseEventHandler): string {
  const parts = buffer.split('\n\n')
  const remainder = parts.pop() ?? ''

  for (const part of parts) {
    if (!part.trim()) continue
    const parsed = parseSseBlock(part)
    if (parsed) onEvent(parsed.event, parsed.data)
  }

  return remainder
}

export async function postSse(
  url: string,
  data: unknown,
  onEvent: SseEventHandler,
  signal?: AbortSignal
): Promise<void> {
  const response = await fetch(buildUrl(url), {
    method: 'POST',
    body: JSON.stringify(data),
    signal,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      Accept: 'text/event-stream',
      'Accept-Language': getLang(),
      Authorization: getToken()
    }
  })

  if (!response.ok) {
    throw new Error(t('http.networkError'))
  }

  const body = response.body
  if (!body) {
    throw new Error(t('http.responseBodyEmpty'))
  }

  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    buffer += decoder.decode(value, { stream: true })
    buffer = consumeSseBuffer(buffer, onEvent)
  }

  buffer += decoder.decode()
  if (buffer.trim()) {
    consumeSseBuffer(`${buffer}\n\n`, onEvent)
  }
}

export default { get, post, formData, postSse, fetchBinary, fetchBinaryWithLimit }
