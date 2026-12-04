<script setup lang="ts">
import { useRouter } from 'vue-router';
import { identity, signOut } from '../session';

const router = useRouter();

async function leave() {
  await signOut();
  await router.replace({ name: 'login' });
}
</script>

<template>
  <header v-if="identity">
    <strong>{{ identity.provider.name }}</strong>
    <span>{{ identity.account.name }}</span>
    <button type="button" @click="leave">登出</button>
  </header>
  <main>
    <nav>
      <RouterLink :to="{ name: 'intake' }">接單</RouterLink>
      <RouterLink :to="{ name: 'work-orders' }">工單狀態</RouterLink>
      <RouterLink :to="{ name: 'customers' }">客戶與據點</RouterLink>
      <RouterLink :to="{ name: 'equipment' }">設備</RouterLink>
      <RouterLink :to="{ name: 'contracts' }">合約</RouterLink>
      <RouterLink :to="{ name: 'maintenance' }">保養範本與排程</RouterLink>
      <RouterLink :to="{ name: 'tech' }">技師（今日指派）</RouterLink>
    </nav>
  </main>
</template>
