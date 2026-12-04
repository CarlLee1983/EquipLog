import { createRouter, createWebHistory } from 'vue-router';
import { ensureSessionLoaded, identity } from './session';
import HomeView from './views/HomeView.vue';
import CustomersView from './views/CustomersView.vue';
import EquipmentView from './views/EquipmentView.vue';
import IntakeView from './views/IntakeView.vue';
import ContractsView from './views/ContractsView.vue';
import MaintenanceView from './views/MaintenanceView.vue';
import TechView from './views/TechView.vue';
import PriceListView from './views/PriceListView.vue';
import QuoteView from './views/QuoteView.vue';
import WorkOrderBoardView from './views/WorkOrderBoardView.vue';
import BillingView from './views/BillingView.vue';
import ReworkView from './views/ReworkView.vue';
import LoginView from './views/LoginView.vue';

export const router = createRouter({
  history: createWebHistory(),
  routes: [
    { path: '/', name: 'home', component: HomeView },
    { path: '/login', name: 'login', component: LoginView },
    { path: '/customers', name: 'customers', component: CustomersView },
    { path: '/equipment', name: 'equipment', component: EquipmentView },
    { path: '/intake', name: 'intake', component: IntakeView },
    { path: '/contracts', name: 'contracts', component: ContractsView },
    { path: '/maintenance', name: 'maintenance', component: MaintenanceView },
    { path: '/tech', name: 'tech', component: TechView },
    { path: '/price-list', name: 'price-list', component: PriceListView },
    { path: '/billing', name: 'billing', component: BillingView },
    { path: '/rework', name: 'rework', component: ReworkView },
    { path: '/work-orders/:id/quote', name: 'quote', component: QuoteView },
    { path: '/work-orders', name: 'work-orders', component: WorkOrderBoardView },
  ],
});

router.beforeEach(async (to) => {
  await ensureSessionLoaded();
  if (to.name !== 'login' && !identity.value) return { name: 'login' };
  if (to.name === 'login' && identity.value) return { name: 'home' };
});
