<template>
  <div class="contacts-detail">
    <div class="contacts-detail__title">{{ t('contacts.views.newFriend.title') }}</div>
    <n-spin :show="loading" class="contacts-detail__spin">
      <div v-if="!loading && list.length === 0" class="contacts-detail__empty">
        {{ t('contacts.views.newFriend.empty') }}
      </div>
      <n-scrollbar v-else class="contacts-detail__scroll" trigger="none" :theme-overrides="{ width: '6px' }">
        <div class="contacts-detail__cards">
          <ContactsApplyCard v-for="item in list" :key="item.id" :item="item" @refresh="refresh" />
        </div>
      </n-scrollbar>
    </n-spin>
  </div>
</template>

<script setup lang="ts">
import { useI18n } from 'vue-i18n'
import { applyApi } from '@/api'
import { useContactInbox } from '@/composables/useContactInbox'
import { UserBadgeCode } from '@/constants/userBadge'
import { useContactsStore } from '@/stores/user/contacts'
import ContactsApplyCard from './ContactsApplyCard.vue'

const { t } = useI18n()
const contacts = useContactsStore()
const { loading, list, refresh } = useContactInbox(
  () => contacts.friendRequestRevision,
  [applyApi.friendList],
  UserBadgeCode.NewFriend
)
</script>

<style scoped lang="scss">
  .contacts-detail {
    display: flex;
    flex-direction: column;
    width: 100%;
    min-width: 0;
    max-width: 860px;
    height: 100%;
    margin: 0 auto;
    box-sizing: border-box;
    padding: 22px 14px 24px 20px;
    overflow: hidden;

    &__title {
      flex-shrink: 0;
      font-size: 24px;
      font-weight: 700;
      margin-bottom: 16px;
      color: var(--text-color);
      user-select: none;
    }

    &__spin {
      flex: 1;
      min-height: 0;
      width: 100%;
      overflow: hidden;

      :deep(.n-spin-container),
      :deep(.n-spin-content) {
        width: 100%;
        height: 100%;
        min-height: 0;
      }
    }

    &__scroll {
      height: 100%;

      :deep(.n-scrollbar-container) {
        height: 100%;
      }

      :deep(.n-scrollbar-content) {
        box-sizing: border-box;
      }

      :deep(.n-scrollbar-rail) {
        right: 0;
      }
    }

    &__empty {
      padding: 24px 0;
      font-size: 14px;
      color: var(--text-secondary-color);
      user-select: none;
      text-align: center;
    }

    &__cards {
      display: flex;
      flex-direction: column;
      gap: 12px;
      padding-right: 10px;
      padding-bottom: 4px;
      box-sizing: border-box;
    }
  }
</style>
