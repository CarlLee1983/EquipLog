<script setup lang="ts">
import { ref } from 'vue';
import { useRouter } from 'vue-router';
import { signIn } from '../session';

const router = useRouter();
const email = ref('');
const password = ref('');
const error = ref('');
const busy = ref(false);

async function submit() {
  busy.value = true;
  error.value = '';
  try {
    if (await signIn(email.value, password.value)) await router.replace({ name: 'home' });
    else error.value = '帳號或密碼不正確';
  } catch {
    error.value = '登入失敗，請稍後再試';
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <main class="login">
    <h1>巡機簿</h1>
    <form @submit.prevent="submit">
      <label>電子郵件<input v-model="email" type="email" autocomplete="username" required /></label>
      <label>密碼<input v-model="password" type="password" autocomplete="current-password" required /></label>
      <p v-if="error" role="alert">{{ error }}</p>
      <button type="submit" :disabled="busy">登入</button>
    </form>
  </main>
</template>
