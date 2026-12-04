<script setup lang="ts">
import { reactive, ref } from 'vue';
import type { Equipment } from '../equipment-api';
import type { Entry } from '../offline/store';

defineProps<{
  equipment: Equipment[];
  equipmentLabel: (id: string) => string;
  /** 工時可記在哪些技師身上。 */
  crew: { accountId: string; name: string }[];
  me: string;
}>();
const emit = defineEmits<{ add: [entry: Entry, files: File[]] }>();

const entry = reactive({ equipmentId: '', observation: '', partName: '', quantity: 1, unit: '', laborAccountId: '', hours: 0.5 });
const photos = ref<File[]>([]);
const photoInput = ref<HTMLInputElement | null>(null);

function addInspection() {
  emit('add', { kind: 'inspection', equipmentId: entry.equipmentId, observation: entry.observation }, photos.value);
  entry.observation = '';
  photos.value = [];
  if (photoInput.value) photoInput.value.value = '';
}
const addPart = () =>
  emit('add', { kind: 'part', equipmentId: entry.equipmentId, name: entry.partName, quantity: entry.quantity, unit: entry.unit || null }, []);
const addLabor = (accountId: string) => emit('add', { kind: 'labor', equipmentId: entry.equipmentId, accountId: entry.laborAccountId || accountId, hours: entry.hours }, []);
</script>

<template>
  <fieldset>
    <legend>新增紀錄</legend>
    <select v-model="entry.equipmentId" required aria-label="設備">
      <option value="" disabled>選設備</option>
      <option v-for="e in equipment" :key="e.id" :value="e.id">{{ equipmentLabel(e.id) }}</option>
    </select>
    <form @submit.prevent="addInspection">
      <textarea v-model="entry.observation" placeholder="觀察" required></textarea>
      <input ref="photoInput" type="file" accept="image/*" capture="environment" multiple aria-label="照片" @change="photos = [...(($event.target as HTMLInputElement).files ?? [])]" />
      <button type="submit">記檢查</button>
    </form>
    <form @submit.prevent="addPart">
      <input v-model="entry.partName" placeholder="料件" required />
      <input v-model.number="entry.quantity" type="number" min="0.01" step="0.01" aria-label="數量" />
      <input v-model="entry.unit" placeholder="單位" />
      <button type="submit">記用料</button>
    </form>
    <form @submit.prevent="addLabor(me)">
      <select v-model="entry.laborAccountId" aria-label="工時算給">
        <option value="">自己</option>
        <option v-for="t in crew.filter((member) => member.accountId !== me)" :key="t.accountId" :value="t.accountId">{{ t.name }}</option>
      </select>
      <input v-model.number="entry.hours" type="number" min="0.5" max="24" step="0.5" aria-label="工時（小時）" />
      <button type="submit">記工時</button>
    </form>
  </fieldset>
</template>
