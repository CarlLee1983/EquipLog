import { describe, expect, test } from 'bun:test';
import { deriveCharges, type SnapshotQuoteLine } from './charges';
import type { SnapshotVisit } from './snapshot';

const labelOf = (id: string) => `設備 ${id}`;

const quoteLine = (fields: Partial<SnapshotQuoteLine> & Pick<SnapshotQuoteLine, 'id' | 'kind' | 'name' | 'unitPrice'>): SnapshotQuoteLine => ({
  unit: null,
  quantity: 1,
  amount: fields.unitPrice,
  priceListItemId: null,
  warrantyDays: null,
  authorization: 'approved',
  ...fields,
});

const visit = (id: string, content: Partial<SnapshotVisit> = {}): SnapshotVisit => ({
  id,
  startedAt: '2026-01-05T02:00:00.000Z',
  endedAt: null,
  technicians: [],
  inspections: [],
  parts: [],
  labor: [],
  ...content,
});

describe('由到場紀錄與報價推出收費項目', () => {
  const lines = [
    quoteLine({ id: 'q-part', kind: 'part', name: '壓縮機', unit: '個', unitPrice: 1800, warrantyDays: 90, authorization: 'unauthorized' }),
    quoteLine({ id: 'q-labor', kind: 'labor', name: '技師工資', unit: '小時', unitPrice: 333 }),
    quoteLine({ id: 'q-fee', kind: 'visit_fee', name: '到場費', unitPrice: 500 }),
    quoteLine({ id: 'q-other', kind: 'other', name: '運費', quantity: 2, unitPrice: 100 }),
  ];

  test('用料依名稱（去頭尾空白）對價格、工時按小時計且每列四捨五入、每次到場一筆到場費、「其他」項目照收', () => {
    const charges = deriveCharges(
      [
        visit('v1', {
          parts: [{ id: 'p1', equipmentId: 'e2', name: ' 壓縮機 ', quantity: 2, unit: '個' }],
          labor: [{ equipmentId: 'e1', accountId: 'a1', hours: 0.5 }],
          inspections: [{ id: 'i1', equipmentId: 'e1', observation: '異音', photoFileIds: [] }],
        }),
        visit('v2'),
      ],
      lines,
      labelOf,
    );

    expect(charges.map((c) => [c.kind, c.sourceId, c.visitId, c.equipmentId, c.quantity, c.unitPrice, c.amount, c.quoteLineId, c.authorization])).toEqual([
      ['part', 'p1', 'v1', 'e2', 2, 1800, 3600, 'q-part', 'unauthorized'],
      ['labor', 'v1:e1:a1', 'v1', 'e1', 0.5, 333, 167, 'q-labor', 'approved'],
      ['visit_fee', 'v1', 'v1', 'e1', 1, 500, 500, 'q-fee', 'approved'],
      ['visit_fee', 'v2', 'v2', null, 1, 500, 500, 'q-fee', 'approved'],
      ['other', 'q-other', null, null, 2, 100, 200, 'q-other', 'approved'],
    ]);
    expect(charges[0]).toMatchObject({ name: '壓縮機', unit: '個', warrantyDays: 90, equipmentLabel: '設備 e2' });
    expect(charges[3]!.equipmentLabel).toBeNull();
  });

  test('報價裡沒有對應項目的紀錄不列為收費項目；沒有報價就沒有收費項目', () => {
    const v = visit('v1', { parts: [{ id: 'p1', equipmentId: 'e1', name: '螺絲', quantity: 4, unit: null }], labor: [{ equipmentId: 'e1', accountId: 'a1', hours: 1 }] });

    expect(deriveCharges([v], [quoteLine({ id: 'q-part', kind: 'part', name: '壓縮機', unitPrice: 1800 })], labelOf)).toEqual([]);
    expect(deriveCharges([v], [], labelOf)).toEqual([]);
  });

  test('沒有任何到場（到場前取消）連「其他」項目也不收', () => {
    expect(deriveCharges([], lines, labelOf)).toEqual([]);
  });
});
