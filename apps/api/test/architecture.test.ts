import { describe, expect, test } from 'bun:test';
import { Glob } from 'bun';
import { join } from 'node:path';

// docs/DEVELOPMENT.md「模組間只 import 對方的 service」：別的模組的 repository 不碰；work-orders 在下層，不認識 billing。
const MODULES_DIR = join(import.meta.dir, '..', 'src', 'modules');

async function crossModuleImports(): Promise<{ from: string; to: string; file: string }[]> {
  const found: { from: string; to: string; file: string }[] = [];
  for await (const path of new Glob('*/*.ts').scan({ cwd: MODULES_DIR })) {
    if (path.endsWith('.test.ts')) continue;
    const source = await Bun.file(join(MODULES_DIR, path)).text();
    for (const [, target] of source.matchAll(/from '\.\.\/([a-z-]+)\/([a-z-]+)'/g).map((m) => [m[0], `${m[1]}/${m[2]}`] as const)) {
      found.push({ from: path.split('/')[0]!, to: target!, file: path });
    }
  }
  return found;
}

describe('模組相依', () => {
  test('沒有任何模組 import 別的模組的 repository', async () => {
    const imports = await crossModuleImports();
    expect(imports.length).toBeGreaterThan(50);
    const violations = imports.filter(({ to }) => to.endsWith('/repository')).map(({ file, to }) => `${file} → ${to}`);

    expect(violations).toEqual([]);
  });

  test('work-orders 不 import billing（billing 依賴 work-orders，不能反過來）', async () => {
    const violations = (await crossModuleImports()).filter(({ from, to }) => from === 'work-orders' && to.startsWith('billing/')).map(({ file, to }) => `${file} → ${to}`);

    expect(violations).toEqual([]);
  });
});
