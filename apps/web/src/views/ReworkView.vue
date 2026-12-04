<script setup lang="ts">
import { computed, onMounted, ref } from 'vue';
import { STATUS_LABEL } from '../intake-api';
import { BILLING_KIND_LABEL } from '../billing-api';
import { identity } from '../session';
import {
  VERDICT_LABEL,
  fetchPendingRework,
  fetchReworkScreen,
  fetchReworkWindowDays,
  fetchWorkOrderOptions,
  judgeRework,
  markRework,
  saveReworkWindowDays,
  type PendingRework,
  type ReworkScreen,
  type ReworkVerdict,
  type WorkOrderOption,
} from '../rework-api';

const isOwner = computed(() => identity.value?.account.roles.includes('owner') ?? false);
const options = ref<WorkOrderOption[]>([]);
const pending = ref<PendingRework[]>([]);
const screen = ref<ReworkScreen | null>(null);
const windowDays = ref(90);
const markWorkOrderId = ref('');
const markOriginalId = ref('');
const verdict = ref<ReworkVerdict>('free');
const reason = ref('');
const waivedIds = ref<string[]>([]);
const message = ref('');
const error = ref('');

const completed = computed(() => options.value.filter((order) => order.status === 'completed'));

async function reload() {
  options.value = await fetchWorkOrderOptions();
  if (isOwner.value) [pending.value, windowDays.value] = await Promise.all([fetchPendingRework(), fetchReworkWindowDays()]);
}

async function run(action: () => Promise<void>, done = '') {
  error.value = '';
  message.value = '';
  try {
    await action();
    message.value = done;
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

const mark = () =>
  run(async () => {
    await markRework(markWorkOrderId.value, markOriginalId.value);
    await reload();
  }, '已標記為疑似回修');

const open = (workOrderId: string) =>
  run(async () => {
    screen.value = await fetchReworkScreen(workOrderId);
    verdict.value = screen.value.case.verdict ?? 'free';
    reason.value = screen.value.case.reason ?? '';
    waivedIds.value = screen.value.details.filter((detail) => detail.reworkWaived).map((detail) => detail.id);
  });

const submit = () =>
  run(async () => {
    const current = screen.value!;
    screen.value = await judgeRework(current.workOrder.id, {
      verdict: verdict.value,
      reason: reason.value,
      waivedDetailIds: verdict.value === 'partial' ? waivedIds.value : undefined,
    });
    await reload();
  }, '已判定');

const saveWindow = () => run(() => saveReworkWindowDays(windowDays.value), '已儲存回修提示天數');

onMounted(() => run(reload));
</script>

<template>
  <main>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="message" role="status">{{ message }}</p>

    <h2>標記疑似回修</h2>
    <form @submit.prevent="mark">
      <select v-model="markWorkOrderId" required>
        <option value="" disabled>疑似回修的工單</option>
        <option v-for="order in options" :key="order.id" :value="order.id">#{{ order.number }} {{ order.site.name }}（{{ STATUS_LABEL[order.status] ?? order.status }}）</option>
      </select>
      <select v-model="markOriginalId" required>
        <option value="" disabled>原工單（已完工）</option>
        <option v-for="order in completed" :key="order.id" :value="order.id">#{{ order.number }} {{ order.site.name }}</option>
      </select>
      <button type="submit">標記</button>
    </form>

    <template v-if="isOwner">
      <h2>回修提示天數</h2>
      <form @submit.prevent="saveWindow">
        <label>設備幾天內有完工工單就提示 <input v-model.number="windowDays" type="number" min="1" max="3650" required /></label>
        <button type="submit">儲存</button>
      </form>

      <h2>待判定回修</h2>
      <table>
        <thead><tr><th>工單</th><th>據點</th><th>狀態</th><th>原工單</th><th></th></tr></thead>
        <tbody>
          <tr v-for="item in pending" :key="item.workOrderId">
            <td>#{{ item.workOrderNumber }}</td>
            <td>{{ item.siteName }}</td>
            <td>{{ STATUS_LABEL[item.status] ?? item.status }}</td>
            <td>#{{ item.originalWorkOrderNumber }}</td>
            <td><button type="button" @click="open(item.workOrderId)">判定</button></td>
          </tr>
        </tbody>
      </table>

      <section v-if="screen">
        <h2>回修判定：工單 #{{ screen.workOrder.number }}（{{ screen.workOrder.siteName }}）</h2>
        <p v-if="screen.case.verdict">目前結論：{{ VERDICT_LABEL[screen.case.verdict] }}（{{ screen.case.reason }}）</p>
        <div style="display: flex; gap: 2rem">
          <section>
            <h3>原工單 #{{ screen.original.number }}</h3>
            <p v-for="visit in screen.original.visits" :key="visit.id">
              到場 {{ visit.startedAt.slice(0, 10) }}：{{ visit.parts.map((part) => `${part.name} × ${part.quantity}${part.unit ?? ''}`).join('、') || '無用料' }}
            </p>
            <table>
              <thead><tr><th>類型</th><th>項目</th><th>到場日</th><th>保固到期日</th></tr></thead>
              <tbody>
                <tr v-for="detail in screen.original.details" :key="detail.id">
                  <td>{{ BILLING_KIND_LABEL[detail.sourceKind] }}</td>
                  <td>{{ detail.description }}</td>
                  <td>{{ detail.serviceDate }}</td>
                  <td>{{ detail.warrantyExpiresOn ?? '無保固' }}</td>
                </tr>
              </tbody>
            </table>
          </section>
          <section>
            <h3>本工單 #{{ screen.workOrder.number }} 的計費明細</h3>
            <table>
              <thead><tr><th v-if="verdict === 'partial'">不收費</th><th>類型</th><th>項目</th><th>標準金額</th><th>應收</th></tr></thead>
              <tbody>
                <tr v-for="detail in screen.details" :key="detail.id">
                  <td v-if="verdict === 'partial'"><input v-model="waivedIds" type="checkbox" :value="detail.id" /></td>
                  <td>{{ BILLING_KIND_LABEL[detail.sourceKind] }}</td>
                  <td>{{ detail.description }}</td>
                  <td>{{ detail.standardAmount.toLocaleString() }}</td>
                  <td>{{ detail.reworkWaived ? '不收費（回修保固）' : detail.receivable.toLocaleString() }}</td>
                </tr>
              </tbody>
            </table>
          </section>
        </div>
        <form @submit.prevent="submit">
          <label v-for="(label, code) in VERDICT_LABEL" :key="code"><input v-model="verdict" type="radio" :value="code" /> {{ label }}</label>
          <input v-model="reason" placeholder="判定理由（必填）" required />
          <button type="submit">送出判定</button>
        </form>
      </section>
    </template>
  </main>
</template>
