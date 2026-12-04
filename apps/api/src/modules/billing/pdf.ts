import { createPdfWriter, formatTime } from '../../pdf/writer';
import { ADJUSTMENT_KIND } from './adjustments-repository';
import type { StatementView } from './statements';

const KIND_LABELS = { part: '用料', labor: '工時', visit_fee: '到場費', other: '其他', [ADJUSTMENT_KIND]: '調整' } as const;
const STATUS_LABELS = { draft: '草稿', confirmed: '已確認', posted: '已入帳' } as const;

const money = (amount: number) => amount.toLocaleString('en-US');

/** 把月結單印成 A4 PDF（按據點分組，每列註明工單與服務單版本）；內容只來自傳入的月結單，所以確認後補印不變。 */
export async function renderStatementPdf(view: StatementView): Promise<Uint8Array> {
  const { doc, writer } = await createPdfWriter(`月結單 #${view.number}`, view.confirmedAt ?? view.generatedAt);
  writer.line('月結單', 20);
  writer.line(`編號 #${view.number}　${STATUS_LABELS[view.status]}　期間：${view.period.start} ～ ${view.period.end}`, 12);
  writer.gap();
  const { customer } = view;
  writer.line(`客戶：${customer.brandName}${customer.taxId ? `　統編：${customer.taxId}` : ''}${customer.invoiceTitle ? `　抬頭：${customer.invoiceTitle}` : ''}`);
  if (view.confirmedAt) writer.line(`確認時間：${formatTime(view.confirmedAt)}`);

  for (const site of view.sites) {
    writer.gap();
    writer.line(`據點：${site.siteName}（${site.siteAddress}）`, 12);
    for (const line of site.lines) {
      const where = [line.equipmentLabel, line.serviceDate && `到場 ${line.serviceDate}`].filter(Boolean).join('　');
      writer.line(`工單 #${line.workOrderNumber}　服務單第 ${line.sheetVersionNo} 版　${KIND_LABELS[line.kind]}　${line.description}${where ? `　${where}` : ''}`);
      if (line.kind === ADJUSTMENT_KIND) {
        writer.line(`　　調整金額 ${money(line.receivable)}　${line.note}`);
        continue;
      }
      const quantity = `${line.quantity}${line.unit ?? ''} × ${money(line.unitPrice)}`;
      writer.line(
        line.covered
          ? `　　${quantity}　標準金額 ${money(line.standardAmount)}　${line.note}`
          : `　　${quantity}　標準金額 ${money(line.standardAmount)}　應收 ${money(line.receivable)}`,
      );
    }
    writer.line(`據點小計　應收 ${money(site.subtotal)}`, 11);
  }
  writer.gap();
  writer.line(`合計應收：新台幣 ${money(view.totalReceivable)} 元（含稅）`, 13);
  return doc.save();
}
