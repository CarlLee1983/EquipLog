<script setup>
// PROTOTYPE：三種接單搜尋畫面，以 ?variant=A|B|C 切換。問題：櫃檯只憑電話描述，哪種畫面能 60 秒內找到正確設備並派工？
import { ref } from 'vue'
import Switcher from './Switcher.vue'
import StatePanel from './StatePanel.vue'
import VariantA from './VariantA.vue'
import VariantB from './VariantB.vue'
import VariantC from './VariantC.vue'
import { reset } from './session.js'
const variants = [{ key: 'A', name: '一個搜尋框' }, { key: 'B', name: '三欄逐步縮小' }, { key: 'C', name: '照通話順序問答' }]
const current = ref(new URLSearchParams(location.search).get('variant') ?? 'A')
function change(k) { current.value = k; const u = new URL(location.href); u.searchParams.set('variant', k); history.replaceState(null, '', u); reset() }
</script>
<template>
  <header class="top">巡機簿 · 接單 <small>PROTOTYPE — 假資料，用完即丟</small></header>
  <main>
    <VariantA v-if="current === 'A'" />
    <VariantB v-else-if="current === 'B'" />
    <VariantC v-else />
  </main>
  <StatePanel />
  <Switcher :variants="variants" :current="current" @change="change" />
</template>
