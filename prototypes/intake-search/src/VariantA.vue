<script setup>
// 變體 A：一個搜尋框。電話、店名、地址、別名、序號都打在同一格，結果直接攤開成「據點 → 設備」
import { ref, computed } from 'vue'
import { siteMatches, equipmentOf, equipmentText, openOf, customerOf } from './data.js'
import { session, pickSite, start } from './session.js'
import EquipmentCard from './EquipmentCard.vue'
import DispatchForm from './DispatchForm.vue'
const q = ref('')
const results = computed(() => siteMatches(q.value))
const words = computed(() => q.value.toLowerCase().split(/\s+/).filter(Boolean))
const eqFor = (s) => { const all = equipmentOf(s.id); const hit = all.filter(e => words.value.some(w => equipmentText(e).includes(w))); return hit.length ? hit.concat(all.filter(e => !hit.includes(e))) : all }
</script>
<template>
  <section class="va">
    <input class="big" v-model="q" @input="start" placeholder="電話、店名、地址、設備別名或序號，例如「清水 冰箱」" autofocus />
    <div v-if="q && !results.length" class="empty">找不到。<button>建立新據點（客戶待確認）</button></div>
    <div v-for="s in results" :key="s.id" class="site" :class="{ on: session.site?.id === s.id }">
      <div class="sitehead" @click="pickSite(s)">
        <b>{{ s.name }}</b> <small>{{ s.address }}｜{{ s.phone }}｜{{ customerOf(s).name }}</small>
      </div>
      <div v-for="w in openOf(s.id)" :key="w.id" class="open">未結工單 {{ w.id }}（{{ w.status }}）：{{ w.summary }} <button>掛到這張工單</button></div>
      <div class="grid" @click="pickSite(s)">
        <EquipmentCard v-for="e in eqFor(s)" :key="e.id" :e="e" />
      </div>
    </div>
    <DispatchForm allow-unknown />
  </section>
</template>
