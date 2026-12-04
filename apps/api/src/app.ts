import { Hono } from 'hono';
import type { Clock } from './clock';
import type { Sql } from './db/client';
import type { ObjectStorage } from './storage/object-storage';
import { accountRoutes } from './modules/accounts/routes';
import { authRoutes } from './modules/auth/routes';
import { customerRoutes, siteRoutes } from './modules/customers/routes';
import { auditRoutes } from './modules/audit/routes';
import { providerRoutes } from './modules/providers/routes';
import { categoryRoutes, equipmentRoutes } from './modules/equipment/routes';
import { fileRoutes } from './modules/files/routes';
import { searchRoutes } from './modules/search/routes';
import { workOrderRoutes } from './modules/work-orders/routes';
import { contractRoutes } from './modules/contracts/routes';
import { maintenanceRoutes } from './modules/maintenance/routes';
import { maintenanceTaskRoutes } from './modules/maintenance/task-routes';
import { priceListRoutes } from './modules/price-list/routes';
import { quoteRoutes } from './modules/quotes/routes';
import { billingRoutes } from './modules/billing/routes';
import { reworkRoutes } from './modules/billing/rework-routes';
import { serviceSheetRoutes, workOrderSheetRoutes } from './modules/service-sheets/routes';
import { equipmentHistoryRoutes, technicianRoutes, visitRoutes, workOrderVisitRoutes } from './modules/visits/routes';

export interface AppDeps {
  sql: Sql;
  clock: Clock;
  storage: ObjectStorage;
  config: { secureCookie: boolean; sessionTtlMs: number };
}

export function createApp({ sql, clock, storage, config }: AppDeps) {
  const authDeps = { sql, clock, sessionTtlMs: config.sessionTtlMs };
  const fileDeps = { sql, clock, storage, sessionTtlMs: config.sessionTtlMs };
  const app = new Hono();

  app.get('/api/health', (c) => c.json({ ok: true }));

  // 新模組在這裡加一行 app.route，不要重排既有行。
  app.route('/api/auth', authRoutes({ ...authDeps, secureCookie: config.secureCookie }));
  app.route('/api/providers', providerRoutes(authDeps));
  app.route('/api/accounts', accountRoutes(authDeps));
  app.route('/api/operation-log', auditRoutes(authDeps));
  app.route('/api/customers', customerRoutes(authDeps));
  app.route('/api/sites', siteRoutes(authDeps));
  app.route('/api/files', fileRoutes(fileDeps));
  app.route('/api/equipment-categories', categoryRoutes(authDeps));
  app.route('/api/equipment', equipmentRoutes(authDeps));
  app.route('/api/work-orders', workOrderRoutes(authDeps));
  app.route('/api/search', searchRoutes(authDeps));
  app.route('/api/contracts', contractRoutes(authDeps));
  app.route('/api/maintenance', maintenanceRoutes(authDeps));
  app.route('/api/work-orders', workOrderVisitRoutes(authDeps));
  app.route('/api/visits', visitRoutes(authDeps));
  app.route('/api/equipment', equipmentHistoryRoutes(authDeps));
  app.route('/api/technician', technicianRoutes(authDeps));
  app.route('/api/price-list', priceListRoutes(authDeps));
  app.route('/api/work-orders', quoteRoutes(authDeps));
  app.route('/api/work-orders', workOrderSheetRoutes(fileDeps));
  app.route('/api/service-sheets', serviceSheetRoutes(fileDeps));
  app.route('/api/maintenance-tasks', maintenanceTaskRoutes(fileDeps));
  app.route('/api/billing', billingRoutes(fileDeps));
  app.route('/api/rework', reworkRoutes(authDeps));

  return app;
}
