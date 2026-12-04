<script setup>
import { computed } from 'vue'
import { session, reset } from './session.js'
const elapsed = computed(() => session.startedAt ? Math.floor(((session.result ? session.startedAt + session.result.seconds * 1000 : session.now) - session.startedAt) / 1000) : 0)
</script>
<template>
  <aside class="state">
    <b>PROTOTYPE 狀態</b>
    <div :class="{ over: elapsed > 60 }">計時：{{ elapsed }} 秒 / 目標 60 秒</div>
    <div>據點：{{ session.site?.name ?? '—' }}</div>
    <div>設備：{{ session.equipment.map(e => e.aliases[0] + '(' + e.serial.slice(-4) + ')').join('、') || '—' }}</div>
    <div>改選次數：{{ session.wrongPicks }}</div>
    <div v-if="session.result">結果：{{ session.result.mode }}｜{{ session.result.tech }}｜{{ session.result.slot }}</div>
    <details><summary>操作紀錄</summary><div v-for="l in session.log" :key="l">{{ l }}</div></details>
    <button @click="reset">重來</button>
  </aside>
</template>
