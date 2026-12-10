<script setup lang="ts">
import { reactive, ref } from 'vue';
import { addContact, deleteContact, patchContact, type Contact } from '../customers-api';

const props = defineProps<{ parent: 'customers' | 'sites'; parentId: string; contacts: Contact[]; canEdit: boolean }>();
const emit = defineEmits<{ changed: [] }>();

const draft = reactive({ name: '', phone: '', role: '' });
const error = ref('');

async function run(action: () => Promise<void>) {
  error.value = '';
  try {
    await action();
    emit('changed');
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

const add = () =>
  run(async () => {
    await addContact(props.parent, props.parentId, { name: draft.name, phone: draft.phone, role: draft.role });
    Object.assign(draft, { name: '', phone: '', role: '' });
  });

const save = (c: Contact) =>
  run(() => patchContact(props.parent, props.parentId, c.id, { name: c.name, phone: c.phone ?? '', role: c.role ?? '' }));
</script>

<template>
  <div class="contacts">
    <strong>聯絡人</strong>
    <ul>
      <li v-for="c in contacts" :key="c.id">
        <template v-if="canEdit">
          <input v-model="c.name" placeholder="姓名" />
          <input v-model="c.phone" placeholder="電話" />
          <input v-model="c.role" placeholder="角色" />
          <button type="button" @click="save(c)">儲存</button>
          <button type="button" @click="run(() => deleteContact(parent, parentId, c.id))">刪除</button>
        </template>
        <template v-else>{{ c.name }} {{ c.phone }} {{ c.role }}</template>
      </li>
    </ul>
    <form v-if="canEdit" @submit.prevent="add">
      <input v-model="draft.name" placeholder="姓名" required />
      <input v-model="draft.phone" placeholder="電話" />
      <input v-model="draft.role" placeholder="角色" />
      <button type="submit">新增聯絡人</button>
    </form>
    <p v-if="error" role="alert">{{ error }}</p>
  </div>
</template>
