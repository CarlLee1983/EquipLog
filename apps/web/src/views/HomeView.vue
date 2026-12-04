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
      <RouterLink :to="{ name: 'customers' }">客戶與據點</RouterLink>
    </nav>
  </main>
</template>
