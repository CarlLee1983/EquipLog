import QRCode from 'qrcode';

/** 一張 A4 排幾份相同的貼紙（2 欄 × 3 列）；印在貼紙紙上裁開即可。 */
export const STICKER_COPIES = 6;

export const QR_SVG_OPTIONS = { type: 'svg', errorCorrectionLevel: 'M', margin: 2 } as const;

/**
 * 可列印的 A4 貼紙頁。QR 的內容只有設備的內部識別碼（票 #18 驗收），不帶品牌、序號、客戶等資料，
 * 貼紙被拍照外流也不洩漏業務資訊；識別碼文字印在 QR 下方，掃不到時可人工輸入。
 */
export async function renderStickerSheet(equipmentId: string): Promise<string> {
  const qr = await QRCode.toString(equipmentId, QR_SVG_OPTIONS);
  const sticker = `<figure class="sticker">${qr}<figcaption>${equipmentId}</figcaption></figure>`;
  return `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<title>設備 QR 貼紙</title>
<style>
@page { size: A4; margin: 10mm; }
body { margin: 0; font-family: monospace; }
.sheet { display: grid; grid-template-columns: repeat(2, 1fr); gap: 4mm; }
.sticker { margin: 0; padding: 4mm; border: 1px dashed #999; text-align: center; break-inside: avoid; }
.sticker svg { width: 70mm; height: 70mm; }
.sticker figcaption { font-size: 8pt; }
</style>
</head>
<body>
<main class="sheet">${sticker.repeat(STICKER_COPIES)}</main>
</body>
</html>
`;
}
