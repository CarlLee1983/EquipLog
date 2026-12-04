import { createPdfWriter, formatTime } from '../../pdf/writer';
import type { SignedInfo } from './repository';
import { equipmentLabel, type SheetSnapshot } from './snapshot';

export interface SheetPdfMeta {
  versionNo: number;
  /** 只寫進 PDF 的建立時間中繼資料，讓同樣的輸入得到同樣的位元組。 */
  generatedAt: Date;
  signed: Pick<SignedInfo, 'signedAt' | 'signer'> | null;
}

/** 把服務單版本的凍結內容印成 A4 PDF；內容只來自快照，不讀任何現況資料（所以補印不會套用現價）。 */
export async function renderServiceSheetPdf(snapshot: SheetSnapshot, meta: SheetPdfMeta): Promise<Uint8Array> {
  const { doc, writer } = await createPdfWriter(`服務單 #${snapshot.workOrder.number} 第 ${meta.versionNo} 版`, meta.generatedAt);
  const { workOrder } = snapshot;
  const labelOf = (id: string) =>
    equipmentLabel(
      snapshot.equipment.find((e) => e.id === id),
      id,
    );

  writer.line('服務單', 20);
  writer.line(`工單 #${workOrder.number}　第 ${meta.versionNo} 版　${meta.signed ? '已簽收' : '未簽收'}`, 12);
  writer.gap();
  writer.line(`據點：${workOrder.site.name}`);
  writer.line(`地址：${workOrder.site.address}${workOrder.site.phone ? `　電話：${workOrder.site.phone}` : ''}`);
  writer.line(
    workOrder.customer
      ? `客戶：${workOrder.customer.brandName}${workOrder.customer.taxId ? `　統編：${workOrder.customer.taxId}` : ''}${workOrder.customer.invoiceTitle ? `　抬頭：${workOrder.customer.invoiceTitle}` : ''}`
      : '客戶：待確認',
  );
  writer.line(`報修時間：${formatTime(workOrder.calledAt)}`);
  writer.line(`報修內容：${workOrder.reportedText}`);
  for (const [label, person] of [['報修人', workOrder.reporter], ['現場聯絡人', workOrder.siteContact]] as const) {
    if (person) writer.line(`${label}：${[person.name, person.role, person.phone].filter(Boolean).join(' ')}`);
  }

  for (const [index, visit] of snapshot.visits.entries()) {
    writer.gap();
    writer.line(`第 ${index + 1} 次到場　${formatTime(visit.startedAt)} – ${visit.endedAt ? formatTime(visit.endedAt) : '進行中'}`, 12);
    writer.line(`技師：${visit.technicians.map((t) => `${t.name}（${t.role === 'lead' ? '主責' : '協助'}）`).join('、')}`);
    const nameOf = (accountId: string) => visit.technicians.find((t) => t.accountId === accountId)?.name ?? '';
    for (const i of visit.inspections) {
      writer.line(`檢查　${labelOf(i.equipmentId)}：${i.observation}${i.photoFileIds.length > 0 ? `（照片 ${i.photoFileIds.length} 張）` : ''}`);
    }
    for (const p of visit.parts) writer.line(`用料　${labelOf(p.equipmentId)}：${p.name} × ${p.quantity}${p.unit ?? ''}`);
    for (const l of visit.labor) writer.line(`工時　${labelOf(l.equipmentId)}：${nameOf(l.accountId)} ${l.hours} 小時`);
  }

  writer.gap();
  if (meta.signed) {
    const { signer, signedAt } = meta.signed;
    writer.line(`簽收人：${signer.name}${signer.role ? `（${signer.role}）` : ''}${signer.phone ? `　電話：${signer.phone}` : ''}`, 11);
    writer.line(`簽收時間：${formatTime(signedAt)}`, 11);
  } else {
    writer.line('尚未簽收', 11);
  }
  return doc.save();
}
