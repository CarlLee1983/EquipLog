<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { createEquipment, fetchCategories, uploadPhoto, type EquipmentCategory } from '../equipment-api';
import { KIND_LABEL, STATUS_LABEL } from '../intake-api';
import {
  addInspection,
  addPart,
  endVisit,
  fetchAssignments,
  fetchDetail,
  fetchHistory,
  recordLabor,
  startVisit,
  type HistoryEntry,
  type TechWorkOrder,
  type TechWorkOrderDetail,
} from '../tech-api';
import { identity } from '../session';
import EquipmentPhoto from './EquipmentPhoto.vue';
import ServiceSheetPanel from './ServiceSheetPanel.vue';

const assignments = ref<TechWorkOrder[]>([]);
const detail = ref<TechWorkOrderDetail | null>(null);
const categories = ref<EquipmentCategory[]>([]);
const history = ref<{ equipmentId: string; entries: HistoryEntry[] } | null>(null);
const error = ref('');

const me = computed(() => identity.value?.account.id ?? '');
const time = (iso: string | null) => (iso ? new Date(iso).toLocaleString('zh-TW', { hour12: false }) : '');
const equipmentLabel = (id: string) => {
  const e = detail.value?.equipment.find((x) => x.id === id);
  return e ? [e.aliases[0], e.brand, e.model, e.location].filter(Boolean).join(' ') || e.id.slice(0, 8) : id.slice(0, 8);
};

const entry = reactive({ equipmentId: '', observation: '', partName: '', quantity: 1, unit: '', laborAccountId: '', hours: 0.5 });
const photos = ref<File[]>([]);
const newEquipment = reactive({ categoryId: '', brand: '', model: '', serialNumber: '', location: '' });
const nameplate = ref<File | null>(null);

async function run(action: () => Promise<void>) {
  error.value = '';
  try {
    await action();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

const reloadList = () => run(async () => void (assignments.value = await fetchAssignments()));
const open = (id: string) =>
  run(async () => {
    detail.value = await fetchDetail(id);
    history.value = null;
    categories.value = await fetchCategories();
  });
const refresh = () => detail.value && open(detail.value.workOrder.id);

const begin = () => run(async () => {
  const wo = detail.value!.workOrder;
  await startVisit(wo.id, wo.assistantTechnicianIds.filter((id) => id !== me.value));
  await refresh();
});
const finish = (visitId: string) => run(async () => {
  await endVisit(visitId);
  await refresh();
});
const showHistory = (equipmentId: string) =>
  run(async () => void (history.value = { equipmentId, entries: await fetchHistory(equipmentId) }));

const saveInspection = (visitId: string) => run(async () => {
  const photoFileIds = await Promise.all(photos.value.map((p) => uploadPhoto(p)));
  await addInspection(visitId, { equipmentId: entry.equipmentId, observation: entry.observation, photoFileIds });
  entry.observation = '';
  photos.value = [];
  await refresh();
});
const savePart = (visitId: string) => run(async () => {
  await addPart(visitId, { equipmentId: entry.equipmentId, name: entry.partName, quantity: entry.quantity, unit: entry.unit || null });
  entry.partName = '';
  await refresh();
});
const saveLabor = (visitId: string) => run(async () => {
  await recordLabor(visitId, { equipmentId: entry.equipmentId, accountId: entry.laborAccountId || me.value, hours: entry.hours });
  await refresh();
});
const addEquipment = () => run(async () => {
  const photoFileId = nameplate.value ? await uploadPhoto(nameplate.value) : null;
  await createEquipment({ siteId: detail.value!.workOrder.siteId, ...newEquipment, photoFileId });
  Object.assign(newEquipment, { brand: '', model: '', serialNumber: '', location: '' });
  nameplate.value = null;
  await refresh();
});

onMounted(reloadList);
</script>

<template>
  <main class="tech">
    <p v-if="error" role="alert">{{ error }}</p>

    <section v-if="!detail">
      <h2>今日指派</h2>
      <button type="button" @click="reloadList">重新整理</button>
      <p v-if="assignments.length === 0">今天沒有指派給你的工單</p>
      <article v-for="w in assignments" :key="w.id">
        <h3>#{{ w.number }} {{ KIND_LABEL[w.kind] }}　{{ STATUS_LABEL[w.status] }}</h3>
        <p>{{ w.site.name }}　{{ w.site.address }}</p>
        <p v-if="w.site.phone"><a :href="'tel:' + w.site.phone">{{ w.site.phone }}</a></p>
        <p>{{ w.reportedText }}</p>
        <p v-if="w.scheduledStart">約定：{{ time(w.scheduledStart) }}</p>
        <p>{{ w.leadTechnicianId === me ? '主責' : '協助' }}</p>
        <button type="button" @click="open(w.id)">開啟</button>
      </article>
    </section>

    <section v-else>
      <button type="button" @click="detail = null; reloadList()">回今日指派</button>
      <h2>#{{ detail.workOrder.number }} {{ detail.workOrder.site.name }}</h2>
      <p>{{ detail.workOrder.site.address }}</p>
      <p v-if="detail.workOrder.site.phone"><a :href="'tel:' + detail.workOrder.site.phone">{{ detail.workOrder.site.phone }}</a></p>
      <p v-if="detail.workOrder.reporter">報修人：{{ detail.workOrder.reporter.name }} {{ detail.workOrder.reporter.phone }}</p>
      <p v-if="detail.workOrder.siteContact">現場聯絡人：{{ detail.workOrder.siteContact.name }} {{ detail.workOrder.siteContact.phone }}</p>
      <p>報修原話：{{ detail.workOrder.reportedText }}</p>

      <h3>據點設備</h3>
      <ul>
        <li v-for="e in detail.equipment" :key="e.id">
          <EquipmentPhoto v-if="e.photoFileId" :file-id="e.photoFileId" />
          {{ equipmentLabel(e.id) }}
          <button type="button" @click="showHistory(e.id)">履歷</button>
        </li>
      </ul>
      <div v-if="history">
        <h4>{{ equipmentLabel(history.equipmentId) }} 履歷</h4>
        <p v-if="history.entries.length === 0">尚無到場紀錄</p>
        <article v-for="h in history.entries" :key="h.visit.id">
          <strong>#{{ h.workOrder.number }} {{ time(h.visit.startedAt) }}</strong>
          {{ h.visit.technicians.map((t) => t.name).join('、') }}
          <p v-for="i in h.inspections" :key="i.id">檢查：{{ i.observation }}</p>
          <p v-for="p in h.parts" :key="p.id">用料：{{ p.name }} × {{ p.quantity }}{{ p.unit ?? '' }}</p>
          <p v-for="l in h.labor" :key="l.accountId">工時：{{ l.hours }} 小時</p>
        </article>
      </div>

      <form @submit.prevent="addEquipment">
        <h4>現場新增設備</h4>
        <select v-model="newEquipment.categoryId" required>
          <option value="" disabled>種類</option>
          <option v-for="c in categories" :key="c.id" :value="c.id">{{ c.name }}</option>
        </select>
        <input v-model="newEquipment.brand" placeholder="品牌" />
        <input v-model="newEquipment.model" placeholder="型號" />
        <input v-model="newEquipment.serialNumber" placeholder="序號" />
        <input v-model="newEquipment.location" placeholder="店內位置" />
        <label>銘牌照片 <input type="file" accept="image/*" capture="environment" @change="nameplate = ($event.target as HTMLInputElement).files?.[0] ?? null" /></label>
        <button type="submit">新增設備</button>
      </form>

      <ServiceSheetPanel :work-order-id="detail.workOrder.id" :status="detail.workOrder.status" @changed="refresh" />

      <h3>到場紀錄</h3>
      <button type="button" @click="begin">開始到場</button>
      <article v-for="v in detail.visits" :key="v.id">
        <h4>{{ time(v.startedAt) }} – {{ v.endedAt ? time(v.endedAt) : '進行中' }}</h4>
        <p>{{ v.technicians.map((t) => t.name + (t.role === 'lead' ? '（主責）' : '（協助）')).join('、') }}</p>
        <p v-for="i in v.inspections" :key="i.id">檢查 {{ equipmentLabel(i.equipmentId) }}：{{ i.observation }}（{{ i.photoFileIds.length }} 張照片）</p>
        <p v-for="p in v.parts" :key="p.id">用料 {{ equipmentLabel(p.equipmentId) }}：{{ p.name }} × {{ p.quantity }}{{ p.unit ?? '' }}</p>
        <p v-for="l in v.labor" :key="l.equipmentId + l.accountId">
          工時 {{ equipmentLabel(l.equipmentId) }}：{{ v.technicians.find((t) => t.accountId === l.accountId)?.name }} {{ l.hours }} 小時
        </p>

        <fieldset>
          <legend>新增紀錄</legend>
          <select v-model="entry.equipmentId" required>
            <option value="" disabled>選設備</option>
            <option v-for="e in detail.equipment" :key="e.id" :value="e.id">{{ equipmentLabel(e.id) }}</option>
          </select>
          <form @submit.prevent="saveInspection(v.id)">
            <textarea v-model="entry.observation" placeholder="觀察" required></textarea>
            <input type="file" accept="image/*" capture="environment" multiple @change="photos = [...(($event.target as HTMLInputElement).files ?? [])]" />
            <button type="submit">記檢查</button>
          </form>
          <form @submit.prevent="savePart(v.id)">
            <input v-model="entry.partName" placeholder="料件" required />
            <input v-model.number="entry.quantity" type="number" min="0.01" step="0.01" />
            <input v-model="entry.unit" placeholder="單位" />
            <button type="submit">記用料</button>
          </form>
          <form @submit.prevent="saveLabor(v.id)">
            <select v-model="entry.laborAccountId">
              <option value="">自己</option>
              <option v-for="t in v.technicians" :key="t.accountId" :value="t.accountId">{{ t.name }}</option>
            </select>
            <input v-model.number="entry.hours" type="number" min="0.5" max="24" step="0.5" />
            <button type="submit">記工時</button>
          </form>
        </fieldset>
        <button v-if="!v.endedAt" type="button" @click="finish(v.id)">結束到場</button>
      </article>
    </section>
  </main>
</template>
