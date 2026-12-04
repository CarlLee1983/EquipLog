import fontkit from '@pdf-lib/fontkit';
import { PDFDocument, rgb, type PDFFont, type PDFPage } from 'pdf-lib';

const FONT_PATH = new URL('../../assets/fonts/NotoSansTC-Regular.ttf', import.meta.url);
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
export const formatTime = (value: string | Date) => taipeiTime.format(new Date(value));

/**
 * 建立 A4 文件並嵌入繁中字型。generatedAt 只寫進 PDF 的建立時間中繼資料，讓同樣的輸入得到同樣的位元組。
 */
export async function createPdfWriter(title: string, generatedAt: Date): Promise<{ doc: PDFDocument; writer: Writer }> {
  const doc = await PDFDocument.create({ updateMetadata: false });
  doc.registerFontkit(fontkit);
  const font = await doc.embedFont(await loadFont(), { subset: true });
  doc.setTitle(title);
  doc.setProducer('巡機簿');
  doc.setCreationDate(generatedAt);
  doc.setModificationDate(generatedAt);
  return { doc, writer: new Writer(doc, font) };
}

/** 由上往下排字，逐字量寬折行，頁面用完自動換頁。 */
export class Writer {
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
