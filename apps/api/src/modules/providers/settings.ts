import { withProvider } from '../../db/tenant';
import { recordOperation } from '../audit/service';
import type { AuthDeps } from '../auth/service';
import { getReworkWindowDays } from '../work-orders/service';

export interface ProviderSettings {
  /** 設備在這個天數內有完工工單時，接單搜尋提示可能是回修（GLOSSARY「疑似回修」）。 */
  reworkWindowDays: number;
}

export const MAX_REWORK_WINDOW_DAYS = 3650;

export function getProviderSettings(deps: Pick<AuthDeps, 'sql'>, providerId: string): Promise<ProviderSettings> {
  return withProvider(deps.sql, providerId, async (tx) => ({ reworkWindowDays: await getReworkWindowDays(tx) }));
}

export function updateProviderSettings(
  deps: Pick<AuthDeps, 'sql' | 'clock'>,
  actor: { providerId: string; accountId: string },
  input: ProviderSettings,
): Promise<ProviderSettings> {
  return withProvider(deps.sql, actor.providerId, async (tx) => {
    const before = await getReworkWindowDays(tx);
    if (before === input.reworkWindowDays) return { reworkWindowDays: before };
    await tx`UPDATE providers SET rework_window_days = ${input.reworkWindowDays} WHERE id = ${actor.providerId}`;
    await recordOperation(tx, deps.clock, {
      providerId: actor.providerId,
      actorAccountId: actor.accountId,
      action: 'provider.settings_updated',
      targetType: 'provider',
      targetId: actor.providerId,
      before: { reworkWindowDays: before },
      after: { reworkWindowDays: input.reworkWindowDays },
    });
    return input;
  });
}
