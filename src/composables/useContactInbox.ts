import { useHomeNavBadgeStore } from '@/stores/app/homeNavBadge'
import { useUserStore } from '@/stores/user/user'
import type { ApiResponse } from '@/utils/network/http'

// 两个列表接口都会移动已读位置。缓存页面只在激活时读取，切出后丢弃迟到的结果。
export function useContactInbox<T extends { createdAt: string }>(
  revision: () => number,
  sources: Array<() => Promise<ApiResponse<T[]>>>,
  badgeCode: string
) {
  const user = useUserStore()
  const badges = useHomeNavBadgeStore()
  const list = shallowRef<T[]>([])
  const loading = ref(false)
  const pages = sources.map((): T[] => [])
  let active = false
  let version = 0
  async function refresh() {
    if (!active) return
    const request = ++version
    const { userId, token } = user.authInfo
    loading.value = !list.value.length
    try {
      const results = await Promise.allSettled(sources.map((fetch) => fetch()))
      if (request !== version || user.authInfo.token !== token || user.authInfo.userId !== userId) return
      let complete = true
      results.forEach((result, index) => {
        if (result.status === 'rejected') {
          complete = false
          console.error('[contacts] inbox request failed', result.reason)
          return
        }
        const { code, data, msg } = result.value
        if (code !== 0 || !(Array.isArray(data) || data === null)) {
          complete = false
          window.$message.error(msg)
          return
        }
        pages[index] = data ?? []
      })
      list.value = pages.flat().sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      // 群通知和入群申请共用一个红点，任一请求失败时只能向服务端核对。
      if (complete) badges.clearContactsBadge(badgeCode)
      else await badges.refreshContactsBadges()
    } catch (error) {
      console.error('[contacts] inbox refresh failed', error)
    } finally {
      if (request === version) loading.value = false
    }
  }
  function activate() {
    if (active) return
    active = true
    void refresh()
  }
  function deactivate() {
    active = false
    version++
  }
  watch(revision, refresh)
  onMounted(activate)
  onActivated(activate)
  onDeactivated(deactivate)
  onBeforeUnmount(deactivate)
  return { list, loading, refresh }
}
