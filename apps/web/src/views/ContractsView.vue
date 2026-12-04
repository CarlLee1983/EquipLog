<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from 'vue';
import {
  createContract,
  fetchContracts,
  fetchCoverage,
  renewContract,
  type Contract,
  type Coverage,
} from '../contracts-api';
import { fetchCustomers, fetchSites, type Customer, type Site } from '../customers-api';
import { fetchEquipment, type Equipment } from '../equipment-api';
import { identity } from '../session';

const contracts = ref<Contract[]>([]);
const customers = ref<Customer[]>([]);
const sites = ref<Site[]>([]);
const equipment = ref<Equipment[]>([]);
const error = ref('');

const isOwner = computed(() => identity.value?.account.roles.includes('owner') ?? false);

const draft = reactive({
  customerId: '',
  startOn: '',
  endOn: '',
  coversLabor: true,
  coversParts: false,
  coversVisitFee: true,
  equipmentIds: [] as string[],
});
const renewal = reactive({ contractId: '', startOn: '', endOn: '' });
const lookup = reactive({ equipmentId: '', date: '' });
const coverage = ref<Coverage | null | undefined>(undefined);

const customerSiteIds = computed(() => new Set(sites.value.filter((s) => s.customerId === draft.customerId).map((s) => s.id)));
const selectableEquipment = computed(() => equipment.value.filter((e) => customerSiteIds.value.has(e.siteId)));

const customerName = (id: string) => customers.value.find((c) => c.id === id)?.brandName ?? id;
const equipmentLabel = (id: string) => {
  const e = equipment.value.find((x) => x.id === id);
  return e ? `${e.brand ?? ''} ${e.model ?? ''}`.trim() || e.id : id;
};
const coverText = (c: Pick<Contract, 'coversLabor' | 'coversParts' | 'coversVisitFee'>) =>
  [c.coversLabor && '工資', c.coversParts && '料件', c.coversVisitFee && '到場費'].filter(Boolean).join('、') || '都不涵蓋';

async function reload() {
  [contracts.value, customers.value, sites.value] = await Promise.all([fetchContracts(), fetchCustomers(), fetchSites()]);
  equipment.value = (await Promise.all(sites.value.map((s) => fetchEquipment(s.id)))).flat();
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

watch(() => draft.customerId, () => (draft.equipmentIds = []));

const addContract = () => run(() => createContract({ ...draft }));
const renew = () => run(() => renewContract(renewal.contractId, { startOn: renewal.startOn, endOn: renewal.endOn }));
const search = () =>
  run(async () => {
    coverage.value = await fetchCoverage(lookup.equipmentId, lookup.date);
  });

onMounted(() => run(async () => undefined));
</script>

<template>
  <main>
    <p v-if="error" role="alert">{{ error }}</p>

    <section v-if="isOwner">
      <h2>新增合約</h2>
      <form @submit.prevent="addContract">
        <select v-model="draft.customerId" required>
          <option value="" disabled>客戶</option>
          <option v-for="c in customers" :key="c.id" :value="c.id">{{ c.brandName }}</option>
        </select>
        <label>開始日 <input v-model="draft.startOn" type="date" required /></label>
        <label>結束日 <input v-model="draft.endOn" type="date" required /></label>
        <label><input v-model="draft.coversLabor" type="checkbox" /> 涵蓋工資</label>
        <label><input v-model="draft.coversParts" type="checkbox" /> 涵蓋料件</label>
        <label><input v-model="draft.coversVisitFee" type="checkbox" /> 涵蓋到場費</label>
        <fieldset>
          <legend>設備清單（該客戶據點內的設備）</legend>
          <label v-for="e in selectableEquipment" :key="e.id">
            <input v-model="draft.equipmentIds" type="checkbox" :value="e.id" /> {{ equipmentLabel(e.id) }}
          </label>
        </fieldset>
        <button type="submit" :disabled="draft.equipmentIds.length === 0">建立合約</button>
      </form>

      <h2>續約</h2>
      <form @submit.prevent="renew">
        <select v-model="renewal.contractId" required>
          <option value="" disabled>要續約的合約</option>
          <option v-for="c in contracts" :key="c.id" :value="c.id">{{ customerName(c.customerId) }} {{ c.startOn }}～{{ c.endOn }}</option>
        </select>
        <label>新開始日 <input v-model="renewal.startOn" type="date" required /></label>
        <label>新結束日 <input v-model="renewal.endOn" type="date" required /></label>
        <button type="submit">續約（複製設備清單與條款）</button>
      </form>
    </section>

    <section>
      <h2>查詢設備在某日的涵蓋</h2>
      <form @submit.prevent="search">
        <select v-model="lookup.equipmentId" required>
          <option value="" disabled>設備</option>
          <option v-for="e in equipment" :key="e.id" :value="e.id">{{ equipmentLabel(e.id) }}</option>
        </select>
        <input v-model="lookup.date" type="date" required />
        <button type="submit">查詢</button>
      </form>
      <p v-if="coverage === null" role="status">當日沒有有效合約</p>
      <p v-else-if="coverage" role="status">
        {{ customerName(coverage.customerId) }} {{ coverage.startOn }}～{{ coverage.endOn }}：
        {{ coverText({ coversLabor: coverage.covers.labor, coversParts: coverage.covers.parts, coversVisitFee: coverage.covers.visitFee }) }}
      </p>
    </section>

    <section>
      <h2>合約</h2>
      <article v-for="c in contracts" :key="c.id">
        <h3>{{ customerName(c.customerId) }}　{{ c.startOn }}～{{ c.endOn }}</h3>
        <p>涵蓋：{{ coverText(c) }}<template v-if="c.renewedFromId">（續約）</template></p>
        <ul>
          <li v-for="m in c.equipment" :key="m.equipmentId">
            {{ equipmentLabel(m.equipmentId) }}<template v-if="m.movedOn">（{{ m.movedOn }} 起換到其他客戶，不再涵蓋）</template>
          </li>
        </ul>
      </article>
    </section>
  </main>
</template>
