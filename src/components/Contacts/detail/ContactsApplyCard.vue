<template>
  <div class="contacts-apply-card">
    <Avatar class="size-48px shrink-0 rounded-8px bg-#FFF" :id="peerId" :type="outgoingGroup ? 'group' : 'user'" />
    <div class="min-w-0 flex-1">
      <div class="contacts-apply-card__head">
        <span v-if="outgoingGroup" class="contacts-apply-card__name">{{ item.peerName || item.peerId }}</span>
        <Name v-else class="contacts-apply-card__name" :id="peerId" instant />
        <ColorTag v-if="!group" :label="source" color="var(--primary-color)" />
        <span class="contacts-apply-card__time">{{ formatTime(item.createdAt) }}</span>
      </div>
      <div v-if="group" class="contacts-apply-card__msg">
        {{
          outgoing
            ? t('contacts.views.groupNotice.sent')
            : t('contacts.views.groupNotice.apply', { name: item.peerName || item.peerId })
        }}
      </div>
      <div v-if="item.describe" class="contacts-apply-card__msg">{{ item.describe }}</div>
    </div>
    <div v-if="pending" class="contacts-apply-card__actions">
      <n-button v-if="outgoing" size="tiny" text :disabled="busy" @click="decide('cancel')">
        {{ t('contacts.actions.withdraw') }}
      </n-button>
      <template v-else>
        <n-button size="tiny" class="contacts-apply-card__reject" text :disabled="busy" @click="decide('reject')">
          {{ t('contacts.actions.reject') }}
        </n-button>
        <n-button size="tiny" type="primary" :disabled="busy" @click="decide('agree')">
          {{ t('contacts.actions.agree') }}
        </n-button>
      </template>
    </div>
    <div v-else class="contacts-apply-card__done">{{ status }}</div>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { applyApi } from '@/api'
import ColorTag from '@/components/ColorTag.vue'
import Name from '@/components/Name.vue'
import { isApplySource, ApplyStatusEnum } from '@/constants/apply'
import { useContactsStore } from '@/stores/user/contacts'
import { useUserStore } from '@/stores/user/user'
import type { Apply } from '@/types/api/apply'
import { formatTime } from '@/utils/common/time'

const props = defineProps<{ item: Apply }>()
const emit = defineEmits<{ refresh: [] }>()
const { t } = useI18n()
const user = useUserStore()
const contacts = useContactsStore()
const busy = ref(false)
const group = computed(() => props.item.type === 'group')
const outgoing = computed(() => props.item.userId === user.authInfo.userId)
const outgoingGroup = computed(() => group.value && outgoing.value)
const peerId = computed(() => (outgoing.value ? props.item.peerId : props.item.userId))
const completed = ref<ApplyStatusEnum>()
const state = computed(() =>
  props.item.status === ApplyStatusEnum.Wait ? (completed.value ?? props.item.status) : props.item.status
)
const pending = computed(() => !!props.item.id && state.value === ApplyStatusEnum.Wait)
const source = computed(() => {
  const value = props.item.applySource?.trim().toLowerCase()
  return t(`contacts.views.newFriend.applySource.${value && isApplySource(value) ? value : 'unknown'}`)
})
const status = computed(() => {
  switch (state.value) {
    case ApplyStatusEnum.Agree:
      return t('contacts.actions.agreed')
    case ApplyStatusEnum.Reject:
      return t('contacts.actions.rejected')
    case ApplyStatusEnum.Cancel:
      return t('contacts.actions.cancelled')
    default:
      return t('contacts.actions.unknown')
  }
})

async function decide(action: 'agree' | 'reject' | 'cancel') {
  if (busy.value || !pending.value || outgoing.value !== (action === 'cancel')) return
  const { userId, token } = user.authInfo
  const approve = group.value ? applyApi.agreeGroup : applyApi.agreeFriend
  const submit = action === 'agree' ? approve : applyApi[action]
  busy.value = true
  try {
    const res = await submit({ applyId: props.item.id })
    if (user.authInfo.userId !== userId || user.authInfo.token !== token) return
    if (res.code !== 0) window.$message.error(res.msg)
    else {
      completed.value = {
        agree: ApplyStatusEnum.Agree,
        cancel: ApplyStatusEnum.Cancel,
        reject: ApplyStatusEnum.Reject
      }[action]
    }
    if (res.code === 0 && action === 'agree') {
      if (group.value) void contacts.refreshDirectory('groupList', props.item.peerId)
      else void contacts.fetchFriendList()
    }
    // 其他设备可能已处理此申请，失败时也要同步列表。
    emit('refresh')
  } finally {
    busy.value = false
  }
}
</script>

<style scoped lang="scss">
  .contacts-apply-card {
    display: flex;
    align-items: center;
    gap: 12px;
    background-color: var(--content-card-bg);
    border: 1px solid color-mix(in srgb, var(--border-color) 60%, transparent);
    border-radius: 10px;
    padding: 14px 16px;

    &__head {
      display: flex;
      align-items: center;
      gap: 6px;
      min-width: 0;
    }

    &__name {
      font-size: 15px;
      font-weight: 600;
      color: var(--text-color);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      flex-shrink: 1;
      min-width: 0;
    }

    &__time {
      flex-shrink: 0;
      font-size: 11px;
      color: var(--text-secondary-color);
      user-select: none;
    }

    &__msg {
      margin-top: 4px;
      font-size: 13px;
      line-height: 1.45;
      color: var(--text-secondary-color);
      word-break: break-word;
    }

    &__actions {
      display: flex;
      align-items: center;
      gap: 15px;
      flex-shrink: 0;
    }

    &__reject {
      color: var(--text-secondary-color) !important;

      &:hover {
        color: var(--text-color) !important;
      }
    }

    &__done {
      flex-shrink: 0;
      font-size: 12px;
      color: var(--text-secondary-color);
      user-select: none;
    }
  }
</style>
