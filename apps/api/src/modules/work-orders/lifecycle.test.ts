import { beforeEach, describe, expect, test } from 'bun:test';
import { HOLD_REASONS } from './status';
import { createHarness, type Harness, type TestClient } from '../../../test/support/harness';
import { recordInspection, recordPart, seedVisitScenario, startVisit } from '../../../test/support/visit-fixtures';

let h: Harness;
beforeEach(async () => {
  h = await createHarness();
});

const jsonOf = (res: Response): Promise<any> => res.json();

async function inProgress(s: Awaited<ReturnType<typeof seedVisitScenario>>, extra: Record<string, unknown> = {}) {
  const wo = await s.dispatched(extra);
  const visit = await startVisit(s.lead, wo.id);
  return { wo, visit };
}

const hold = (client: TestClient, id: string, body: Record<string, unknown>) => client.post(`/api/work-orders/${id}/hold`, body);
const holdBody = (s: { counterAccount: { id: string } }, extra: Record<string, unknown> = {}) => ({
  reason: 'waiting_parts',
  responsibleId: s.counterAccount.id,
  followUpOn: '2026-01-12',
  ...extra,
});

async function signedSheet(s: Awaited<ReturnType<typeof seedVisitScenario>>, workOrderId: string) {
  const draft = (await jsonOf(await s.lead.post(`/api/work-orders/${workOrderId}/service-sheets`, {}))).serviceSheet;
  const res = await s.lead.post(`/api/service-sheets/${draft.id}/sign`, { contentHash: draft.contentHash, signer: { name: '王小姐' } });
  expect(res.status).toBe(200);
}

describe('migration 與常數', () => {
  test('work_orders.hold_reason 的 CHECK 與 status.ts 的 HOLD_REASONS 是同一組值', async () => {
    const [row] = await h.admin`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'work_orders'::regclass AND contype = 'c' AND pg_get_constraintdef(oid) LIKE '%(hold_reason = ANY%'`;
    const allowed = [...(row.def as string).matchAll(/'(\w+)'::text/g)].map((m) => m[1]);
    expect(allowed.sort()).toEqual([...HOLD_REASONS].sort());
  });

  test('到場下的檢查、用料、工時都不能沒有設備：資料庫直接寫入沒指定設備的列會被拒絕', async () => {
    const s = await seedVisitScenario(h);
    const { visit } = await inProgress(s);

    for (const insert of [
      h.admin`INSERT INTO visit_inspections (provider_id, visit_id, equipment_id, observation, created_by, created_at)
        VALUES (${s.provider.id}, ${visit.id}, NULL, '觀察', ${s.technicianAccount.id}, ${h.clock.now()})`,
      h.admin`INSERT INTO visit_parts (provider_id, visit_id, equipment_id, name, quantity, created_by, created_at)
        VALUES (${s.provider.id}, ${visit.id}, NULL, '料件', 1, ${s.technicianAccount.id}, ${h.clock.now()})`,
      h.admin`INSERT INTO visit_labor (provider_id, visit_id, equipment_id, account_id, hours, created_by, created_at)
        VALUES (${s.provider.id}, ${visit.id}, NULL, ${s.technicianAccount.id}, 1, ${s.technicianAccount.id}, ${h.clock.now()})`,
    ]) {
      await expect(insert).rejects.toThrow('null value');
    }
  });
});

describe('暫停', () => {
  test('技師在處理中的工單上暫停，附原因、責任人、追蹤日與所需零件；狀態變暫停並留下操作紀錄', async () => {
    const s = await seedVisitScenario(h);
    const { wo } = await inProgress(s);

    const res = await hold(s.lead, wo.id, holdBody(s, { note: '壓縮機 RC-200 x1' }));

    expect(res.status).toBe(200);
    const { workOrder } = await jsonOf(res);
    expect(workOrder).toMatchObject({
      status: 'on_hold',
      hold: { reason: 'waiting_parts', responsibleId: s.counterAccount.id, followUpOn: '2026-01-12', note: '壓縮機 RC-200 x1' },
    });
    const { entries } = await jsonOf(await s.ownerClient.get('/api/operation-log'));
    const logged = entries.find((e: any) => e.action === 'work_order.held');
    expect(logged).toMatchObject({
      targetId: wo.id,
      actorAccountId: s.technicianAccount.id,
      before: { status: 'in_progress', hold: null },
      after: { status: 'on_hold', hold: { reason: 'waiting_parts', followUpOn: '2026-01-12' } },
    });
  });

  test('只有處理中（或已暫停改內容）才能暫停；責任人須是本維保商啟用中的帳號；原因與日期格式有限制', async () => {
    const s = await seedVisitScenario(h);
    const notStarted = await s.dispatched();
    const { wo } = await inProgress(s);
    const disabled = await h.createAccount(s.provider, { roles: ['counter'] });
    await h.admin`UPDATE accounts SET disabled_at = ${h.clock.now()} WHERE id = ${disabled.id}`;
    const other = await h.createProvider('B 冷凍');

    const early = await hold(s.lead, notStarted.id, holdBody(s));
    expect([early.status, await jsonOf(early)]).toEqual([409, { error: 'invalid_transition' }]);
    for (const responsibleId of [disabled.id, other.owner.id, crypto.randomUUID()]) {
      const res = await hold(s.lead, wo.id, holdBody(s, { responsibleId }));
      expect([res.status, await jsonOf(res)]).toEqual([400, { error: 'responsible_not_found' }]);
    }
    for (const bad of [{ reason: 'lunch' }, { followUpOn: '2026-02-30' }, { followUpOn: undefined }, { responsibleId: undefined }]) {
      expect((await hold(s.lead, wo.id, holdBody(s, bad))).status).toBe(400);
    }

    const changed = await hold(s.counter, wo.id, holdBody(s, { reason: 'awaiting_quote_approval', followUpOn: '2026-01-20' }));
    expect(changed.status).toBe(200);
    expect((await jsonOf(changed)).workOrder.hold).toMatchObject({ reason: 'awaiting_quote_approval', followUpOn: '2026-01-20' });
  });

  test('沒被指派的技師不能暫停、讀暫停清單的限櫃檯與負責人；櫃檯可暫停', async () => {
    const s = await seedVisitScenario(h);
    const { wo } = await inProgress(s);

    const stranger = await hold(s.stranger, wo.id, holdBody(s));
    expect([stranger.status, await jsonOf(stranger)]).toEqual([403, { error: 'not_assigned' }]);
    expect((await s.lead.get('/api/work-orders/holds')).status).toBe(403);
    expect((await h.anonymous().get('/api/work-orders/holds')).status).toBe(401);
    expect((await hold(s.counter, wo.id, holdBody(s))).status).toBe(200);
  });

  test('暫停清單依追蹤日由近到遠排序，可依原因篩選；恢復或完工取消的不在清單內', async () => {
    const s = await seedVisitScenario(h);
    const placed: Record<string, string> = {};
    for (const [label, reason, followUpOn] of [
      ['late', 'awaiting_callback', '2026-01-20'],
      ['early', 'waiting_parts', '2026-01-10'],
      ['middle', 'waiting_parts', '2026-01-15'],
      ['tied', 'awaiting_quote_approval', '2026-01-10'],
    ] as const) {
      const { wo } = await inProgress(s);
      placed[label] = wo.id;
      expect((await hold(s.lead, wo.id, holdBody(s, { reason, followUpOn }))).status).toBe(200);
    }
    const resumed = await inProgress(s);
    await hold(s.lead, resumed.wo.id, holdBody(s));
    expect((await s.counter.post(`/api/work-orders/${resumed.wo.id}/resume`, {})).status).toBe(200);

    const all = (await jsonOf(await s.counter.get('/api/work-orders/holds'))).workOrders;
    expect(all.map((w: any) => w.id)).toEqual([placed.early, placed.tied, placed.middle, placed.late]);
    expect(all[0]).toMatchObject({ status: 'on_hold', hold: { reason: 'waiting_parts', followUpOn: '2026-01-10', responsibleName: s.counterAccount.name } });
    const parts = (await jsonOf(await s.counter.get('/api/work-orders/holds?reason=waiting_parts'))).workOrders;
    expect(parts.map((w: any) => w.id)).toEqual([placed.early, placed.middle]);
    expect((await s.counter.get('/api/work-orders/holds?reason=lunch')).status).toBe(400);

    await s.counter.post(`/api/work-orders/${placed.late}/cancel`, { reason: '客戶不修了' });
    expect((await jsonOf(await s.counter.get('/api/work-orders/holds'))).workOrders.map((w: any) => w.id)).not.toContain(placed.late);
  });

  test('恢復：櫃檯或被指派的技師按恢復、或新增一次到場，都回到處理中並清掉暫停資料', async () => {
    const s = await seedVisitScenario(h);
    const viaButton = await inProgress(s);
    const viaVisit = await inProgress(s);
    for (const { wo } of [viaButton, viaVisit]) await hold(s.lead, wo.id, holdBody(s));

    const resume = await s.lead.post(`/api/work-orders/${viaButton.wo.id}/resume`, {});
    await startVisit(s.lead, viaVisit.wo.id, '2026-01-12T10:00:00+08:00', null);

    expect(resume.status).toBe(200);
    for (const id of [viaButton.wo.id, viaVisit.wo.id]) {
      const { workOrder } = await jsonOf(await s.counter.get(`/api/work-orders/${id}`));
      expect(workOrder).toMatchObject({ status: 'in_progress', hold: null });
    }
    expect((await jsonOf(await s.counter.get('/api/work-orders/holds'))).workOrders).toEqual([]);
    const again = await s.lead.post(`/api/work-orders/${viaButton.wo.id}/resume`, {});
    expect([again.status, await jsonOf(again)]).toEqual([409, { error: 'invalid_transition' }]);
    expect((await hold(s.lead, viaButton.wo.id, holdBody(s))).status).toBe(200);
    expect((await s.stranger.post(`/api/work-orders/${viaButton.wo.id}/resume`, {})).status).toBe(403);
    const { entries } = await jsonOf(await s.ownerClient.get('/api/operation-log'));
    expect(entries.filter((e: any) => e.action === 'work_order.resumed')).toHaveLength(2);
  });
});

describe('取消', () => {
  test('須記原因；到場後仍可取消，已記的到場內容與服務單照留', async () => {
    const s = await seedVisitScenario(h);
    const { wo, visit } = await inProgress(s);
    await recordInspection(s.lead, visit.id, s.bigFridge.id, '檢查後客戶決定不修');
    await signedSheet(s, wo.id);

    const noReason = await s.counter.post(`/api/work-orders/${wo.id}/cancel`, {});
    expect(noReason.status).toBe(400);
    expect((await s.counter.post(`/api/work-orders/${wo.id}/cancel`, { reason: '  ' })).status).toBe(400);
    h.clock.advance(60 * 60 * 1000);
    const res = await s.counter.post(`/api/work-orders/${wo.id}/cancel`, { reason: '客戶決定換新機，不修了' });

    expect(res.status).toBe(200);
    expect((await jsonOf(res)).workOrder).toMatchObject({
      status: 'cancelled',
      cancelReason: '客戶決定換新機，不修了',
      cancelledAt: h.clock.now().toISOString(),
    });
    const visits = (await jsonOf(await s.counter.get(`/api/work-orders/${wo.id}/visits`))).visits;
    expect(visits[0].inspections.map((i: any) => i.observation)).toEqual(['檢查後客戶決定不修']);
    expect((await jsonOf(await s.counter.get(`/api/work-orders/${wo.id}/service-sheets`))).serviceSheets).toHaveLength(1);
    const { entries } = await jsonOf(await s.ownerClient.get('/api/operation-log'));
    expect(entries.find((e: any) => e.action === 'work_order.cancelled')).toMatchObject({
      targetId: wo.id,
      before: { status: 'in_progress' },
      after: { status: 'cancelled', reason: '客戶決定換新機，不修了' },
    });
  });

  test('到場前也能取消；已結束的工單不能再取消、技師不能取消', async () => {
    const s = await seedVisitScenario(h);
    const early = await s.dispatched();
    const done = await s.dispatched();

    const technician = await s.lead.post(`/api/work-orders/${early.id}/cancel`, { reason: '不修了' });
    expect([technician.status, await jsonOf(technician)]).toEqual([403, { error: 'forbidden' }]);
    expect((await s.counter.post(`/api/work-orders/${early.id}/cancel`, { reason: '客戶自己修好了' })).status).toBe(200);
    const closed = await s.counter.post(`/api/work-orders/${early.id}/cancel`, { reason: '再取消一次' });
    expect([closed.status, await jsonOf(closed)]).toEqual([409, { error: 'work_order_closed' }]);
    await s.counter.post(`/api/work-orders/${done.id}/cancel`, { reason: 'x' });
    expect((await s.counter.post(`/api/work-orders/${done.id}/cancel`, { reason: 'y' })).status).toBe(409);
    expect((await s.counter.post('/api/work-orders/not-a-uuid/cancel', { reason: 'z' })).status).toBe(404);
  });
});

describe('完工', () => {
  test('最後服務單已簽收才能完工；完工時間取自時鐘', async () => {
    const s = await seedVisitScenario(h);
    const { wo, visit } = await inProgress(s);
    await recordInspection(s.lead, visit.id, s.bigFridge.id, '更換完成，運轉正常');
    await signedSheet(s, wo.id);
    h.clock.advance(3 * 60 * 60 * 1000);

    const res = await s.counter.post(`/api/work-orders/${wo.id}/complete`, {});

    expect(res.status).toBe(200);
    expect((await jsonOf(res)).workOrder).toMatchObject({ status: 'completed', completedAt: h.clock.now().toISOString(), unsignedReason: null });
    const { entries } = await jsonOf(await s.ownerClient.get('/api/operation-log'));
    expect(entries.find((e: any) => e.action === 'work_order.completed')).toMatchObject({
      targetId: wo.id,
      before: { status: 'in_progress' },
      after: { status: 'completed', unsignedReason: null },
    });
  });

  test('沒有服務單、或最後一版沒簽收（含簽收後又被修改）都不能完工，除非記錄未簽收理由', async () => {
    const s = await seedVisitScenario(h);
    const neverSigned = await inProgress(s);
    const editedAfterSigning = await inProgress(s);
    await signedSheet(s, editedAfterSigning.wo.id);
    await recordPart(s.lead, editedAfterSigning.visit.id, s.bigFridge.id, '冷凍油');

    for (const { wo } of [neverSigned, editedAfterSigning]) {
      const blocked = await s.counter.post(`/api/work-orders/${wo.id}/complete`, {});
      expect([blocked.status, await jsonOf(blocked)]).toEqual([409, { error: 'service_sheet_unsigned' }]);
      expect((await s.counter.post(`/api/work-orders/${wo.id}/complete`, { unsignedReason: '  ' })).status).toBe(409);
    }
    const withReason = await s.counter.post(`/api/work-orders/${neverSigned.wo.id}/complete`, { unsignedReason: '店長外出，電話確認口頭同意' });

    expect(withReason.status).toBe(200);
    expect((await jsonOf(withReason)).workOrder).toMatchObject({ status: 'completed', unsignedReason: '店長外出，電話確認口頭同意' });
    const { entries } = await jsonOf(await s.ownerClient.get('/api/operation-log'));
    expect(entries.find((e: any) => e.action === 'work_order.completed' && e.targetId === neverSigned.wo.id).after).toMatchObject({
      unsignedReason: '店長外出，電話確認口頭同意',
    });
    const [persisted] = await h.admin`SELECT status, completed_at FROM work_orders WHERE id = ${neverSigned.wo.id}`;
    expect(persisted.status).toBe('completed');
  });

  test('只有處理中能完工；暫停中、已派工、已結束與技師的請求都被擋', async () => {
    const s = await seedVisitScenario(h);
    const held = await inProgress(s);
    await hold(s.lead, held.wo.id, holdBody(s));
    const notStarted = await s.dispatched();
    const { wo: done } = await inProgress(s);
    await s.counter.post(`/api/work-orders/${done.id}/complete`, { unsignedReason: '先結' });
    const { wo: inProg } = await inProgress(s);

    for (const id of [held.wo.id, notStarted.id]) {
      const res = await s.counter.post(`/api/work-orders/${id}/complete`, { unsignedReason: '無' });
      expect([res.status, await jsonOf(res)]).toEqual([409, { error: 'invalid_transition' }]);
    }
    const closed = await s.counter.post(`/api/work-orders/${done.id}/complete`, { unsignedReason: '無' });
    expect([closed.status, await jsonOf(closed)]).toEqual([409, { error: 'work_order_closed' }]);
    const technician = await s.lead.post(`/api/work-orders/${inProg.id}/complete`, { unsignedReason: '無' });
    expect([technician.status, await jsonOf(technician)]).toEqual([403, { error: 'forbidden' }]);
  });

  test('完工之後不能再記到場內容', async () => {
    const s = await seedVisitScenario(h);
    const { wo, visit } = await inProgress(s);
    await s.counter.post(`/api/work-orders/${wo.id}/complete`, { unsignedReason: '先結' });

    const res = await s.lead.post(`/api/visits/${visit.id}/parts`, { equipmentId: s.bigFridge.id, name: '料', quantity: 1 });

    expect([res.status, await jsonOf(res)]).toEqual([409, { error: 'work_order_closed' }]);
  });
});
