<script setup lang="ts">
import { onMounted, reactive, ref } from 'vue';
import { uploadPhoto } from '../equipment-api';
import { fetchTasks, openEmergency, saveResults, type MaintenanceTask, type TaskItem } from '../maintenance-api';

// tech：被指派的技師逐項填寫（數值超出範圍由伺服器標異常）；counter：櫃檯唯讀，異常可另開急修工單。
const props = defineProps<{ workOrderId: string; mode: 'tech' | 'counter'; equipmentLabel?: (id: string) => string }>();
const emit = defineEmits<{ changed: [] }>();

const tasks = ref<MaintenanceTask[]>([]);
const entered = reactive<Record<string, Record<number, unknown>>>({});
const error = ref('');

const label = (id: string) => props.equipmentLabel?.(id) ?? id.slice(0, 8);
const unitOf = (item: TaskItem) => (item.unit ? ` ${item.unit}` : '');
const shown = (item: TaskItem): string => {
  const value = item.result?.value;
  if (value === undefined) return '尚未填寫';
  if (item.type === 'check') return value ? '已檢查' : '未通過';
  if (item.type === 'photo') return `${(value as string[]).length} 張照片`;
  return `${value}${item.type === 'number' ? unitOf(item) : ''}`;
};

async function run(action: () => Promise<void>) {
  error.value = '';
  try {
    await action();
  } catch (e) {
    error.value = e instanceof Error ? e.message : String(e);
  }
}

const load = () => run(async () => void (tasks.value = await fetchTasks(props.workOrderId)));

const set = (taskId: string, index: number, value: unknown) => {
  entered[taskId] = { ...entered[taskId], [index]: value };
};

const pickPhoto = (taskId: string, index: number, event: Event) =>
  run(async () => {
    const file = (event.target as HTMLInputElement).files?.[0];
    if (file) set(taskId, index, [await uploadPhoto(file)]);
  });

const save = (task: MaintenanceTask) =>
  run(async () => {
    const results = Object.entries(entered[task.id] ?? {}).map(([index, value]) => ({ index: Number(index), value }));
    if (results.length === 0) return;
    await saveResults(task.id, results);
    delete entered[task.id];
    await load();
    emit('changed');
  });

const emergency = (task: MaintenanceTask) =>
  run(async () => {
    await openEmergency(task.id);
    await load();
  });

onMounted(load);
</script>

<template>
  <section v-if="tasks.length > 0">
    <h3>定保檢查</h3>
    <p v-if="error" role="alert">{{ error }}</p>
    <article v-for="task in tasks" :key="task.id">
      <h4>{{ label(task.equipmentId) }}　到期 {{ task.dueOn }}　{{ task.template.name }} v{{ task.template.version }}</h4>
      <p v-if="task.warning" role="alert">警示：這台設備在到期日已不在合約內，請決定是否取消這張工單</p>
      <p v-if="task.abnormal" role="alert">有異常項目</p>
      <ul>
        <li v-for="item in task.items" :key="item.index">
          {{ item.name }}{{ item.required ? '（必填）' : '' }}
          <template v-if="item.type === 'number'">（合理範圍 {{ item.min }}～{{ item.max }}{{ unitOf(item) }}）</template>
          ：<span :class="{ abnormal: item.result?.abnormal }">{{ shown(item) }}{{ item.result?.abnormal ? '　異常' : '' }}</span>
          <template v-if="mode === 'tech'">
            <input v-if="item.type === 'check'" type="checkbox" :checked="Boolean(entered[task.id]?.[item.index] ?? item.result?.value)" @change="set(task.id, item.index, ($event.target as HTMLInputElement).checked)" />
            <input v-else-if="item.type === 'number'" type="number" step="any" inputmode="decimal" @input="set(task.id, item.index, ($event.target as HTMLInputElement).valueAsNumber)" />
            <input v-else-if="item.type === 'text'" @input="set(task.id, item.index, ($event.target as HTMLInputElement).value)" />
            <input v-else type="file" accept="image/*" capture="environment" @change="pickPhoto(task.id, item.index, $event)" />
          </template>
        </li>
      </ul>
      <button v-if="mode === 'tech'" type="button" @click="save(task)">儲存檢查結果</button>
      <template v-else-if="task.abnormal">
        <span v-if="task.followUpWorkOrderId">已另開急修工單</span>
        <button v-else type="button" @click="emergency(task)">從異常另開急修工單</button>
      </template>
    </article>
  </section>
</template>

<style scoped>
.abnormal {
  color: #b00020;
  font-weight: bold;
}
</style>
