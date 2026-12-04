<script setup lang="ts">
import { onMounted, ref } from 'vue';
import {
  BILLING_KIND_LABEL,
  PENDING_REASON_LABEL,
  STATEMENT_STATUS_LABEL,
  confirmStatement,
  createAdjustment,
  fetchPending,
  fetchStatement,
  fetchStatements,
  postStatement,
  runDraft,
  statementPdfUrl,
  type PendingItem,
  type Statement,
  type StatementSummary,
} from '../billing-api';
import { fetchCustomers, type Customer } from '../customers-api';

const customers = ref<Customer[]>([]);
const statements = ref<StatementSummary[]>([]);
const pending = ref<PendingItem[]>([]);
const current = ref<Statement | null>(null);
const error = ref('');
const customerId = ref('');
const thisMonth = new Date().toISOString().slice(0, 7);
const month = ref(thisMonth);

async function reload() {
  [statements.value, pending.value] = await Promise.all([fetchStatements(), fetchPending()]);
}

async function run(action: () => Promise<void>) {
  error.value = '';
  try {
    await action();
    await reload();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

const open = (id: string) => run(async () => void (current.value = await fetchStatement(id)));
const makeDraft = () => run(async () => void (current.value = await runDraft(customerId.value, month.value)));
// 調整明細：月結單確認後才發現的錯誤，連回原列、列入下一期。
const adjusting = ref<{ detailId: string; amount: number; reason: string } | null>(null);
const adjust = () =>
  run(async () => {
    const { detailId, amount, reason } = adjusting.value!;
    await createAdjustment(detailId, amount, reason);
    adjusting.value = null;
  });
const confirm = () => run(async () => void (current.value = await confirmStatement(current.value!.id, current.value!.contentHash)));
const post = () => run(async () => void (current.value = await postStatement(current.value!.id)));

onMounted(() =>
  run(async () => {
    customers.value = await fetchCustomers();
  }),
);
</script>

<template>
  <main>
    <p v-if="error" role="alert">{{ error }}</p>

    <h2>產生月結單草稿</h2>
    <form @submit.prevent="makeDraft">
      <select v-model="customerId" required>
        <option value="" disabled>選擇客戶</option>
        <option v-for="customer in customers" :key="customer.id" :value="customer.id">{{ customer.brandName }}</option>
      </select>
      <label>結帳月份 <input v-model="month" type="month" required /></label>
      <button type="submit">產生／重跑草稿</button>
    </form>

    <section v-if="current">
      <h2>月結單 #{{ current.number }}　{{ current.customer.brandName }}　{{ STATEMENT_STATUS_LABEL[current.status] }}</h2>
      <p>期間 {{ current.period.start }} ～ {{ current.period.end }}</p>
      <section v-for="site in current.sites" :key="site.siteId">
        <h3>{{ site.siteName }}（{{ site.siteAddress }}）</h3>
        <table>
          <thead><tr><th>工單</th><th>服務單</th><th>類型</th><th>項目</th><th>設備</th><th>到場日</th><th>標準金額</th><th>應收</th><th>備註</th></tr></thead>
          <tbody>
            <tr v-for="line in site.lines" :key="line.id">
              <td>#{{ line.workOrderNumber }}</td>
              <td>第 {{ line.sheetVersionNo }} 版</td>
              <td>{{ BILLING_KIND_LABEL[line.kind] }}</td>
              <td>{{ line.description }}</td>
              <td>{{ line.equipmentLabel }}</td>
              <td>{{ line.serviceDate }}</td>
              <td>{{ line.standardAmount.toLocaleString() }}</td>
              <td>{{ line.receivable.toLocaleString() }}</td>
              <td>
                {{ line.note }}
                <button v-if="current.status !== 'draft' && line.kind !== 'adjustment'" type="button" @click="adjusting = { detailId: line.id, amount: 0, reason: '' }">調整</button>
              </td>
            </tr>
          </tbody>
        </table>
        <p>據點小計 {{ site.subtotal.toLocaleString() }}</p>
      </section>
      <form v-if="adjusting" @submit.prevent="adjust">
        <input v-model.number="adjusting.amount" type="number" step="1" placeholder="調整金額（正或負）" required />
        <input v-model="adjusting.reason" placeholder="原因" required />
        <button type="submit">建立調整明細（列入下一期）</button>
        <button type="button" @click="adjusting = null">取消</button>
      </form>
      <p><strong>合計應收 {{ current.totalReceivable.toLocaleString() }} 元（含稅）</strong></p>
      <button v-if="current.status === 'draft'" type="button" @click="confirm">確認並凍結 PDF</button>
      <button v-if="current.status === 'confirmed'" type="button" @click="post">標為已入帳</button>
      <a :href="statementPdfUrl(current.id)" target="_blank">PDF</a>
    </section>

    <h2>月結單</h2>
    <table>
      <thead><tr><th>編號</th><th>客戶</th><th>期間</th><th>狀態</th><th>列數</th><th>應收</th><th></th></tr></thead>
      <tbody>
        <tr v-for="statement in statements" :key="statement.id">
          <td>#{{ statement.number }}</td>
          <td>{{ statement.customerBrandName }}</td>
          <td>{{ statement.periodStart }} ～ {{ statement.periodEnd }}</td>
          <td>{{ STATEMENT_STATUS_LABEL[statement.status] }}</td>
          <td>{{ statement.lineCount }}</td>
          <td>{{ statement.totalReceivable.toLocaleString() }}</td>
          <td><button type="button" @click="open(statement.id)">開啟</button></td>
        </tr>
      </tbody>
    </table>

    <h2>待處理清單（進不了月結的工單）</h2>
    <table>
      <thead><tr><th>工單</th><th>據點</th><th>客戶</th><th>原因</th><th>未授權項目</th></tr></thead>
      <tbody>
        <tr v-for="item in pending" :key="item.workOrderId">
          <td>#{{ item.workOrderNumber }}</td>
          <td>{{ item.siteName }}</td>
          <td>{{ item.customer?.brandName ?? '待確認' }}</td>
          <td>{{ item.reasons.map((reason) => PENDING_REASON_LABEL[reason]).join('、') }}</td>
          <td>{{ item.unauthorizedItems.map((unauthorized) => `${unauthorized.description} ${unauthorized.standardAmount.toLocaleString()}`).join('、') }}</td>
        </tr>
      </tbody>
    </table>
  </main>
</template>
