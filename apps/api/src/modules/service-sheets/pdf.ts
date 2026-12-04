import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, rgb, type PDFFont, type PDFPage } from 'pdf-lib';
import type { SignedInfo } from './repository';
import type { SheetSnapshot, SnapshotEquipment } from './snapshot';

const FONT_PATH = new URL('../../../assets/fonts/NotoSansTC-Regular.ttf', import.meta.url);
const A4: [number, number] = [595.28, 841.89];
const MARGIN = 48;
const BODY_SIZE = 10;
const LINE_HEIGHT = 15;

let fontBytes: Promise<Uint8Array> | undefined;
const loadFont = () => (fontBytes ??= Bun.file(FONT_PATH).bytes());

const taipeiTime = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Asia/Taipei',
  year: 'numeric',
  month: '2-digit',
  day: '2-digit',
  hour: '2-digit',
  minute: '2-digit',
  hourCycle: 'h23',
});
const formatTime = (value: string | Date) => taipeiTime.format(new Date(value));

export interface SheetPdfMeta {
  versionNo: number;
  /** 只寫進 PDF 的建立時間中繼資料，讓同樣的輸入得到同樣的位元組。 */
  generatedAt: Date;
  signed: Pick<SignedInfo, 'signedAt' | 'signer'> | null;
}

const equipmentLabel = (equipment: SnapshotEquipment | undefined, id: string) =>
  [equipment?.aliases[0], equipment?.brand, equipment?.model, equipment?.location].filter(Boolean).join(' ') || id.slice(0, 8);

/** 把服務單版本的凍結內容印成 A4 PDF；內容只來自快照，不讀任何現況資料（所以補印不會套用現價）。 */
export async function renderServiceSheetPdf(snapshot: SheetSnapshot, meta: SheetPdfMeta): Promise<Uint8Array> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(await loadFont(), { subset: true });
  doc.setTitle(`服務單 #${snapshot.workOrder.number} 第 ${meta.versionNo} 版`);
  doc.setProducer('巡機簿');
  doc.setCreationDate(meta.generatedAt);
  doc.setModificationDate(meta.generatedAt);

  const writer = new Writer(doc, font);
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

/** 由上往下排字，逐字量寬折行，頁面用完自動換頁。 */
class Writer {
  private page: PDFPage;
  private y: number;

  constructor(
    private readonly doc: PDFDocument,
    private readonly font: PDFFont,
  ) {
    this.page = this.newPage();
    this.y = A4[1] - MARGIN;
  }

  private newPage(): PDFPage {
    return this.doc.addPage(A4);
  }

  gap(): void {
    this.y -= LINE_HEIGHT / 2;
  }

  line(text: string, size = BODY_SIZE): void {
    const maxWidth = A4[0] - MARGIN * 2;
    for (const row of this.wrap(text, size, maxWidth)) {
      const height = Math.max(LINE_HEIGHT, size * 1.4);
      if (this.y - height < MARGIN) {
        this.page = this.newPage();
        this.y = A4[1] - MARGIN;
      }
      this.y -= height;
      this.page.drawText(row, { x: MARGIN, y: this.y, size, font: this.font, color: rgb(0, 0, 0) });
    }
  }

  private wrap(text: string, size: number, maxWidth: number): string[] {
    const rows: string[] = [];
    let current = '';
    for (const char of text) {
      if (current !== '' && this.font.widthOfTextAtSize(current + char, size) > maxWidth) {
        rows.push(current);
        current = char;
      } else {
        current += char;
      }
    }
    rows.push(current);
    return rows;
  }
}
