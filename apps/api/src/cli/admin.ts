import { parseArgs } from 'node:util';
import { randomBytes } from 'node:crypto';
import { systemClock } from '../clock';
import { loadConfig } from '../config';
import { createSql } from '../db/client';
import { generateForAllProviders } from '../modules/maintenance/generation';
import { createProviderWithOwner } from '../modules/providers/service';

const USAGE = `用法：
  bun run admin create-provider --name <維保商名稱> --owner-email <email> --owner-name <負責人姓名>
  密碼由環境變數 OWNER_PASSWORD 提供；未提供時產生隨機初始密碼並只印出一次。
  bun run admin generate-maintenance
  每日定保產生作業：替所有維保商建立未來 N 天內到期的定保任務（每天排程執行一次；重跑不會重複產生）。`;

async function createProvider(args: string[]): Promise<void> {
  const { values } = parseArgs({
    args,
    options: {
      name: { type: 'string' },
      'owner-email': { type: 'string' },
      'owner-name': { type: 'string' },
    },
  });
  const missing = (['name', 'owner-email', 'owner-name'] as const).filter((k) => !values[k]);
  if (missing.length > 0) {
    console.error(`缺少參數：${missing.map((k) => `--${k}`).join(' ')}\n${USAGE}`);
    process.exit(2);
  }

  const generated = !process.env.OWNER_PASSWORD;
  const password = process.env.OWNER_PASSWORD || randomBytes(12).toString('base64url');
  const admin = createSql(loadConfig().databaseAdminUrl, { max: 1 });
  try {
    const { provider, owner } = await createProviderWithOwner(admin, systemClock, {
      providerName: values.name!,
      ownerEmail: values['owner-email']!,
      ownerName: values['owner-name']!,
      password,
    });
    console.log(`已建立維保商「${provider.name}」（${provider.id}），負責人 ${owner.email}`);
    if (generated) console.log(`初始密碼：${password}`);
  } finally {
    await admin.close();
  }
}

async function generateMaintenance(): Promise<void> {
  const config = loadConfig();
  const admin = createSql(config.databaseAdminUrl, { max: 1 });
  const app = createSql(config.databaseUrl, { max: 1 });
  try {
    const outcomes = await generateForAllProviders({ admin, app }, systemClock);
    for (const { providerId, result, error } of outcomes) {
      console.log(error ? `維保商 ${providerId} 失敗：${error}` : `維保商 ${providerId}：新增 ${result!.tasksCreated} 個定保任務、${result!.workOrders.length} 張定保工單`);
    }
    if (outcomes.some((o) => o.error)) process.exitCode = 1;
  } finally {
    await Promise.all([admin.close(), app.close()]);
  }
}

const [command, ...rest] = process.argv.slice(2);
if (command === 'create-provider') {
  await createProvider(rest);
} else if (command === 'generate-maintenance') {
  await generateMaintenance();
} else {
  console.error(USAGE);
  process.exit(2);
}
