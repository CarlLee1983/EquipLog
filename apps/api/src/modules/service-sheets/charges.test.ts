import { describe, expect, test } from 'bun:test';
import { deriveCharges, type PriceReference, type SnapshotQuoteLine } from './charges';
import type { SnapshotVisit } from './snapshot';

const labelOf = (id: string) => `設備 ${id}`;

const priceItem = (fields: Partial<PriceReference> & Pick<PriceReference, 'kind' | 'name' | 'unitPrice'>): PriceReference => ({
  id: `price-${fields.kind}`,
  unit: null,
  warrantyDays: null,
  ...fields,
});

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
    quoteLine({ id: 'q-fee', kind: 'visit_fee', name: '到場費', quantity: 2, unitPrice: 500 }),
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
      [],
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

  test('報價沒有對應項目的用料、工時、到場費（先做先記）以價目表標準價計價，一律未授權', () => {
    const v = visit('v1', {
      parts: [{ id: 'p1', equipmentId: 'e1', name: ' 螺絲 ', quantity: 4, unit: '個' }],
      labor: [{ equipmentId: 'e1', accountId: 'a1', hours: 1.5 }],
    });
    const priceList = [
      priceItem({ kind: 'part', name: '螺絲', unit: '包', unitPrice: 25, warrantyDays: 30 }),
      priceItem({ kind: 'labor', name: '標準工資', unit: '小時', unitPrice: 400, warrantyDays: 7 }),
      priceItem({ kind: 'visit_fee', name: '標準到場費', unit: '次', unitPrice: 300 }),
    ];

    const charges = deriveCharges([v], [quoteLine({ id: 'q-part', kind: 'part', name: '壓縮機', unitPrice: 1800 })], priceList, labelOf);

    expect(charges.map((c) => [c.kind, c.name, c.quantity, c.unit, c.unitPrice, c.amount, c.quoteLineId, c.warrantyDays, c.authorization])).toEqual([
      ['part', '螺絲', 4, '包', 25, 100, null, 30, 'unauthorized'],
      ['labor', '標準工資', 1.5, '小時', 400, 600, null, 7, 'unauthorized'],
      ['visit_fee', '標準到場費', 1, '次', 300, 300, null, null, 'unauthorized'],
    ]);
  });

  test('價目表也查不到的用料與工資仍產生一列、單價 0、未授權；到場費沒有價格就不產生', () => {
    const v = visit('v1', {
      parts: [{ id: 'p1', equipmentId: 'e1', name: '螺絲', quantity: 4, unit: '個' }],
      labor: [{ equipmentId: 'e1', accountId: 'a1', hours: 1 }],
    });

    expect(deriveCharges([v], [], [], labelOf).map((c) => [c.kind, c.name, c.unit, c.unitPrice, c.amount, c.authorization])).toEqual([
      ['part', '螺絲', '個', 0, 0, 'unauthorized'],
      ['labor', '工資', '小時', 0, 0, 'unauthorized'],
    ]);
  });

  test('實際用量加總超過報價數量：該報價項目對到的整列都未授權；剛好等於、不同意的維持原狀', () => {
    const lines = [
      quoteLine({ id: 'q-part', kind: 'part', name: '壓縮機', quantity: 2, unitPrice: 1800 }),
      quoteLine({ id: 'q-labor', kind: 'labor', name: '技師工資', unit: '小時', quantity: 2, unitPrice: 600 }),
      quoteLine({ id: 'q-fee', kind: 'visit_fee', name: '到場費', unitPrice: 500, authorization: 'declined' }),
    ];
    const part = (id: string, quantity: number) => ({ id, equipmentId: 'e1', name: '壓縮機', quantity, unit: '個' });

    const charges = deriveCharges(
      [
        visit('v1', { parts: [part('p1', 1)], labor: [{ equipmentId: 'e1', accountId: 'a1', hours: 1.5 }] }),
        visit('v2', { parts: [part('p2', 1.5)], labor: [{ equipmentId: 'e1', accountId: 'a1', hours: 0.5 }] }),
      ],
      lines,
      [],
      labelOf,
    );

    expect(charges.map((c) => [c.kind, c.sourceId, c.authorization])).toEqual([
      ['part', 'p1', 'unauthorized'],
      ['labor', 'v1:e1:a1', 'approved'],
      ['visit_fee', 'v1', 'declined'],
      ['part', 'p2', 'unauthorized'],
      ['labor', 'v2:e1:a1', 'approved'],
      ['visit_fee', 'v2', 'declined'],
    ]);
  });

  test('沒有任何到場（到場前取消）連「其他」項目也不收', () => {
    expect(deriveCharges([], lines, [], labelOf)).toEqual([]);
  });
});
