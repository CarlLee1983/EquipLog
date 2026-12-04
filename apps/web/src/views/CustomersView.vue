<script setup lang="ts">
import { computed, onMounted, reactive, ref } from 'vue';
import {
  MONTH_END_BILLING_DAY,
  createCustomer,
  createSite,
  fetchCustomers,
  fetchSites,
  patchSite,
  setBillingDay,
  type Customer,
  type Site,
} from '../customers-api';
import { identity } from '../session';
import ContactList from './ContactList.vue';

const customers = ref<Customer[]>([]);
const sites = ref<Site[]>([]);
const error = ref('');

const roles = computed(() => identity.value?.account.roles ?? []);
const isOwner = computed(() => roles.value.includes('owner'));
const canEditParties = computed(() => isOwner.value || roles.value.includes('counter'));
const canSetBillingDay = computed(() => isOwner.value || roles.value.includes('reconciler'));

const customerDraft = reactive({ brandName: '', taxId: '', invoiceTitle: '', billingDay: '' });
const siteDraft = reactive({ name: '', address: '', phone: '', customerId: '' });

async function reload() {
  [customers.value, sites.value] = await Promise.all([fetchCustomers(), fetchSites()]);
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

const addCustomer = () =>
  run(async () => {
    await createCustomer({
      brandName: customerDraft.brandName,
      taxId: customerDraft.taxId || null,
      invoiceTitle: customerDraft.invoiceTitle || null,
      ...(canSetBillingDay.value && customerDraft.billingDay ? { billingDay: Number(customerDraft.billingDay) } : {}),
    });
    Object.assign(customerDraft, { brandName: '', taxId: '', invoiceTitle: '', billingDay: '' });
  });

const addSite = () =>
  run(async () => {
    await createSite({
      name: siteDraft.name,
      address: siteDraft.address,
      phone: siteDraft.phone || null,
      customerId: siteDraft.customerId || null,
    });
    Object.assign(siteDraft, { name: '', address: '', phone: '', customerId: '' });
  });

const moveSite = (site: Site, customerId: string) => run(() => patchSite(site.id, { customerId: customerId || null }));
const changeBillingDay = (customer: Customer, value: string) => run(() => setBillingDay(customer.id, Number(value)));

onMounted(() => run(async () => undefined));
</script>

<template>
  <main>
    <p v-if="error" role="alert">{{ error }}</p>

    <section>
      <h2>客戶</h2>
      <form v-if="canEditParties" @submit.prevent="addCustomer">
        <input v-model="customerDraft.brandName" placeholder="品牌名稱" required />
        <input v-model="customerDraft.taxId" placeholder="統編（8 碼）" />
        <input v-model="customerDraft.invoiceTitle" placeholder="發票抬頭" />
        <input v-if="canSetBillingDay" v-model="customerDraft.billingDay" type="number" min="1" max="31" placeholder="結帳日（預設月底）" />
        <button type="submit">新增客戶</button>
      </form>
      <article v-for="c in customers" :key="c.id">
        <h3>{{ c.brandName }}</h3>
        <p>統編 {{ c.taxId ?? '—' }}　發票抬頭 {{ c.invoiceTitle ?? '—' }}</p>
        <label>
          結帳日
          <input
            :value="c.billingDay"
            type="number"
            min="1"
            max="31"
            :disabled="!canSetBillingDay"
            @change="changeBillingDay(c, ($event.target as HTMLInputElement).value)"
          />
          <small v-if="c.billingDay === MONTH_END_BILLING_DAY">（月底）</small>
        </label>
        <ContactList parent="customers" :parent-id="c.id" :contacts="c.contacts" :can-edit="canEditParties" @changed="reload" />
      </article>
    </section>

    <section>
      <h2>據點</h2>
      <form v-if="canEditParties" @submit.prevent="addSite">
        <input v-model="siteDraft.name" placeholder="據點名稱" required />
        <input v-model="siteDraft.address" placeholder="地址" required />
        <input v-model="siteDraft.phone" placeholder="電話" />
        <select v-model="siteDraft.customerId">
          <option value="">客戶待確認</option>
          <option v-for="c in customers" :key="c.id" :value="c.id">{{ c.brandName }}</option>
        </select>
        <button type="submit">新增據點</button>
      </form>
      <article v-for="s in sites" :key="s.id">
        <h3>{{ s.name }}</h3>
        <p>{{ s.address }}　{{ s.phone }}</p>
        <label>
          客戶
          <select :value="s.customerId ?? ''" :disabled="!canEditParties" @change="moveSite(s, ($event.target as HTMLSelectElement).value)">
            <option value="">客戶待確認</option>
            <option v-for="c in customers" :key="c.id" :value="c.id">{{ c.brandName }}</option>
          </select>
        </label>
        <ContactList parent="sites" :parent-id="s.id" :contacts="s.contacts" :can-edit="canEditParties" @changed="reload" />
      </article>
    </section>
  </main>
</template>
