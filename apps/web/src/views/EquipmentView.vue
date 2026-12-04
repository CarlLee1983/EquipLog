<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import {
  createCategory,
  createEquipment,
  deleteCategory,
  fetchCategories,
  fetchEquipment,
  fetchLocations,
  mergeEquipment,
  moveEquipment,
  renameCategory,
  stickerUrl,
  uploadPhoto,
  type DuplicateWarning,
  type Equipment,
  type EquipmentCategory,
  type EquipmentLocation,
} from '../equipment-api';
import { fetchSites, type Site } from '../customers-api';
import { identity } from '../session';
import EquipmentPhoto from './EquipmentPhoto.vue';

const categories = ref<EquipmentCategory[]>([]);
const sites = ref<Site[]>([]);
const equipmentBySite = ref<Record<string, Equipment[]>>({});
const error = ref('');
const warnings = ref<DuplicateWarning[]>([]);

const roles = computed(() => identity.value?.account.roles ?? []);
const isOwner = computed(() => roles.value.includes('owner'));
const canEditEquipment = computed(() => isOwner.value || roles.value.includes('counter'));

const categoryDraft = ref('');
const draft = reactive({ siteId: '', categoryId: '', brand: '', model: '', serialNumber: '', aliases: '', location: '', warrantyExpiresOn: '' });
const photo = ref<File | null>(null);

const WARNING_TEXT: Record<DuplicateWarning['code'], string> = {
  duplicate_brand_model: '同據點已有相同品牌與型號的設備',
  duplicate_serial: '已有相同序號的設備',
};

async function reload() {
  [categories.value, sites.value] = await Promise.all([fetchCategories(), fetchSites()]);
  const lists = await Promise.all(sites.value.map((s) => fetchEquipment(s.id)));
  equipmentBySite.value = Object.fromEntries(sites.value.map((s, i) => [s.id, lists[i]!]));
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

const addCategory = () =>
  run(async () => {
    await createCategory(categoryDraft.value);
    categoryDraft.value = '';
  });

const rename = (c: EquipmentCategory) => run(() => renameCategory(c.id, c.name));
const remove = (c: EquipmentCategory) => run(() => deleteCategory(c.id));

const addEquipment = () =>
  run(async () => {
    const photoFileId = photo.value ? await uploadPhoto(photo.value) : null;
    warnings.value = await createEquipment({
      siteId: draft.siteId,
      categoryId: draft.categoryId,
      brand: draft.brand,
      model: draft.model,
      serialNumber: draft.serialNumber,
      aliases: draft.aliases.split(/[,，、\n]/).map((a) => a.trim()).filter(Boolean),
      location: draft.location,
      warrantyExpiresOn: draft.warrantyExpiresOn || null,
      photoFileId,
    });
    Object.assign(draft, { brand: '', model: '', serialNumber: '', aliases: '', location: '', warrantyExpiresOn: '' });
    photo.value = null;
  });

const moveTarget = reactive<Record<string, string>>({});
const mergeTarget = reactive<Record<string, string>>({});
const locations = ref<Record<string, EquipmentLocation[]>>({});

const relocate = (e: Equipment) =>
  run(async () => {
    await moveEquipment(e.id, moveTarget[e.id]!);
    delete moveTarget[e.id];
  });

const mergeInto = (e: Equipment) =>
  run(async () => {
    if (!window.confirm('合併後被合併的設備會消失，工單歷程併入這台。確定？')) return;
    await mergeEquipment(e.id, mergeTarget[e.id]!);
    delete mergeTarget[e.id];
  });

const showLocations = (e: Equipment) =>
  run(async () => {
    locations.value = { ...locations.value, [e.id]: await fetchLocations(e.id) };
  });

const allEquipment = computed(() => Object.values(equipmentBySite.value).flat());
const categoryName = (id: string) => categories.value.find((c) => c.id === id)?.name ?? '';

onMounted(() => run(async () => undefined));
</script>

<template>
  <main>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-for="w in warnings" :key="w.code" role="status">提醒：{{ WARNING_TEXT[w.code] }}（設備已建立）</p>

    <section>
      <h2>設備種類</h2>
      <form v-if="isOwner" @submit.prevent="addCategory">
        <input v-model="categoryDraft" placeholder="新種類名稱" required />
        <button type="submit">新增種類</button>
      </form>
      <ul>
        <li v-for="c in categories" :key="c.id">
          <template v-if="isOwner">
            <input v-model="c.name" />
            <button type="button" @click="rename(c)">改名</button>
            <button type="button" @click="remove(c)">刪除</button>
          </template>
          <span v-else>{{ c.name }}</span>
        </li>
      </ul>
    </section>

    <section v-if="canEditEquipment">
      <h2>新增設備</h2>
      <form @submit.prevent="addEquipment">
        <select v-model="draft.siteId" required>
          <option value="" disabled>據點</option>
          <option v-for="s in sites" :key="s.id" :value="s.id">{{ s.name }}</option>
        </select>
        <select v-model="draft.categoryId" required>
          <option value="" disabled>種類</option>
          <option v-for="c in categories" :key="c.id" :value="c.id">{{ c.name }}</option>
        </select>
        <input v-model="draft.brand" placeholder="品牌" />
        <input v-model="draft.model" placeholder="型號" />
        <input v-model="draft.serialNumber" placeholder="原廠序號" />
        <input v-model="draft.aliases" placeholder="別名（逗號分隔）" />
        <input v-model="draft.location" placeholder="店內位置" />
        <label>原廠保固到期日 <input v-model="draft.warrantyExpiresOn" type="date" /></label>
        <label>照片 <input type="file" accept="image/*" @change="photo = ($event.target as HTMLInputElement).files?.[0] ?? null" /></label>
        <button type="submit">新增設備</button>
      </form>
    </section>

    <section v-for="s in sites" :key="s.id">
      <h2>{{ s.name }}</h2>
      <article v-for="e in equipmentBySite[s.id] ?? []" :key="e.id">
        <EquipmentPhoto v-if="e.photoFileId" :file-id="e.photoFileId" />
        <h3>{{ categoryName(e.categoryId) }}　{{ e.brand }} {{ e.model }}</h3>
        <p>序號 {{ e.serialNumber ?? '—' }}　位置 {{ e.location ?? '—' }}　別名 {{ e.aliases.join('、') || '—' }}</p>
        <p>原廠保固到期 {{ e.warrantyExpiresOn ?? '—' }}　識別碼 {{ e.id }}</p>
        <a :href="stickerUrl(e.id)" target="_blank" rel="noopener">列印 QR 貼紙</a>
        <button type="button" @click="showLocations(e)">位置歷程</button>
        <ul v-if="locations[e.id]">
          <li v-for="(l, i) in locations[e.id]" :key="i">{{ l.siteName }}（{{ l.siteAddress }}）　{{ l.startedAt }} ～ {{ l.endedAt ?? '現在' }}</li>
        </ul>
        <form v-if="canEditEquipment" @submit.prevent="relocate(e)">
          <select v-model="moveTarget[e.id]" required>
            <option value="" disabled>搬到據點</option>
            <option v-for="target in sites.filter((x) => x.id !== e.siteId)" :key="target.id" :value="target.id">{{ target.name }}</option>
          </select>
          <button type="submit">搬店（清空店內位置）</button>
        </form>
        <form v-if="canEditEquipment" @submit.prevent="mergeInto(e)">
          <select v-model="mergeTarget[e.id]" required>
            <option value="" disabled>併入這台的重複設備</option>
            <option v-for="other in allEquipment.filter((x) => x.id !== e.id)" :key="other.id" :value="other.id">
              {{ categoryName(other.categoryId) }} {{ other.brand }} {{ other.model }}（{{ other.id.slice(0, 8) }}）
            </option>
          </select>
          <button type="submit">合併進這台</button>
        </form>
      </article>
    </section>
  </main>
</template>
