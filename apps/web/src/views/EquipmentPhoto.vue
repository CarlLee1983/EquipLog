<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { fetchFileUrl } from '../equipment-api';

const props = defineProps<{ fileId: string }>();
const url = ref('');

// 簽名網址短效，每次顯示時才向 API 取。
onMounted(async () => {
  url.value = await fetchFileUrl(props.fileId).catch(() => '');
});
</script>

<template>
  <img v-if="url" :src="url" alt="設備照片" width="120" />
</template>
