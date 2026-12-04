<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { fetchContracts, type Contract } from '../contracts-api';
import { fetchCustomers, fetchSites, type Customer } from '../customers-api';
import { fetchEquipment, type Equipment } from '../equipment-api';
import {
  createSchedule,
  fetchDueDates,
  generateNow,
  type GenerationSummary,
  fetchSchedules,
  fetchTemplates,
  saveTemplate,
  type ItemType,
  type Schedule,
  type Template,
} from '../maintenance-api';
import { identity } from '../session';

interface ItemDraft {
  name: string;
  type: ItemType;
  required: boolean;
  unit: string;
  min: number | null;
  max: number | null;
}

const TYPE_LABELS: Record<ItemType, string> = { check: '勾選', number: '數值', text: '文字', photo: '照片' };

const templates = ref<Template[]>([]);
const schedules = ref<Schedule[]>([]);
const contracts = ref<Contract[]>([]);
const customers = ref<Customer[]>([]);
const equipment = ref<Equipment[]>([]);
const dueDates = reactive<Record<string, string[]>>({});
const error = ref('');
const generation = ref<GenerationSummary | null>(null);

const isOwner = computed(() => identity.value?.account.roles.includes('owner') ?? false);

const blankItem = (): ItemDraft => ({ name: '', type: 'check', required: true, unit: '', min: null, max: null });
const editor = reactive({ id: null as string | null, name: '', items: [blankItem()] });
const scheduleDraft = reactive({
  contractId: '',
  templateId: '',
  equipmentIds: [] as string[],
  intervalMonths: 3,
  startOn: '',
  endOn: '',
});

const selectedContract = computed(() => contracts.value.find((c) => c.id === scheduleDraft.contractId));
const customerName = (id: string) => customers.value.find((c) => c.id === id)?.brandName ?? id;
const templateName = (id: string) => templates.value.find((t) => t.id === id)?.name ?? id;
const equipmentLabel = (id: string) => {
  const e = equipment.value.find((x) => x.id === id);
  return e ? `${e.brand ?? ''} ${e.model ?? ''}`.trim() || e.id : id;
};
const contractLabel = (c: Contract) => `${customerName(c.customerId)} ${c.startOn}～${c.endOn}`;

async function reload() {
  const [sites] = await Promise.all([
    fetchSites(),
    fetchTemplates().then((v) => (templates.value = v)),
    fetchSchedules().then((v) => (schedules.value = v)),
    fetchContracts().then((v) => (contracts.value = v)),
    fetchCustomers().then((v) => (customers.value = v)),
  ]);
  equipment.value = (await Promise.all(sites.map((s) => fetchEquipment(s.id)))).flat();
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

function edit(template: Template) {
  editor.id = template.id;
  editor.name = template.name;
  editor.items = template.items.map((i) => ({ name: i.name, type: i.type, required: i.required, unit: i.unit ?? '', min: i.min ?? null, max: i.max ?? null }));
}

function resetEditor() {
  editor.id = null;
  editor.name = '';
  editor.items = [blankItem()];
}

const save = () =>
  run(async () => {
    const items = editor.items.map((i) =>
      i.type === 'number'
        ? { name: i.name, type: i.type, required: i.required, unit: i.unit, min: Number(i.min), max: Number(i.max) }
        : { name: i.name, type: i.type, required: i.required },
    );
    await saveTemplate(editor.id, { name: editor.name, items });
    resetEditor();
  });

const generate = () =>
  run(async () => {
    generation.value = await generateNow();
  });
const addSchedule = () => run(() => createSchedule({ ...scheduleDraft }));
const showDueDates = (id: string) =>
  run(async () => {
    dueDates[id] = await fetchDueDates(id);
  });

onMounted(() => run(async () => undefined));
</script>

<template>
  <main>
    <p v-if="!isOwner" role="alert">保養範本與排程只有負責人能使用</p>
    <p v-if="error" role="alert">{{ error }}</p>

    <template v-if="isOwner">
      <section>
        <h2>每日定保產生</h2>
        <p>系統每天為未來 14 天內到期的項目建立定保任務（定時作業見 DEVELOPMENT.md）；這裡可以立即執行一次，重跑不會重複產生。</p>
        <button type="button" @click="generate">立即產生定保任務</button>
        <p v-if="generation" role="status">
          {{ generation.today }}～{{ generation.through }}：新增 {{ generation.tasksCreated }} 個任務、{{ generation.workOrders.length }} 張定保工單，
          因設備已不在合約內略過 {{ generation.skippedUncovered }} 筆
        </p>
      </section>
      <section>
        <h2>{{ editor.id ? '修改範本（存檔會產生新版本）' : '新增範本' }}</h2>
        <form @submit.prevent="save">
          <label>名稱 <input v-model="editor.name" required /></label>
          <fieldset v-for="(item, index) in editor.items" :key="index">
            <legend>項目 {{ index + 1 }}</legend>
            <input v-model="item.name" placeholder="項目名稱" required />
            <select v-model="item.type">
              <option v-for="(label, type) in TYPE_LABELS" :key="type" :value="type">{{ label }}</option>
            </select>
            <label><input v-model="item.required" type="checkbox" /> 必填</label>
            <template v-if="item.type === 'number'">
              <input v-model="item.unit" placeholder="單位" required />
              <input v-model.number="item.min" type="number" step="any" placeholder="下限" required />
              <input v-model.number="item.max" type="number" step="any" placeholder="上限" required />
            </template>
            <button type="button" :disabled="editor.items.length === 1" @click="editor.items.splice(index, 1)">移除</button>
          </fieldset>
          <button type="button" @click="editor.items.push(blankItem())">加一個項目</button>
          <button type="submit">{{ editor.id ? '存成新版本' : '建立範本' }}</button>
          <button v-if="editor.id" type="button" @click="resetEditor">取消修改</button>
        </form>

        <h2>範本</h2>
        <article v-for="t in templates" :key="t.id">
          <h3>{{ t.name }}（第 {{ t.version }} 版）</h3>
          <ul>
            <li v-for="(i, index) in t.items" :key="index">
              {{ i.name }}：{{ TYPE_LABELS[i.type] }}<template v-if="i.type === 'number'">（{{ i.min }}～{{ i.max }} {{ i.unit }}）</template
              ><template v-if="i.required">，必填</template>
            </li>
          </ul>
          <button type="button" @click="edit(t)">修改</button>
        </article>
      </section>

      <section>
        <h2>新增排程</h2>
        <form @submit.prevent="addSchedule">
          <select v-model="scheduleDraft.contractId" required @change="scheduleDraft.equipmentIds = []">
            <option value="" disabled>合約</option>
            <option v-for="c in contracts" :key="c.id" :value="c.id">{{ contractLabel(c) }}</option>
          </select>
          <select v-model="scheduleDraft.templateId" required>
            <option value="" disabled>保養範本</option>
            <option v-for="t in templates" :key="t.id" :value="t.id">{{ t.name }}</option>
          </select>
          <label>每 <input v-model.number="scheduleDraft.intervalMonths" type="number" min="1" max="120" required /> 個月</label>
          <label>起始日 <input v-model="scheduleDraft.startOn" type="date" :min="selectedContract?.startOn" :max="selectedContract?.endOn" required /></label>
          <label>結束日 <input v-model="scheduleDraft.endOn" type="date" :min="selectedContract?.startOn" :max="selectedContract?.endOn" required /></label>
          <fieldset>
            <legend>設備（該合約內的設備）</legend>
            <label v-for="m in selectedContract?.equipment ?? []" :key="m.equipmentId">
              <input v-model="scheduleDraft.equipmentIds" type="checkbox" :value="m.equipmentId" /> {{ equipmentLabel(m.equipmentId) }}
            </label>
          </fieldset>
          <button type="submit" :disabled="scheduleDraft.equipmentIds.length === 0">建立排程</button>
        </form>

        <h2>排程</h2>
        <article v-for="s in schedules" :key="s.id">
          <h3>{{ templateName(s.templateId) }}：每 {{ s.intervalMonths }} 個月，{{ s.startOn }}～{{ s.endOn }}</h3>
          <p>{{ s.equipmentIds.map(equipmentLabel).join('、') }}</p>
          <button type="button" @click="showDueDates(s.id)">列出未來的到期日</button>
          <p v-if="dueDates[s.id]" role="status">{{ dueDates[s.id]!.join('、') || '沒有未來的到期日' }}</p>
        </article>
      </section>
    </template>
  </main>
</template>
