<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { isNetworkError } from '../offline/local-data';
import { listDrafts } from '../offline/store';
import { resendNow } from '../offline/sync';
import { identity, signOut } from '../session';

const router = useRouter();
const unsent = ref(0);
const message = ref('');

// 登出會清掉這支手機上的草稿：先試著送一輪，還有送不出去的就停下來問一次，確認才一併刪除。
async function leave(confirmed: boolean) {
  message.value = '';
  if (!confirmed) {
    await resendNow();
    unsent.value = identity.value ? (await listDrafts(identity.value.account.id)).length : 0;
    if (unsent.value > 0) return;
  }
  try {
    await signOut();
    unsent.value = 0;
    await router.replace({ name: 'login' });
  } catch (error) {
    if (!isNetworkError(error)) throw error;
    message.value = '目前連不上伺服器，需要連線才能登出（草稿與登入狀態都保留）';
  }
}
</script>

<template>
  <header v-if="identity">
    <strong>{{ identity.provider.name }}</strong>
    <span>{{ identity.account.name }}</span>
    <button v-if="unsent === 0" type="button" @click="leave(false)">登出</button>
    <template v-else>
      <span role="alert">還有 {{ unsent }} 筆草稿沒送達，登出會一併刪除。</span>
      <button type="button" @click="leave(true)">放棄草稿並登出</button>
      <button type="button" @click="unsent = 0">取消</button>
    </template>
    <span v-if="message" role="alert">{{ message }}</span>
  </header>
  <main>
    <nav>
      <RouterLink :to="{ name: 'intake' }">接單</RouterLink>
      <RouterLink :to="{ name: 'work-orders' }">工單狀態</RouterLink>
      <RouterLink :to="{ name: 'customers' }">客戶與據點</RouterLink>
      <RouterLink :to="{ name: 'equipment' }">設備</RouterLink>
      <RouterLink :to="{ name: 'contracts' }">合約</RouterLink>
      <RouterLink :to="{ name: 'maintenance' }">保養範本與排程</RouterLink>
      <RouterLink :to="{ name: 'price-list' }">價目表</RouterLink>
      <RouterLink :to="{ name: 'billing' }">月結單</RouterLink>
      <RouterLink :to="{ name: 'rework' }">疑似回修</RouterLink>
      <RouterLink :to="{ name: 'tech' }">技師（今日指派）</RouterLink>
    </nav>
  </main>
</template>
