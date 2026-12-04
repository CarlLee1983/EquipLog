<script setup>
// PROTOTYPE 變體切換列：只在 dev 顯示；← → 切換（輸入框聚焦時不攔截）
import { onMounted, onUnmounted } from 'vue'
const props = defineProps({ variants: Array, current: String })
const emit = defineEmits(['change'])
const dev = import.meta.env.DEV
function go(step) { const keys = props.variants.map(v => v.key); const i = keys.indexOf(props.current); emit('change', keys[(i + step + keys.length) % keys.length]) }
function onKey(e) { const t = e.target; if (t.closest('input,textarea,select,[contenteditable]')) return; if (e.key === 'ArrowLeft') go(-1); if (e.key === 'ArrowRight') go(1) }
onMounted(() => addEventListener('keydown', onKey)); onUnmounted(() => removeEventListener('keydown', onKey))
</script>
<template>
  <div v-if="dev" class="switcher">
    <button @click="go(-1)">←</button>
    <span>{{ current }}（{{ variants.find(v => v.key === current)?.name }}）</span>
    <button @click="go(1)">→</button>
  </div>
</template>
