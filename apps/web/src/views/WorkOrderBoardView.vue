<script setup lang="ts">
import { onMounted, ref } from 'vue';
import { STATUS_LABEL } from '../intake-api';
import { fetchTaskWarnings, type TaskWarning } from '../maintenance-api';
import MaintenanceTasksPanel from './MaintenanceTasksPanel.vue';
import {
  HOLD_REASON_LABEL,
  cancelWorkOrder,
  completeWorkOrder,
  fetchHolds,
  fetchOpenWorkOrders,
  fetchSheets,
  pdfUrl,
  type HeldWorkOrder,
  type OpenWorkOrder,
  type ServiceSheet,
} from '../service-sheet-api';

const holds = ref<HeldWorkOrder[]>([]);
const warnings = ref<TaskWarning[]>([]);
const checking = ref<string | null>(null);
const open = ref<OpenWorkOrder[]>([]);
const sheets = ref<{ workOrderId: string; items: ServiceSheet[] } | null>(null);
const reason = ref('');
const error = ref('');

async function run(action: () => Promise<void>) {
  error.value = '';
  try {
    await action();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

const load = () => run(async () => {
  [holds.value, open.value, warnings.value] = await Promise.all([fetchHolds(reason.value || null), fetchOpenWorkOrders(), fetchTaskWarnings()]);
});
const showSheets = (workOrderId: string) => run(async () => void (sheets.value = { workOrderId, items: await fetchSheets(workOrderId) }));

// 最後服務單沒簽收時，API 回 service_sheet_unsigned；此時請櫃檯輸入未簽收理由再送一次。
const complete = (id: string) => run(async () => {
  try {
    await completeWorkOrder(id, null);
  } catch (e) {
    if (!(e instanceof Error) || e.message !== 'service_sheet_unsigned') throw e;
    const unsignedReason = window.prompt('最後一版服務單尚未簽收，請輸入未簽收理由');
    if (!unsignedReason) throw e;
    await completeWorkOrder(id, unsignedReason);
  }
  await load();
});
const cancel = (id: string) => run(async () => {
  const text = window.prompt('取消原因');
  if (!text) return;
  await cancelWorkOrder(id, text);
  await load();
});

onMounted(load);
</script>

<template>
  <main>
    <h2>工單狀態</h2>
    <p v-if="error" role="alert">{{ error }}</p>

    <h3>定保警示（設備已離開合約）</h3>
    <p v-if="warnings.length === 0">沒有警示</p>
    <ul>
      <li v-for="w in warnings" :key="w.taskId" role="alert">
        #{{ w.workOrderNumber }} {{ w.siteName }}　到期 {{ w.dueOn }}　設備 {{ w.equipmentId.slice(0, 8) }} 已不在合約內
        <button type="button" @click="cancel(w.workOrderId)">取消這張工單</button>
      </li>
    </ul>

    <h3>待料／待回訪（依追蹤日）</h3>
    <select v-model="reason" @change="load">
      <option value="">全部</option>
      <option v-for="(label, code) in HOLD_REASON_LABEL" :key="code" :value="code">{{ label }}</option>
    </select>
    <p v-if="holds.length === 0">沒有暫停中的工單</p>
    <ul>
      <li v-for="w in holds" :key="w.id">
        {{ w.hold.followUpOn }}　#{{ w.number }} {{ w.site.name }}　{{ HOLD_REASON_LABEL[w.hold.reason] }}　責任人 {{ w.hold.responsibleName }}
        <span v-if="w.hold.note">（{{ w.hold.note }}）</span>
      </li>
    </ul>

    <h3>未結工單</h3>
    <article v-for="w in open" :key="w.id">
      #{{ w.number }} {{ w.site.name }}　{{ STATUS_LABEL[w.status] }}　{{ w.reportedText }}
      <button type="button" @click="showSheets(w.id)">服務單</button>
      <button v-if="w.kind === 'preventive'" type="button" @click="checking = checking === w.id ? null : w.id">定保檢查</button>
      <button v-if="w.status === 'in_progress'" type="button" @click="complete(w.id)">完工</button>
      <button type="button" @click="cancel(w.id)">取消</button>
      <MaintenanceTasksPanel v-if="checking === w.id" :work-order-id="w.id" mode="counter" @changed="load" />
      <ul v-if="sheets?.workOrderId === w.id">
        <li v-for="s in sheets.items" :key="s.id">
          第 {{ s.versionNo }} 版　{{ s.signed ? '已簽收' : '未簽收' }}　<a :href="pdfUrl(s.id)" target="_blank" rel="noopener">補印 PDF</a>
        </li>
      </ul>
    </article>
  </main>
</template>
