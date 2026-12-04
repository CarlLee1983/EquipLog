<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import { useRoute } from 'vue-router';
import { uploadPhoto } from '../equipment-api';
import { fetchPriceList, type PriceItem } from '../price-list-api';
import {
  KIND_LABEL,
  METHOD_LABEL,
  STATUS_LABEL,
  VersionConflictError,
  correctPart,
  fetchAuthorizers,
  fetchQuote,
  fetchVisitParts,
  printUrl,
  recordAuthorization,
  saveQuote,
  waiveSignature,
  type AuthorizationMethod,
  type Authorizer,
  type LineDraft,
  type Quote,
  type VisitPart,
} from '../quote-api';
import { identity } from '../session';

const workOrderId = String(useRoute().params.id);

const quote = ref<Quote | null>(null);
const priceList = ref<PriceItem[]>([]);
const authorizers = ref<Authorizer[]>([]);
const drafts = ref<LineDraft[]>([]);
const error = ref('');
const conflict = ref('');

const roles = computed(() => identity.value?.account.roles ?? []);
const canEdit = computed(() => roles.value.includes('owner') || roles.value.includes('counter'));
const canAuthorize = computed(() => canEdit.value || roles.value.includes('technician'));
// 技師只能記錄現場簽名（規格權限表）；伺服器端也會擋。
const methods = computed(() =>
  (Object.keys(METHOD_LABEL) as AuthorizationMethod[]).filter((m) => canEdit.value || m === 'on_site_signature'),
);
const isCurrent = computed(() => quote.value !== null && quote.value.version === quote.value.currentVersion);
const draftTotal = computed(() => drafts.value.reduce((sum, l) => sum + Math.round((Math.round(l.quantity * 100) * l.unitPrice) / 100), 0));

const pickedPrice = ref('');
const form = reactive({
  lineId: '',
  decision: 'approved' as 'approved' | 'declined',
  method: 'phone' as AuthorizationMethod,
  contactId: '',
  name: '',
  phone: '',
  role: '',
});
const evidence = ref<File | null>(null);

// 完工後（月結確認前）的修正：櫃檯更正用料數量，客戶沒簽收就記未簽收理由。
const parts = ref<VisitPart[]>([]);
const unsignedReason = ref('');
const correctQuantity = (part: VisitPart) =>
  run(async () => {
    await correctPart(part, part.quantity);
    parts.value = await fetchVisitParts(workOrderId);
  });
const waive = () =>
  run(async () => {
    await waiveSignature(workOrderId, unsignedReason.value);
    unsignedReason.value = '';
  });

const draftsOf = (q: Quote | null): LineDraft[] =>
  (q?.lines ?? []).map((l) => ({
    priceListItemId: l.priceListItemId,
    kind: l.kind,
    name: l.name,
    unit: l.unit ?? '',
    quantity: l.quantity,
    unitPrice: l.unitPrice,
  }));

async function load(version?: number) {
  quote.value = await fetchQuote(workOrderId, version);
  if (version === undefined) drafts.value = draftsOf(quote.value);
}

async function run(action: () => Promise<void>) {
  error.value = '';
  try {
    await action();
  } catch (e) {
    if (e instanceof VersionConflictError) conflict.value = `報價已被他人更新（目前是第 ${e.currentVersion} 版），請重新載入後再改`;
    else error.value = e instanceof Error ? e.message : String(e);
  }
}

function addFromPriceList() {
  const item = priceList.value.find((p) => p.id === pickedPrice.value);
  if (!item) return;
  drafts.value.push({ priceListItemId: item.id, kind: item.kind, name: item.name, unit: item.unit ?? '', quantity: 1, unitPrice: item.unitPrice });
  pickedPrice.value = '';
}

const addFree = () => drafts.value.push({ priceListItemId: null, kind: 'other', name: '', unit: '', quantity: 1, unitPrice: 0 });

const save = () =>
  run(async () => {
    quote.value = await saveQuote(workOrderId, quote.value?.currentVersion ?? null, drafts.value);
    drafts.value = draftsOf(quote.value);
    conflict.value = '';
  });

const reload = () =>
  run(async () => {
    conflict.value = '';
    await load();
  });

const authorize = () =>
  run(async () => {
    const authorizer = form.contactId
      ? { contactId: form.contactId }
      : { name: form.name, phone: form.phone || null, role: form.role || null };
    const evidenceFileId = evidence.value ? await uploadPhoto(evidence.value) : null;
    await recordAuthorization(workOrderId, { lineId: form.lineId, decision: form.decision, method: form.method, authorizer, evidenceFileId });
    form.lineId = '';
    evidence.value = null;
    await load(quote.value?.version);
  });

onMounted(() =>
  run(async () => {
    await load();
    const [list, people] = await Promise.all([
      canEdit.value ? fetchPriceList() : Promise.resolve([]),
      canAuthorize.value ? fetchAuthorizers(workOrderId) : Promise.resolve([]),
    ]);
    priceList.value = list;
    authorizers.value = people;
    if (canEdit.value) parts.value = await fetchVisitParts(workOrderId);
    form.method = methods.value[0]!;
  }),
);
</script>

<template>
  <main>
    <h2>報價</h2>
    <p v-if="error" role="alert">{{ error }}</p>
    <p v-if="conflict" role="alert">
      {{ conflict }} <button type="button" @click="reload">重新載入</button>
    </p>

    <p v-if="quote">
      目前第 {{ quote.currentVersion }} 版；檢視第
      <select :value="quote.version" @change="run(() => load(Number(($event.target as HTMLSelectElement).value)))">
        <option v-for="v in quote.versions" :key="v.version" :value="v.version">{{ v.version }}</option>
      </select>
      版
      <a :href="printUrl(workOrderId, quote.version)" target="_blank">列印 A4 報價單</a>
    </p>
    <p v-else>這張工單還沒有報價</p>

    <table v-if="quote">
      <thead><tr><th>項目</th><th>數量</th><th>單價</th><th>金額</th><th>授權</th><th></th></tr></thead>
      <tbody>
        <tr v-for="l in quote.lines" :key="l.id">
          <td>{{ KIND_LABEL[l.kind] }}　{{ l.name }}</td>
          <td>{{ l.quantity }} {{ l.unit }}</td>
          <td>{{ l.unitPrice }}</td>
          <td>{{ l.amount }}</td>
          <td :class="l.authorization">
            {{ STATUS_LABEL[l.authorization] }}
            <small v-if="l.authorizations.length">
              {{ l.authorizations.at(-1)!.authorizer.name }}／{{ METHOD_LABEL[l.authorizations.at(-1)!.method] }}
            </small>
          </td>
          <td><button v-if="canAuthorize" type="button" @click="form.lineId = l.id">記錄授權</button></td>
        </tr>
      </tbody>
      <tfoot><tr><td colspan="3">合計</td><td>{{ quote.total }}</td><td colspan="2"></td></tr></tfoot>
    </table>

    <form v-if="canAuthorize && form.lineId" @submit.prevent="authorize">
      <h3>記錄授權</h3>
      <select v-model="form.decision">
        <option value="approved">同意</option>
        <option value="declined">不同意</option>
      </select>
      <select v-model="form.method">
        <option v-for="m in methods" :key="m" :value="m">{{ METHOD_LABEL[m] }}</option>
      </select>
      <select v-model="form.contactId">
        <option value="">手打授權人</option>
        <option v-for="a in authorizers" :key="a.contactId" :value="a.contactId">
          {{ a.name }}（{{ a.source === 'site' ? '據點' : '客戶' }}{{ a.role ? '・' + a.role : '' }}）
        </option>
      </select>
      <template v-if="!form.contactId">
        <input v-model="form.name" placeholder="姓名" required />
        <input v-model="form.phone" placeholder="電話" />
        <input v-model="form.role" placeholder="角色" />
      </template>
      <label>憑證（截圖或照片） <input type="file" accept="image/*,application/pdf" @change="evidence = ($event.target as HTMLInputElement).files?.[0] ?? null" /></label>
      <button type="submit">送出</button>
      <button type="button" @click="form.lineId = ''">取消</button>
    </form>

    <section v-if="canEdit && parts.length">
      <h3>完工後修正（月結確認前）</h3>
      <p>更正用料數量會產生新的服務單版本；重新簽收，或客戶沒簽收就記下理由，計費明細才會更新。已列入確認後的月結單改用調整明細。</p>
      <div v-for="part in parts" :key="part.id">
        {{ part.name }}
        <input v-model.number="part.quantity" type="number" min="0.01" step="0.01" required />
        {{ part.unit }}
        <button type="button" @click="correctQuantity(part)">更正數量</button>
      </div>
      <form @submit.prevent="waive">
        <input v-model="unsignedReason" placeholder="客戶沒簽收的理由" required />
        <button type="submit">記未簽收理由</button>
      </form>
    </section>

    <section v-if="canEdit">
      <h3>{{ quote ? '改價或追加（存檔產生新版本）' : '建立報價' }}</h3>
      <p v-if="!isCurrent && quote">目前檢視的是舊版本，存檔會以最新版本為準：請先重新載入再改</p>
      <div v-for="(l, index) in drafts" :key="index">
        <span>{{ l.priceListItemId ? KIND_LABEL[l.kind!] : '' }}</span>
        <select v-if="!l.priceListItemId" v-model="l.kind">
          <option v-for="(label, kind) in KIND_LABEL" :key="kind" :value="kind">{{ label }}</option>
        </select>
        <input v-model="l.name" placeholder="名稱" required />
        <input v-model="l.unit" placeholder="單位" />
        <input v-model.number="l.quantity" type="number" min="0.01" step="0.01" required />
        <input v-model.number="l.unitPrice" type="number" min="0" step="1" required />
        <button type="button" @click="drafts.splice(index, 1)">移除</button>
      </div>
      <select v-model="pickedPrice" @change="addFromPriceList">
        <option value="">從價目表加入</option>
        <option v-for="p in priceList" :key="p.id" :value="p.id">{{ p.name }}（{{ p.unitPrice }}）</option>
      </select>
      <button type="button" @click="addFree">加一個其他項目</button>
      <p>合計：{{ draftTotal }}</p>
      <button type="button" :disabled="drafts.length === 0" @click="save">{{ quote ? '存成新版本' : '建立報價' }}</button>
    </section>
  </main>
</template>
