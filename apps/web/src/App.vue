<script setup lang="ts">
import { onBeforeUnmount, onMounted } from 'vue';
import { useRegisterSW } from 'virtual:pwa-register/vue';
import { startAutoResend } from './offline/sync';
import { ensureSessionLoaded } from './session';

// prompt 模式：有新版只提示，使用者確認才換版重載（填到一半的紀錄不會被重整掉）。
const { needRefresh, updateServiceWorker } = useRegisterSW();

let stopAutoResend = () => {};
onMounted(async () => {
  await ensureSessionLoaded();
  stopAutoResend = startAutoResend();
});
onBeforeUnmount(() => stopAutoResend());
</script>

<template>
  <aside v-if="needRefresh" role="status">
    有新版本可以使用。
    <button type="button" @click="updateServiceWorker()">立即更新</button>
    <button type="button" @click="needRefresh = false">稍後</button>
  </aside>
  <RouterView />
</template>
