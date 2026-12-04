<script setup lang="ts">
import { computed, ref, watch } from 'vue';
import { deleteDraft, draftsVersion, listDrafts, type Draft } from '../offline/store';
import { resendNow, resendState, type ResendOutcome } from '../offline/sync';
import { identity } from '../session';

const drafts = ref<Draft[]>([]);
const stuck = computed(() => drafts.value.filter((draft) => draft.error !== null));

const OUTCOME_TEXT: Record<ResendOutcome, string> = {
  idle: '尚未重送',
  ok: '上次重送成功',
  offline: '連不上伺服器，恢復連線後會自動重送',
  unauthorized: '登入已失效，請重新登入（草稿會保留）',
  retry: '伺服器暫時無法處理，稍後會再重送',
};

async function reload() {
  const accountId = identity.value?.account.id;
  drafts.value = accountId ? await listDrafts(accountId) : [];
}
watch(draftsVersion, reload, { immediate: true });
</script>

<template>
  <section class="resend" aria-label="重送狀態">
    <p>
      本機草稿尚未送達：<strong data-testid="unsent-count">{{ drafts.length }}</strong> 筆　{{ OUTCOME_TEXT[resendState.outcome] }}
      <button type="button" :disabled="resendState.running" @click="resendNow">立即重送</button>
    </p>
    <p v-for="draft in stuck" :key="draft.id" role="alert">
      #{{ draft.workOrderNumber }} {{ draft.siteName }} 的草稿被伺服器拒絕（{{ draft.error }}）
      <button type="button" @click="deleteDraft(draft.id)">放棄這份草稿</button>
    </p>
  </section>
</template>
