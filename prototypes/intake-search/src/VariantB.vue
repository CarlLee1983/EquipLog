<script setup>
// 變體 B：三欄逐步縮小。左：據點清單（可篩選）；中：該據點設備照片牆；右：選定設備的履歷與派工
import { ref, computed } from 'vue'
import { sites, siteMatches, equipmentOf, historyOf, openOf, customerOf } from './data.js'
import { session, pickSite, start } from './session.js'
import EquipmentCard from './EquipmentCard.vue'
import DispatchForm from './DispatchForm.vue'
const q = ref('')
const list = computed(() => q.value ? siteMatches(q.value) : sites)
const focus = computed(() => session.equipment[session.equipment.length - 1])
</script>
<template>
  <section class="vb">
    <div class="col">
      <input v-model="q" @input="start" placeholder="篩選：電話／店名／地址" />
      <div v-for="s in list" :key="s.id" class="row" :class="{ on: session.site?.id === s.id }" @click="pickSite(s)">
        <b>{{ s.name }}</b><small>{{ s.phone }}</small><small>{{ customerOf(s).name }}</small>
        <span v-if="openOf(s.id).length" class="badge">未結 {{ openOf(s.id).length }}</span>
      </div>
    </div>
    <div class="col wide">
      <template v-if="session.site">
        <div v-for="w in openOf(session.site.id)" :key="w.id" class="open">未結工單 {{ w.id }}（{{ w.status }}）：{{ w.summary }} <button>掛到這張工單</button></div>
        <div class="grid"><EquipmentCard v-for="e in equipmentOf(session.site.id)" :key="e.id" :e="e" compact /></div>
      </template>
      <p v-else class="hint">← 先選據點</p>
    </div>
    <div class="col">
      <template v-if="focus">
        <h4>{{ focus.aliases[0] }}｜{{ focus.location }}</h4>
        <small>{{ focus.brand }} {{ focus.model }}｜序號 {{ focus.serial || '（無）' }}</small>
        <ol><li v-for="h in historyOf(focus.id)" :key="h.workOrder">{{ h.date }} {{ h.tech }}：{{ h.summary }}</li></ol>
      </template>
      <p v-else class="hint">選設備後顯示履歷</p>
      <DispatchForm allow-unknown />
    </div>
  </section>
</template>
