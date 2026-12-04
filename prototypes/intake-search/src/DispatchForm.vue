<script setup>
// 共用的最小派工表單：只為讓三個變體都能走到「完成派工」
import { ref } from 'vue'
import { session, dispatch } from './session.js'
import { technicians } from './data.js'
const props = defineProps({ allowUnknown: Boolean })
const words = ref(''); const tech = ref(technicians[0]); const slot = ref('今天 14:00–16:00')
function submit(mode) { dispatch({ mode, words: words.value, tech: tech.value, slot: slot.value }) }
</script>
<template>
  <div class="dispatch">
    <input v-model="words" placeholder="報修原話（例：冰箱又不冷了，裡面 12 度）" />
    <select v-model="tech"><option v-for="t in technicians" :key="t">{{ t }}</option></select>
    <input v-model="slot" />
    <button class="primary" :disabled="!session.site || !session.equipment.length" @click="submit('派工')">派工</button>
    <button v-if="allowUnknown" :disabled="!session.site" @click="submit('先接單，設備待技師核對')">認不出設備，先接單</button>
  </div>
</template>
