// 建立（重建）e2e 專用資料庫並灌入「好食堂清水店」情境。以 bun 執行：bun seed.ts
import { createSql } from '../api/src/db/client';
import { runMigrations } from '../api/src/db/migrate';
import { systemClock } from '../api/src/clock';
import { hashPassword } from '../api/src/modules/auth/password';
import { createProviderWithOwner } from '../api/src/modules/providers/service';
import { counterLogin, e2eAdminUrl, e2eAppPassword, e2eDbName, maintenanceUrl } from './support/env';

const maintenance = createSql(maintenanceUrl, { max: 1 });
try {
  await maintenance.unsafe(`DROP DATABASE IF EXISTS "${e2eDbName}" WITH (FORCE)`);
  await maintenance.unsafe(`CREATE DATABASE "${e2eDbName}"`);
} finally {
  await maintenance.close();
}

const admin = createSql(e2eAdminUrl, { max: 1 });
try {
  await runMigrations(admin, { appRolePassword: e2eAppPassword, clock: systemClock });
  const now = systemClock.now();
  const at = (offsetMs: number) => new Date(now.getTime() + offsetMs);

  const { provider } = await createProviderWithOwner(admin, systemClock, {
    providerName: 'e2e 冷凍',
    ownerEmail: 'owner@e2e.test',
    ownerName: '負責人',
    password: 'owner-password-1',
  });
  const account = async (email: string, name: string, role: string, password: string) =>
    admin`
      INSERT INTO accounts (provider_id, email, name, password_hash, roles, created_at)
      VALUES (${provider.id}, ${email}, ${name}, ${await hashPassword(password)}, ${admin.array([role], 'TEXT')}, ${now})`;
  await account(counterLogin.email, '櫃檯小美', 'counter', counterLogin.password);
  await account('tech1@e2e.test', '陳師傅', 'technician', 'tech-password-1');
  await account('tech2@e2e.test', '林師傅', 'technician', 'tech-password-2');

  const [customer] = await admin`
    INSERT INTO customers (provider_id, brand_name, tax_id, billing_day, created_at)
    VALUES (${provider.id}, '好食堂', '12345678', 31, ${now}) RETURNING id`;
  const site = async (name: string, address: string, phone: string) =>
    (
      await admin`
        INSERT INTO sites (provider_id, customer_id, name, address, phone, created_at)
        VALUES (${provider.id}, ${customer.id}, ${name}, ${address}, ${phone}, ${now}) RETURNING id`
    )[0].id as string;
  const qingshui = await site('好食堂 清水店', '台中市清水區中山路 100 號', '04-2622-1111');
  const shalu = await site('好食堂 沙鹿店', '台中市沙鹿區光華路 50 號', '04-2662-2222');
  await admin`
    INSERT INTO contacts (provider_id, site_id, name, phone, role, created_at)
    VALUES (${provider.id}, ${qingshui}, '王小姐', '0912-111-222', '店長', ${now})`;

  const category = async (name: string) =>
    (await admin`INSERT INTO equipment_categories (provider_id, name, created_at) VALUES (${provider.id}, ${name}, ${now}) RETURNING id`)[0].id as string;
  const fridge = await category('冷藏櫃');
  const freezer = await category('冷凍櫃');

  let order = 0;
  const equipment = (siteId: string, categoryId: string, alias: string, location: string, serial: string | null) =>
    admin`
      INSERT INTO equipment (provider_id, site_id, category_id, brand, model, serial_number, aliases, location, created_at)
      VALUES (${provider.id}, ${siteId}, ${categoryId}, '大同', 'RF-400', ${serial}, ${admin.array([alias], 'TEXT')}, ${location}, ${at(++order)})`;
  await equipment(qingshui, freezer, '冰淇淋櫃', '外場櫃台下', null);
  await equipment(qingshui, fridge, '大冰箱', '廚房入口左側', 'TD2301-0087');
  await equipment(qingshui, fridge, '後面冰箱', '後場洗碗區旁', 'TD2301-0091');
  await equipment(shalu, fridge, '大冰箱', '廚房', 'TD2207-0012');
} finally {
  await admin.close();
}
