<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import {
  PRICE_KIND_LABEL,
  changePriceItem,
  createPriceItem,
  deletePriceItem,
  fetchPriceList,
  type PriceItem,
  type PriceItemKind,
} from '../price-list-api';
import { identity } from '../session';

const items = ref<PriceItem[]>([]);
const error = ref('');
const isOwner = computed(() => identity.value?.account.roles.includes('owner') ?? false);

const blank = () => ({ id: null as string | null, kind: 'part' as PriceItemKind, name: '', unit: '', unitPrice: 0, warrantyDays: null as number | null });
const draft = reactive(blank());

async function reload() {
  items.value = await fetchPriceList();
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

function edit(item: PriceItem) {
  Object.assign(draft, { id: item.id, kind: item.kind, name: item.name, unit: item.unit ?? '', unitPrice: item.unitPrice, warrantyDays: item.warrantyDays });
}

const save = () =>
  run(async () => {
    const fields = {
      kind: draft.kind,
      name: draft.name,
      unit: draft.unit || null,
      unitPrice: draft.unitPrice,
      warrantyDays: draft.kind === 'visit_fee' ? null : draft.warrantyDays,
    };
    await (draft.id ? changePriceItem(draft.id, fields) : createPriceItem(fields));
    Object.assign(draft, blank());
  });

onMounted(() => run(async () => undefined));
</script>

<template>
  <main>
    <p v-if="!isOwner" role="alert">價目表只有負責人能編輯</p>
    <p v-if="error" role="alert">{{ error }}</p>

    <form v-if="isOwner" @submit.prevent="save">
      <h2>{{ draft.id ? '修改項目' : '新增項目' }}</h2>
      <select v-model="draft.kind" :disabled="draft.id !== null">
        <option v-for="(label, kind) in PRICE_KIND_LABEL" :key="kind" :value="kind">{{ label }}</option>
      </select>
      <input v-model="draft.name" placeholder="名稱" required />
      <input v-model="draft.unit" placeholder="單位（個、小時、次）" />
      <label>單價（元） <input v-model.number="draft.unitPrice" type="number" min="0" step="1" required /></label>
      <label v-if="draft.kind !== 'visit_fee'">保固天數 <input v-model.number="draft.warrantyDays" type="number" min="0" step="1" /></label>
      <button type="submit">{{ draft.id ? '存檔' : '新增' }}</button>
      <button v-if="draft.id" type="button" @click="Object.assign(draft, blank())">取消修改</button>
    </form>

    <h2>價目表</h2>
    <table>
      <thead><tr><th>類型</th><th>名稱</th><th>單位</th><th>單價</th><th>保固天數</th><th></th></tr></thead>
      <tbody>
        <tr v-for="item in items" :key="item.id">
          <td>{{ PRICE_KIND_LABEL[item.kind] }}</td>
          <td>{{ item.name }}</td>
          <td>{{ item.unit }}</td>
          <td>{{ item.unitPrice }}</td>
          <td>{{ item.warrantyDays ?? '' }}</td>
          <td v-if="isOwner">
            <button type="button" @click="edit(item)">修改</button>
            <button type="button" @click="run(() => deletePriceItem(item.id))">刪除</button>
          </td>
        </tr>
      </tbody>
    </table>
  </main>
</template>
