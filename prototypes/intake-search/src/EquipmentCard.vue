<script setup>
// 設備卡：照片色塊、別名、位置、序號末四碼、最近處置、回修提示——三個變體共用這個小元件
import { computed } from 'vue'
import { historyOf, reworkHint } from './data.js'
import { sites } from './data.js'
import { session, toggleEquipment, pickSite } from './session.js'
function onPick() { pickSite(sites.find(s => s.id === props.e.siteId)); toggleEquipment(props.e) }
const props = defineProps({ e: Object, compact: Boolean })
const last = computed(() => historyOf(props.e.id)[0])
const rework = computed(() => reworkHint(props.e.id))
const picked = computed(() => session.equipment.some(x => x.id === props.e.id))
</script>
<template>
  <button class="eq" :class="{ picked, compact }" @click.stop="onPick">
    <div class="photo" :style="{ background: e.color }">{{ e.kind }}</div>
    <div class="eqbody">
      <b>{{ e.aliases.join('／') }}</b>
      <div>{{ e.location }}</div>
      <small>{{ e.brand }} {{ e.model }}｜序號 {{ e.serial ? '…' + e.serial.slice(-4) : '（無）' }}</small>
      <div v-if="!compact && last" class="last">上次 {{ last.date }} {{ last.tech }}：{{ last.summary }}</div>
      <div v-if="rework" class="warn">⚠ 90 天內修過（{{ rework.date }}），可能是回修</div>
    </div>
  </button>
</template>
