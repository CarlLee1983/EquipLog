<script setup>
// 變體 C：照通話順序問答。一次只問一題：哪家店 → 什麼設備 → 在店內哪裡，每答一題候選就縮小；隨時可「不確定，先接單」
import { ref, computed } from 'vue'
import { siteMatches, equipmentOf, openOf, customerOf } from './data.js'
import { session, pickSite, start } from './session.js'
import EquipmentCard from './EquipmentCard.vue'
import DispatchForm from './DispatchForm.vue'
const q = ref(''); const kind = ref(null); const loc = ref(null)
const kinds = computed(() => session.site ? [...new Set(equipmentOf(session.site.id).map(e => e.kind))] : [])
const byKind = computed(() => session.site ? equipmentOf(session.site.id).filter(e => !kind.value || e.kind === kind.value) : [])
const locs = computed(() => byKind.value.map(e => e.location))
const candidates = computed(() => byKind.value.filter(e => !loc.value || e.location === loc.value))
function chooseSite(s) { pickSite(s); kind.value = null; loc.value = null }
</script>
<template>
  <section class="vc">
    <div class="step" :class="{ done: session.site }">
      <h3>① 哪一家店？</h3>
      <template v-if="!session.site">
        <input class="big" v-model="q" @input="start" placeholder="來電號碼或店名" autofocus />
        <button v-for="s in siteMatches(q)" :key="s.id" class="choice" @click="chooseSite(s)">{{ s.name }}<small>{{ s.address }}｜{{ customerOf(s).name }}</small></button>
      </template>
      <p v-else>{{ session.site.name }} <button @click="session.site = null">改</button></p>
      <div v-if="session.site" v-for="w in openOf(session.site.id)" :key="w.id" class="open">先問：是不是 {{ w.id }} 那件（{{ w.summary }}）？ <button>是，掛過去</button></div>
    </div>
    <div v-if="session.site" class="step" :class="{ done: kind }">
      <h3>② 哪一種設備？</h3>
      <button v-for="k in kinds" :key="k" class="choice" :class="{ on: kind === k }" @click="kind = k; loc = null">{{ k }}</button>
    </div>
    <div v-if="kind && locs.length > 1" class="step">
      <h3>③ 在店裡哪個位置？</h3>
      <button v-for="l in locs" :key="l" class="choice" :class="{ on: loc === l }" @click="loc = l">{{ l }}</button>
    </div>
    <div v-if="kind" class="step">
      <h3>確認是這台（{{ candidates.length }} 台候選）</h3>
      <div class="grid"><EquipmentCard v-for="e in candidates" :key="e.id" :e="e" /></div>
    </div>
    <DispatchForm allow-unknown />
  </section>
</template>
