<script setup lang="ts">
// 接單表單：建立工單（報修原話、報修人、派工）或在既有工單上補一筆來電。
// 欄位順序即 Tab 順序：搜尋框之後依序是報修原話、報修人、主責技師……；Enter（輸入框內）或 Ctrl+Enter 送出。
import { computed, reactive, watch } from 'vue';
import type { Contact } from '../customers-api';
import { KIND_LABEL, type CallDraft, type PersonInput, type Technician, type WorkOrderDraft, type WorkOrderKind } from '../intake-api';

const props = defineProps<{
  mode: 'create' | 'attach';
  contacts: Contact[];
  technicians: Technician[];
  busy: boolean;
}>();
const emit = defineEmits<{ create: [draft: WorkOrderDraft]; attach: [draft: CallDraft] }>();

const form = reactive({
  kind: 'emergency' as WorkOrderKind,
  reportedText: '',
  reporterName: '',
  reporterPhone: '',
  leadTechnicianId: '',
  assistantTechnicianIds: [] as string[],
  impact: '',
  scheduledStart: '',
  scheduledEnd: '',
  siteContactName: '',
  siteContactPhone: '',
});

const byName = (name: string) => props.contacts.find((c) => c.name === name.trim());

// 名字對上聯絡人時自動帶入電話。
watch(
  () => form.reporterName,
  (name) => {
    const contact = byName(name);
    if (contact?.phone && !form.reporterPhone) form.reporterPhone = contact.phone;
  },
);
watch(
  () => form.siteContactName,
  (name) => {
    const contact = byName(name);
    if (contact?.phone && !form.siteContactPhone) form.siteContactPhone = contact.phone;
  },
);

function personOf(name: string, phone: string): PersonInput | null {
  if (!name.trim()) return null;
  const contact = byName(name);
  if (contact && (!phone.trim() || phone.trim() === contact.phone)) return { contactId: contact.id };
  return { name: name.trim(), phone: phone.trim() || null, role: contact?.role ?? null };
}

const canSubmit = computed(() => form.reportedText.trim().length > 0 && !props.busy);

function reset() {
  Object.assign(form, {
    kind: 'emergency',
    reportedText: '',
    reporterName: '',
    reporterPhone: '',
    leadTechnicianId: '',
    assistantTechnicianIds: [],
    impact: '',
    scheduledStart: '',
    scheduledEnd: '',
    siteContactName: '',
    siteContactPhone: '',
  });
}
defineExpose({ reset });

function submit(event?: KeyboardEvent) {
  if (event?.isComposing || !canSubmit.value) return;
  const reporter = personOf(form.reporterName, form.reporterPhone);
  if (props.mode === 'attach') return emit('attach', { content: form.reportedText.trim(), caller: reporter });
  emit('create', {
    kind: form.kind,
    reportedText: form.reportedText.trim(),
    reporter,
    siteContact: personOf(form.siteContactName, form.siteContactPhone),
    impact: form.impact.trim(),
    scheduledStart: form.scheduledStart || null,
    scheduledEnd: form.scheduledEnd || null,
    leadTechnicianId: form.leadTechnicianId || null,
    assistantTechnicianIds: form.leadTechnicianId ? form.assistantTechnicianIds : [],
  });
}
</script>

<template>
  <form class="work-order-form" @submit.prevent="submit()" @keydown.ctrl.enter.prevent="submit($event)">
    <label>{{ mode === 'attach' ? '這次來電的內容' : '報修原話' }}<input v-model="form.reportedText" name="reportedText" autocomplete="off" /></label>
    <label>{{ mode === 'attach' ? '來電者' : '報修人' }}<input v-model="form.reporterName" name="reporterName" list="intake-contacts" autocomplete="off" /></label>
    <label>電話<input v-model="form.reporterPhone" name="reporterPhone" autocomplete="off" /></label>
    <template v-if="mode === 'create'">
      <!-- 用單選與核取方塊而不用下拉選單：方向鍵／空白鍵在各平台行為一致，不會彈出原生選單。 -->
      <fieldset>
        <legend>主責技師</legend>
        <label><input v-model="form.leadTechnicianId" type="radio" name="leadTechnicianId" value="" />（先不派工）</label>
        <label v-for="t in technicians" :key="t.id">
          <input v-model="form.leadTechnicianId" type="radio" name="leadTechnicianId" :value="t.id" />{{ t.name }}
        </label>
      </fieldset>
      <fieldset v-if="form.leadTechnicianId">
        <legend>協助技師</legend>
        <label v-for="t in technicians.filter((x) => x.id !== form.leadTechnicianId)" :key="t.id">
          <input v-model="form.assistantTechnicianIds" type="checkbox" name="assistantTechnicianIds" :value="t.id" />{{ t.name }}
        </label>
      </fieldset>
      <label>
        類型
        <select v-model="form.kind" name="kind">
          <option v-for="(label, kind) in KIND_LABEL" :key="kind" :value="kind">{{ label }}</option>
        </select>
      </label>
      <label>影響範圍<input v-model="form.impact" name="impact" autocomplete="off" /></label>
      <label>約定時段（起）<input v-model="form.scheduledStart" name="scheduledStart" type="datetime-local" /></label>
      <label>約定時段（迄）<input v-model="form.scheduledEnd" name="scheduledEnd" type="datetime-local" /></label>
      <label>現場聯絡人<input v-model="form.siteContactName" name="siteContactName" list="intake-contacts" autocomplete="off" /></label>
      <label>現場聯絡人電話<input v-model="form.siteContactPhone" name="siteContactPhone" autocomplete="off" /></label>
    </template>
    <datalist id="intake-contacts">
      <option v-for="c in contacts" :key="c.id" :value="c.name">{{ [c.role, c.phone].filter(Boolean).join(' ') }}</option>
    </datalist>
    <button type="submit" :disabled="!canSubmit">{{ mode === 'attach' ? '補來電到這張工單' : form.leadTechnicianId ? '派工' : '建立工單（待派工）' }}</button>
    <small>Enter 或 Ctrl+Enter 送出</small>
  </form>
</template>

<style scoped>
.work-order-form {
  display: grid;
  gap: 0.5rem;
}
.work-order-form > label {
  display: grid;
  gap: 0.15rem;
}
</style>
