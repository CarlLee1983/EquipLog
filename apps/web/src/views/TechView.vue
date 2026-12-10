<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import { createEquipment, fetchCategories, uploadPhoto, type EquipmentCategory } from '../equipment-api';
import { KIND_LABEL, STATUS_LABEL } from '../intake-api';
import { cachedFetch } from '../offline/cached-fetch';
import { isInstalled, isNetworkError, requestPersistentStorage } from '../offline/local-data';
import { addStep, createDraft, deleteDraft, draftsVersion, listDrafts, type Draft, type Entry, type Step } from '../offline/store';
import { resendNow } from '../offline/sync';
import { fetchAssignments, fetchDetail, fetchHistory, type HistoryEntry, type TechWorkOrder, type TechWorkOrderDetail, type Visit } from '../tech-api';
import { identity } from '../session';
import EntryForms from './EntryForms.vue';
import EquipmentPhoto from './EquipmentPhoto.vue';
import MaintenanceTasksPanel from './MaintenanceTasksPanel.vue';
import ResendPanel from './ResendPanel.vue';
import ServiceSheetPanel from './ServiceSheetPanel.vue';

const assignments = ref<TechWorkOrder[]>([]);
const detail = ref<TechWorkOrderDetail | null>(null);
const categories = ref<EquipmentCategory[]>([]);
const history = ref<{ equipmentId: string; entries: HistoryEntry[] } | null>(null);
const drafts = ref<Draft[]>([]);
const error = ref('');
const installed = isInstalled();

const me = computed(() => identity.value?.account.id ?? '');
const time = (iso: string | null) => (iso ? new Date(iso).toLocaleString('zh-TW', { hour12: false }) : '');
const equipmentLabel = (id: string) => {
  const e = detail.value?.equipment.find((x) => x.id === id);
  return e ? [e.aliases[0], e.brand, e.model, e.location].filter(Boolean).join(' ') || e.id.slice(0, 8) : id.slice(0, 8);
};

const newEquipment = reactive({ categoryId: '', brand: '', model: '', serialNumber: '', location: '' });
const nameplate = ref<File | null>(null);

async function run(action: () => Promise<void>) {
  error.value = '';
  try {
    await action();
  } catch (e) {
    error.value = isNetworkError(e) ? '目前連不上伺服器，這個操作需要連線' : e instanceof Error ? e.message : String(e);
  }
}

const reloadDrafts = async () => {
  drafts.value = me.value ? await listDrafts(me.value) : [];
};
const draftsOfOpenOrder = computed(() => drafts.value.filter((d) => d.workOrderId === detail.value?.workOrder.id));
const draftCount = (workOrderId: string) => drafts.value.filter((d) => d.workOrderId === workOrderId).length;
// 已經掛在草稿上的到場（草稿還有步驟沒送完）改顯示在草稿裡，不重複列在已送達。
const deliveredVisits = computed(() => (detail.value?.visits ?? []).filter((v) => !drafts.value.some((d) => d.visitId === v.id)));
const hasEnd = (draft: Draft) => draft.steps.some((s) => s.body.kind === 'end');

function stepText({ body }: Step): string {
  switch (body.kind) {
    case 'visit':
      return `開始到場 ${time(body.startedAt)}`;
    case 'inspection':
      return `檢查 ${equipmentLabel(body.equipmentId)}：${body.observation}（${body.photoIds.length} 張照片）`;
    case 'part':
      return `用料 ${equipmentLabel(body.equipmentId)}：${body.name} × ${body.quantity}${body.unit ?? ''}`;
    case 'labor':
      return `工時 ${equipmentLabel(body.equipmentId)}：${body.hours} 小時`;
    case 'end':
      return `結束到場 ${time(body.endedAt)}`;
  }
}

const draftCrew = (draft: Draft) => {
  const visit = draft.steps.find((s) => s.body.kind === 'visit')?.body;
  const assistants = visit?.kind === 'visit' ? visit.assistantTechnicianIds : [];
  return [{ accountId: me.value, name: '自己' }, ...assistants.map((accountId, index) => ({ accountId, name: `協助技師 ${index + 1}` }))];
};

const reloadList = () => run(async () => void (assignments.value = await fetchAssignments()));
const refreshDetail = () => detail.value && run(async () => void (detail.value = await fetchDetail(detail.value!.workOrder.id)));
const open = (id: string) =>
  run(async () => {
    detail.value = await fetchDetail(id);
    history.value = null;
    categories.value = await cachedFetch('categories', fetchCategories);
  });

const workOrderRef = () => {
  const wo = detail.value!.workOrder;
  return { id: wo.id, number: wo.number, siteName: wo.site.name };
};

const begin = () =>
  run(async () => {
    const wo = detail.value!.workOrder;
    const assistantTechnicianIds = wo.assistantTechnicianIds.filter((id) => id !== me.value);
    await createDraft(me.value, workOrderRef(), { steps: [{ kind: 'visit', startedAt: new Date().toISOString(), assistantTechnicianIds }] });
    void resendNow();
  });

const addToDraft = (draft: Draft, entry: Entry, files: File[]) =>
  run(async () => {
    await addStep(draft.id, entry, files);
    void resendNow();
  });

/** 已送達的到場要補記：掛一份草稿在它上面，送出方式與新到場的草稿相同。 */
const addToVisit = (visit: Visit, entry: Entry, files: File[]) =>
  run(async () => {
    const existing = (await listDrafts(me.value)).find((d) => d.visitId === visit.id);
    const draft = existing ?? (await createDraft(me.value, workOrderRef(), { visitId: visit.id }));
    await addStep(draft.id, entry, files);
    void resendNow();
  });

const finish = (target: Draft | Visit) =>
  'steps' in target ? addToDraft(target, { kind: 'end', endedAt: new Date().toISOString() }, []) : addToVisit(target, { kind: 'end', endedAt: new Date().toISOString() }, []);

const showHistory = (equipmentId: string) =>
  run(async () => void (history.value = { equipmentId, entries: await fetchHistory(equipmentId) }));

const addEquipment = () => run(async () => {
  const photoFileId = nameplate.value ? await uploadPhoto(nameplate.value) : null;
  await createEquipment({ siteId: detail.value!.workOrder.siteId, ...newEquipment, photoFileId });
  Object.assign(newEquipment, { brand: '', model: '', serialNumber: '', location: '' });
  nameplate.value = null;
  await refreshDetail();
});

// 草稿每送達一步就重讀；送完的草稿消失、換成伺服器上的到場。
watch(draftsVersion, () => {
  void reloadDrafts();
  void refreshDetail();
});

onMounted(async () => {
  await reloadDrafts();
  await reloadList();
  void requestPersistentStorage();
});
</script>

<template>
  <main class="tech">
    <p v-if="!installed" role="note">
      還沒加到主畫面：草稿存在這支手機的瀏覽器裡，Safari 分頁 7 天沒操作可能被系統清除。請用「分享 → 加入主畫面」安裝後再使用，並盡快送出草稿。
    </p>
    <ResendPanel />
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
        <p v-if="draftCount(w.id) > 0">本機草稿 {{ draftCount(w.id) }} 筆尚未送達</p>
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
      <p><RouterLink :to="{ name: 'quote', params: { id: detail.workOrder.id } }">報價與授權</RouterLink></p>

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
        <h4>現場新增設備（需要連線）</h4>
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

      <MaintenanceTasksPanel v-if="detail.workOrder.kind === 'preventive'" :work-order-id="detail.workOrder.id" mode="tech" :equipment-label="equipmentLabel" />

      <ServiceSheetPanel :work-order-id="detail.workOrder.id" :status="detail.workOrder.status" @changed="refreshDetail" />

      <h3>到場紀錄</h3>
      <button type="button" @click="begin">開始到場</button>

      <article v-for="d in draftsOfOpenOrder" :key="d.id" class="draft" data-testid="draft">
        <h4>本機草稿（尚未送達）　{{ time(d.createdAt) }}</h4>
        <p v-if="d.error" role="alert">
          伺服器拒絕：{{ d.error }}
          <button type="button" @click="deleteDraft(d.id)">放棄這份草稿</button>
        </p>
        <ul>
          <li v-for="s in d.steps" :key="s.requestId">{{ stepText(s) }}　<em>{{ s.done ? '已送達' : '待送出' }}</em></li>
        </ul>
        <EntryForms v-if="!hasEnd(d)" :equipment="detail.equipment" :equipment-label="equipmentLabel" :crew="draftCrew(d)" :me="me" @add="(entry, files) => addToDraft(d, entry, files)" />
        <button v-if="!hasEnd(d)" type="button" @click="finish(d)">結束到場</button>
      </article>

      <article v-for="v in deliveredVisits" :key="v.id" data-testid="delivered-visit">
        <h4>{{ time(v.startedAt) }} – {{ v.endedAt ? time(v.endedAt) : '進行中' }}　<em>已送達</em></h4>
        <p>{{ v.technicians.map((t) => t.name + (t.role === 'lead' ? '（主責）' : '（協助）')).join('、') }}</p>
        <p v-for="i in v.inspections" :key="i.id">檢查 {{ equipmentLabel(i.equipmentId) }}：{{ i.observation }}（{{ i.photoFileIds.length }} 張照片）</p>
        <p v-for="p in v.parts" :key="p.id">用料 {{ equipmentLabel(p.equipmentId) }}：{{ p.name }} × {{ p.quantity }}{{ p.unit ?? '' }}</p>
        <p v-for="l in v.labor" :key="l.equipmentId + l.accountId">
          工時 {{ equipmentLabel(l.equipmentId) }}：{{ v.technicians.find((t) => t.accountId === l.accountId)?.name }} {{ l.hours }} 小時
        </p>
        <template v-if="!v.endedAt">
          <EntryForms :equipment="detail.equipment" :equipment-label="equipmentLabel" :crew="v.technicians" :me="me" @add="(entry, files) => addToVisit(v, entry, files)" />
          <button type="button" @click="finish(v)">結束到場</button>
        </template>
      </article>
    </section>
  </main>
</template>
