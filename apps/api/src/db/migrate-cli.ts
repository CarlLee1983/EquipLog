import { systemClock } from '../clock';
import { loadConfig } from '../config';
import { createSql } from './client';
import { runMigrations } from './migrate';

const config = loadConfig();
const admin = createSql(config.databaseAdminUrl, { max: 1 });
try {
  const applied = await runMigrations(admin, { appRolePassword: config.appDbPassword, clock: systemClock });
  console.log(applied.length === 0 ? '沒有待套用的 migration' : `已套用：\n${applied.join('\n')}`);
} finally {
  await admin.close();
}
