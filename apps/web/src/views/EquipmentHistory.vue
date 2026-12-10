<script setup lang="ts">
// 選中設備的完整履歷（右側欄）：包含這台設備的工單，新的在前。
import { ref, watch } from 'vue';
import { KIND_LABEL, STATUS_LABEL, fetchEquipmentHistory, type EquipmentCard, type WorkOrderSummary } from '../intake-api';

const props = defineProps<{ equipment: EquipmentCard | null }>();

const history = ref<WorkOrderSummary[]>([]);
const error = ref('');

watch(
  () => props.equipment?.id,
  async (id) => {
    history.value = [];
    error.value = '';
    if (!id) return;
    try {
      const rows = await fetchEquipmentHistory(id);
      if (props.equipment?.id === id) history.value = rows;
    } catch (e) {
      error.value = e instanceof Error ? e.message : String(e);
    }
  },
  { immediate: true },
);

const day = (iso: string) => new Date(iso).toLocaleDateString('zh-TW');
</script>

<template>
  <aside aria-label="設備履歷">
    <p v-if="!equipment">選取設備後顯示履歷</p>
    <template v-else>
      <h3>{{ equipment.aliases[0] ?? equipment.categoryName }}｜{{ equipment.location ?? '位置未填' }}</h3>
      <p>{{ equipment.categoryName }} {{ equipment.brand }} {{ equipment.model }}｜序號末四碼 {{ equipment.serialLast4 ?? '（無）' }}</p>
      <p v-if="equipment.reworkHint" role="status">
        ⚠ 近期修過（{{ day(equipment.reworkHint.completedAt ?? equipment.reworkHint.calledAt) }} 完工，工單 #{{ equipment.reworkHint.number }}），可能是回修
      </p>
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-else-if="history.length === 0">這台設備還沒有工單紀錄</p>
      <ol v-else>
        <li v-for="w in history" :key="w.id">
          {{ day(w.calledAt) }} #{{ w.number }} {{ KIND_LABEL[w.kind] }}（{{ STATUS_LABEL[w.status] ?? w.status }}）：{{ w.reportedText }}
        </li>
      </ol>
    </template>
  </aside>
</template>
