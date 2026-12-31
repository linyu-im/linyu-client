import { defineStore } from 'pinia'
import { contactsApi } from '@/api'
import { useChatStore } from '@/stores/chat/chat'
import { useUserStore } from '@/stores/user/user'
import { usePeerInfoStore } from '@/stores/user/peerInfo'
import type { Contact, ContactsSearchResult } from '@/types/api/contacts'
import type { GroupInfoResult } from '@/types/api/group'
import type { User } from '@/types/api/user'

type ContactsStore = {
  friendRequestRevision: number
  groupNoticeRevision: number
  enterpriseList: Contact[]
  groupList: Contact[]
  friendList: Contact[]
  enterpriseListLoading: boolean
  groupListLoading: boolean
  friendListLoading: boolean
}

// 请求序号只属于当前窗口，不随通讯录持久化或同步。
const revisions = { enterpriseList: 0, groupList: 0, friendList: 0 }
type Directory = keyof typeof revisions

const pickText = (...values: Array<string | null | undefined>) => {
  for (const value of values) {
    const text = value?.trim()
    if (text) return text
  }
  return ''
}

const includesKeyword = (text: string, keyword: string) => {
  if (!keyword) return false
  return text.toLocaleLowerCase().includes(keyword.toLocaleLowerCase())
}

const matchFields = (fields: Array<string | null | undefined>, keyword: string) => {
  return fields.some((field) => includesKeyword(field || '', keyword))
}

export const useContactsStore = defineStore('contacts', {
  persist: {
    pick: ['enterpriseList', 'groupList', 'friendList']
  },
  share: {
    enable: true,
    initialize: true
  },
  state: (): ContactsStore => ({
    friendRequestRevision: 0,
    groupNoticeRevision: 0,
    enterpriseList: [],
    groupList: [],
    friendList: [],
    enterpriseListLoading: false,
    groupListLoading: false,
    friendListLoading: false
  }),
  actions: {
    setEnterpriseList(list: Contact[]) {
      this.$patch((state) => {
        state.enterpriseList = list
      })
    },
    setGroupList(list: Contact[]) {
      this.$patch((state) => {
        state.groupList = list
      })
    },
    setFriendList(list: Contact[]) {
      this.$patch((state) => {
        state.friendList = list
      })
    },
    setEnterpriseListLoading(loading: boolean) {
      this.$patch((state) => {
        state.enterpriseListLoading = loading
      })
    },
    setGroupListLoading(loading: boolean) {
      this.$patch((state) => {
        state.groupListLoading = loading
      })
    },
    setFriendListLoading(loading: boolean) {
      this.$patch((state) => {
        state.friendListLoading = loading
      })
    },
    removeFriendLocal(peerId: string) {
      if (!peerId) return
      revisions.friendList++
      this.$patch((state) => {
        state.friendList = state.friendList.filter((item) => item.peerId !== peerId)
      })
    },
    removeGroupLocal(peerId: string) {
      if (!peerId) return
      revisions.groupList++
      this.$patch((state) => {
        state.groupList = state.groupList.filter((item) => item.peerId !== peerId)
      })
    },
    patchContactRemark(peerId: string, remark: string) {
      if (!peerId) return
      this.$patch((state) => {
        const friend = state.friendList.find((item) => item.peerId === peerId)
        if (friend) friend.remark = remark
        const group = state.groupList.find((item) => item.peerId === peerId)
        if (group) group.remark = remark
      })
    },
    /** 本地聚合搜索 */
    search(keyword: string): ContactsSearchResult {
      const trimmed = keyword.trim()
      if (!trimmed) {
        return { friends: [], groups: [] }
      }

      const peerInfoStore = usePeerInfoStore()

      const friends = this.friendList.filter((item) => {
        const user = peerInfoStore.read(item.peerId, 'user') as User | null
        const account = pickText(item.account, user?.account)
        return matchFields([item.username, account, item.remark], trimmed)
      })

      const groups = this.groupList.filter((item) => {
        const group = peerInfoStore.read(item.peerId, 'group') as GroupInfoResult | null
        const groupName = pickText(item.groupName, item.name, group?.info?.name)
        const groupNumber = pickText(item.groupNumber, item.group_number, group?.info?.groupNumber)
        return matchFields([groupName, groupNumber, item.remark], trimmed)
      })

      return { friends, groups }
    },
    async refreshDirectory(kind: Directory, changedGroupId?: string) {
      const { userId, token } = useUserStore().authInfo
      const request = ++revisions[kind]
      const loading = `${kind}Loading` as const
      if (!this[kind].length) this[loading] = true
      try {
        const res = await contactsApi[kind]()
        const auth = useUserStore().authInfo
        if (request !== revisions[kind] || auth.userId !== userId || auth.token !== token) return
        if (res.code !== 0 || !Array.isArray(res.data)) {
          window.$message.error(res.msg)
          return
        }
        const previous = this[kind]
        this[kind] = res.data
        if (kind === 'enterpriseList') return
        const known = new Set(res.data.map((item) => item.peerId))
        const removed = new Set(previous.filter((item) => !known.has(item.peerId)).map((item) => item.peerId))
        if (changedGroupId && !known.has(changedGroupId)) removed.add(changedGroupId)
        if (removed.size) {
          const chat = useChatStore()
          const scene = kind === 'groupList' ? 'group' : 'user'
          for (const item of chat.chatList) {
            if (item.sceneType === scene && removed.has(item.peerId)) chat.removeChatLocal(item.id)
          }
        }
        if (changedGroupId && known.has(changedGroupId)) {
          const peer = usePeerInfoStore()
          if (peer.read(changedGroupId, 'group')) await peer.refreshGroup(changedGroupId)
        }
      } catch (error) {
        console.error('[contacts] refresh failed', error)
      } finally {
        if (request === revisions[kind]) this[loading] = false
      }
    },
    fetchEnterpriseList() {
      return this.refreshDirectory('enterpriseList')
    },
    fetchGroupList() {
      return this.refreshDirectory('groupList')
    },
    fetchFriendList() {
      return this.refreshDirectory('friendList')
    },
    fetchAll() {
      this.fetchEnterpriseList()
      this.fetchGroupList()
      this.fetchFriendList()
    }
  }
})
