<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { HOLD_REASON_LABEL, fetchSheets, freezeSheet, holdWorkOrder, pdfUrl, resumeWorkOrder, signSheet, type ServiceSheet } from '../service-sheet-api';
import { identity } from '../session';

const props = defineProps<{ workOrderId: string; status: string }>();
const emit = defineEmits<{ changed: [] }>();

const sheets = ref<ServiceSheet[]>([]);
const error = ref('');
const signer = reactive({ name: '', phone: '', role: '' });
const hold = reactive({ reason: 'waiting_parts', followUpOn: '', note: '' });

async function run(action: () => Promise<void>) {
  error.value = '';
  try {
    await action();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

const load = () => run(async () => void (sheets.value = await fetchSheets(props.workOrderId)));
const freeze = () => run(async () => {
  await freezeSheet(props.workOrderId);
  await load();
});
const sign = (sheet: ServiceSheet) => run(async () => {
  await signSheet(sheet, { name: signer.name, phone: signer.phone || null, role: signer.role || null });
  await load();
});
// 責任人預設是按暫停的人自己；櫃檯之後可在櫃檯頁接手。
const pause = () => run(async () => {
  await holdWorkOrder(props.workOrderId, {
    reason: hold.reason,
    responsibleId: identity.value!.account.id,
    followUpOn: hold.followUpOn,
    note: hold.note || null,
  });
  emit('changed');
});
const resume = () => run(async () => {
  await resumeWorkOrder(props.workOrderId);
  emit('changed');
});

onMounted(load);
</script>

<template>
  <section>
    <h3>服務單</h3>
    <p v-if="error" role="alert">{{ error }}</p>
    <button type="button" @click="freeze">產生服務單（凍結目前內容）</button>
    <article v-for="s in sheets" :key="s.id">
      <h4>第 {{ s.versionNo }} 版　{{ s.signed ? '已簽收：' + s.signed.signer.name : '未簽收' }}</h4>
      <a :href="pdfUrl(s.id)" target="_blank" rel="noopener">看 PDF</a>
      <form v-if="!s.signed" @submit.prevent="sign(s)">
        <input v-model="signer.name" placeholder="簽收人姓名" required />
        <input v-model="signer.role" placeholder="職稱" />
        <input v-model="signer.phone" placeholder="電話" />
        <button type="submit">簽收</button>
      </form>
    </article>

    <h3>工單暫停</h3>
    <form v-if="status === 'in_progress'" @submit.prevent="pause">
      <select v-model="hold.reason">
        <option v-for="(label, code) in HOLD_REASON_LABEL" :key="code" :value="code">{{ label }}</option>
      </select>
      <input v-model="hold.followUpOn" type="date" required />
      <input v-model="hold.note" placeholder="所需零件／備註" />
      <button type="submit">暫停工單</button>
    </form>
    <button v-else-if="status === 'on_hold'" type="button" @click="resume">恢復處理</button>
  </section>
</template>
