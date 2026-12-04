<script setup lang="ts">
// 櫃檯接單：單一搜尋框 → 結果按據點分組（同據點未結工單置頂）→ 選設備或補來電到既有工單 → 報修與派工。
// 全程可只用鍵盤：搜尋框內 ↑↓ 移動、Enter 選取（設備可複選）、Tab 跳到報修原話、Enter／Ctrl+Enter 送出。
import { computed, onMounted, ref, watch } from 'vue';
import type { Contact } from '../customers-api';
import {
  KIND_LABEL,
  STATUS_LABEL,
  addCall,
  createPendingSite,
  createWorkOrder,
  fetchSiteContacts,
  fetchTechnicians,
  searchIntake,
  type CallDraft,
  type EquipmentCard,
  type SiteResult,
  type Technician,
  type WorkOrderDraft,
  type WorkOrderSummary,
} from '../intake-api';
import EquipmentHistory from './EquipmentHistory.vue';
import WorkOrderForm from './WorkOrderForm.vue';

type Item =
  | { key: string; type: 'workOrder'; site: SiteResult; workOrder: WorkOrderSummary }
  | { key: string; type: 'equipment'; site: SiteResult; equipment: EquipmentCard }
  | { key: string; type: 'unknown'; site: SiteResult }
  | { key: string; type: 'newSite' };

const SEARCH_DELAY_MS = 150;

const searchInput = ref<HTMLInputElement | null>(null);
const form = ref<InstanceType<typeof WorkOrderForm> | null>(null);
const query = ref('');
const sites = ref<SiteResult[]>([]);
const searched = ref(false);
const active = ref(0);
const error = ref('');
const notice = ref('');
const busy = ref(false);
const technicians = ref<Technician[]>([]);
const contacts = ref<Contact[]>([]);

// 目前的選取：據點、複選的設備（可為零台）、或要補來電的既有工單。
const picked = ref<{ site: SiteResult; equipmentIds: string[]; attachTo: WorkOrderSummary | null } | null>(null);
const newSite = ref<{ name: string; address: string; phone: string } | null>(null);

const items = computed<Item[]>(() => {
  const list: Item[] = sites.value.flatMap((site) => [
    ...site.openWorkOrders.map((workOrder): Item => ({ key: `wo-${workOrder.id}`, type: 'workOrder', site, workOrder })),
    ...site.equipment.map((equipment): Item => ({ key: `eq-${equipment.id}`, type: 'equipment', site, equipment })),
    { key: `unknown-${site.id}`, type: 'unknown', site },
  ]);
  if (sites.value.length === 0 && searched.value) list.push({ key: 'new-site', type: 'newSite' });
  return list;
});
const activeKey = computed(() => items.value[active.value]?.key);
const indexOfKey = (key: string) => items.value.findIndex((item) => item.key === key);
const optionId = (key: string) => `intake-option-${key}`;

const focusedEquipment = computed(() => {
  const last = picked.value?.equipmentIds.at(-1);
  return picked.value?.site.equipment.find((e) => e.id === last) ?? null;
});

let searchTimer: ReturnType<typeof setTimeout> | undefined;
let searchSeq = 0;

watch(query, (value) => {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(() => void runSearch(value), SEARCH_DELAY_MS);
});

async function runSearch(value: string) {
  const seq = ++searchSeq;
  error.value = '';
  try {
    const result = value.trim() ? await searchIntake(value) : [];
    if (seq !== searchSeq) return;
    sites.value = result;
    searched.value = value.trim().length > 0;
    newSite.value = null;
    // 預設停在第一台設備（Enter 即選取），沒有設備就停在第一項。
    active.value = Math.max(0, items.value.findIndex((item) => item.type === 'equipment'));
  } catch (e) {
    if (seq === searchSeq) error.value = e instanceof Error ? e.message : String(e);
  }
}

async function choose(site: SiteResult) {
  if (picked.value?.site.id === site.id) return picked.value;
  picked.value = { site, equipmentIds: [], attachTo: null };
  contacts.value = await fetchSiteContacts(site.id);
  return picked.value;
}

async function activate(item: Item | undefined) {
  if (!item) return;
  notice.value = '';
  try {
    if (item.type === 'newSite') {
      newSite.value = { name: '', address: '', phone: '' };
      return;
    }
    const current = await choose(item.site);
    if (item.type === 'workOrder') {
      current.attachTo = item.workOrder;
      current.equipmentIds = [];
    } else if (item.type === 'unknown') {
      current.attachTo = null;
      current.equipmentIds = [];
    } else {
      current.attachTo = null;
      const at = current.equipmentIds.indexOf(item.equipment.id);
      if (at >= 0) current.equipmentIds.splice(at, 1);
      else current.equipmentIds.push(item.equipment.id);
    }
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

function onSearchKeydown(event: KeyboardEvent) {
  if (event.isComposing) return; // 中文輸入法選字中的方向鍵與 Enter 屬於輸入法
  const count = items.value.length;
  if (event.key === 'ArrowDown' && count > 0) {
    event.preventDefault();
    active.value = (active.value + 1) % count;
  } else if (event.key === 'ArrowUp' && count > 0) {
    event.preventDefault();
    active.value = (active.value - 1 + count) % count;
  } else if (event.key === 'Enter' && !event.ctrlKey) {
    event.preventDefault();
    void activate(items.value[active.value]);
  } else if (event.key === 'Escape') {
    picked.value = null;
    newSite.value = null;
  }
}

async function submitNewSite() {
  if (!newSite.value || busy.value) return;
  await run(async () => {
    const site = await createPendingSite(newSite.value!);
    sites.value = [site];
    newSite.value = null;
    await activate({ key: `unknown-${site.id}`, type: 'unknown', site });
  });
}

async function run(action: () => Promise<void>) {
  busy.value = true;
  error.value = '';
  try {
    await action();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  } finally {
    busy.value = false;
  }
}

function finish(message: string) {
  notice.value = message;
  picked.value = null;
  sites.value = [];
  searched.value = false;
  query.value = '';
  form.value?.reset();
  searchInput.value?.focus();
}

const technicianName = (id: string | null) => technicians.value.find((t) => t.id === id)?.name;

function create(draft: WorkOrderDraft) {
  const current = picked.value;
  if (!current) return;
  void run(async () => {
    const order = await createWorkOrder(current.site.id, current.equipmentIds, draft);
    const who = technicianName(draft.leadTechnicianId);
    finish(`已建立工單 #${order.number}（${who ? `已派工給 ${who}` : '待派工'}）`);
  });
}

function attach(draft: CallDraft) {
  const target = picked.value?.attachTo;
  if (!target) return;
  void run(async () => {
    await addCall(target.id, draft);
    finish(`已在工單 #${target.number} 補一筆來電紀錄`);
  });
}

const day = (iso: string) => new Date(iso).toLocaleDateString('zh-TW');

onMounted(async () => {
  searchInput.value?.focus();
  try {
    technicians.value = await fetchTechnicians();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
});
</script>

<template>
  <main class="intake">
    <section class="search">
      <input
        ref="searchInput"
        v-model="query"
        role="combobox"
        aria-label="搜尋"
        aria-controls="intake-results"
        :aria-activedescendant="activeKey ? optionId(activeKey) : undefined"
        placeholder="電話、店名、地址、設備別名或序號，例如「清水 冰箱」"
        autocomplete="off"
        @keydown="onSearchKeydown"
      />
      <p v-if="error" role="alert">{{ error }}</p>
      <p v-if="notice" role="status">{{ notice }}</p>

      <ul id="intake-results" role="listbox" aria-label="搜尋結果">
        <li v-for="site in sites" :key="site.id" role="presentation" class="site">
          <h2>
            {{ site.name }}
            <small>{{ site.address }}｜{{ site.phone ?? '無電話' }}｜{{ site.customer?.brandName ?? '客戶待確認' }}</small>
          </h2>
          <ul role="presentation">
            <li
              v-for="w in site.openWorkOrders"
              :id="optionId(`wo-${w.id}`)"
              :key="w.id"
              role="option"
              :aria-selected="activeKey === `wo-${w.id}`"
              :class="{ active: activeKey === `wo-${w.id}`, picked: picked?.attachTo?.id === w.id }"
              @click="active = indexOfKey(`wo-${w.id}`); activate(items[active])"
            >
              未結工單 #{{ w.number }}（{{ STATUS_LABEL[w.status] ?? w.status }}）：{{ w.reportedText }} ｜ 補來電到這張工單
              ｜ <RouterLink :to="{ name: 'quote', params: { id: w.id } }" @click.stop>報價</RouterLink>
            </li>
            <li
              v-for="e in site.equipment"
              :id="optionId(`eq-${e.id}`)"
              :key="e.id"
              role="option"
              :aria-selected="activeKey === `eq-${e.id}`"
              :class="{ active: activeKey === `eq-${e.id}`, picked: picked?.equipmentIds.includes(e.id) }"
              @click="active = indexOfKey(`eq-${e.id}`); activate(items[active])"
            >
              <b>{{ e.aliases.join('／') || e.categoryName }}</b>
              {{ e.location }}｜{{ e.categoryName }} {{ e.brand }} {{ e.model }}｜序號末四碼 {{ e.serialLast4 ?? '（無）' }}
              <span v-if="e.lastWorkOrder">｜最近 {{ day(e.lastWorkOrder.calledAt) }}：{{ e.lastWorkOrder.reportedText }}</span>
              <strong v-if="e.reworkHint">⚠ 近期修過，可能是回修</strong>
              <span v-if="picked?.equipmentIds.includes(e.id)">✓ 已選</span>
            </li>
            <li
              :id="optionId(`unknown-${site.id}`)"
              role="option"
              :aria-selected="activeKey === `unknown-${site.id}`"
              :class="{ active: activeKey === `unknown-${site.id}` }"
              @click="active = indexOfKey(`unknown-${site.id}`); activate(items[active])"
            >
              認不出設備，先接單
            </li>
          </ul>
        </li>
        <li
          v-if="items.some((i) => i.type === 'newSite')"
          :id="optionId('new-site')"
          role="option"
          :aria-selected="activeKey === 'new-site'"
          :class="{ active: activeKey === 'new-site' }"
          @click="active = indexOfKey('new-site'); activate(items[active])"
        >
          找不到。建立新據點（客戶待確認）
        </li>
      </ul>

      <form v-if="newSite" class="new-site" @submit.prevent="submitNewSite">
        <label>據點名稱<input v-model="newSite.name" name="siteName" required autocomplete="off" /></label>
        <label>地址<input v-model="newSite.address" name="siteAddress" required autocomplete="off" /></label>
        <label>電話<input v-model="newSite.phone" name="sitePhone" autocomplete="off" /></label>
        <button type="submit" :disabled="busy">建立據點</button>
      </form>
    </section>

    <section class="dispatch">
      <template v-if="picked">
        <h2>
          {{ picked.attachTo ? `補來電：工單 #${picked.attachTo.number}` : '新工單' }}　{{ picked.site.name }}
          <small v-if="!picked.attachTo">設備 {{ picked.equipmentIds.length }} 台{{ picked.equipmentIds.length === 0 ? '（先接單，設備待技師核對）' : '' }}</small>
        </h2>
        <WorkOrderForm ref="form" :mode="picked.attachTo ? 'attach' : 'create'" :contacts="contacts" :technicians="technicians" :busy="busy" @create="create" @attach="attach" />
      </template>
      <p v-else>在左側搜尋並選取設備（可複選）、補來電到既有工單，或選「認不出設備，先接單」。</p>
      <EquipmentHistory :equipment="focusedEquipment" />
    </section>
  </main>
</template>

<style scoped>
.intake {
  display: grid;
  grid-template-columns: 3fr 2fr;
  gap: 1.5rem;
  padding: 1rem;
}
.search input[role='combobox'] {
  width: 100%;
  font-size: 1.25rem;
  padding: 0.5rem;
}
ul {
  list-style: none;
  padding: 0;
}
[role='option'] {
  padding: 0.4rem 0.6rem;
  border: 1px solid transparent;
  cursor: pointer;
}
[role='option'].active {
  border-color: #2563eb;
  background: #eff6ff;
}
[role='option'].picked {
  background: #dcfce7;
}
.new-site {
  display: grid;
  gap: 0.5rem;
  max-width: 24rem;
}
</style>
