import { todayInTaipei } from '../maintenance/due-dates';
import type { WorkOrderView } from '../work-orders/service';
import type { AuthorizationStatus } from './kinds';
import type { QuoteView } from './service';

const AUTHORIZATION_LABELS: Record<AuthorizationStatus, string> = {
  approved: '已授權',
  declined: '客戶不同意',
  unauthorized: '未授權',
};

const escapeHtml = (text: string) =>
  text.replace(/[&<>"']/g, (char) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

const money = (amount: number) => amount.toLocaleString('en-US');

/**
 * 可列印的 A4 報價單（版面先求簡單，等試點單據比對）。內容是工單建立時的據點與客戶快照加上指定版本的項目；
 * 每個項目標出授權狀態，未授權的一眼看得出來。所有文字都做 HTML 跳脫。
 */
export function renderQuoteSheet(workOrder: WorkOrderView, quote: QuoteView): string {
  const customer = workOrder.customer;
  const rows = quote.lines
    .map(
      (line) => `<tr>
<td>${line.position}</td><td>${escapeHtml(line.name)}</td><td class="num">${line.quantity}</td><td>${escapeHtml(line.unit ?? '')}</td>
<td class="num">${money(line.unitPrice)}</td><td class="num">${money(line.amount)}</td>
<td class="${line.authorization}">${AUTHORIZATION_LABELS[line.authorization]}</td>
</tr>`,
    )
    .join('\n');
  return `<!doctype html>
<html lang="zh-Hant">
<head>
<meta charset="utf-8">
<title>報價單 #${workOrder.number}</title>
<style>
@page { size: A4; margin: 15mm; }
body { font-family: sans-serif; font-size: 11pt; }
h1 { font-size: 18pt; margin: 0 0 4mm; }
dl { display: grid; grid-template-columns: max-content 1fr; gap: 1mm 4mm; margin: 0 0 6mm; }
dt { color: #555; }
dd { margin: 0; }
table { width: 100%; border-collapse: collapse; }
th, td { border: 1px solid #999; padding: 2mm; text-align: left; }
.num { text-align: right; }
.unauthorized { font-weight: bold; color: #b00020; }
.declined { color: #b00020; }
tfoot td { font-weight: bold; }
</style>
</head>
<body>
<h1>報價單</h1>
<dl>
<dt>工單編號</dt><dd>${workOrder.number}</dd>
<dt>報價版本</dt><dd>第 ${quote.version} 版（${todayInTaipei(quote.createdAt)}）${quote.version === quote.currentVersion ? '' : '，非最新版本'}</dd>
<dt>據點</dt><dd>${escapeHtml(workOrder.site.name)}　${escapeHtml(workOrder.site.address)}</dd>
<dt>客戶</dt><dd>${customer ? escapeHtml(customer.invoiceTitle ?? customer.brandName) : '客戶待確認'}${customer?.taxId ? `（統編 ${escapeHtml(customer.taxId)}）` : ''}</dd>
</dl>
<table>
<thead><tr><th>#</th><th>項目</th><th>數量</th><th>單位</th><th>單價</th><th>金額</th><th>授權</th></tr></thead>
<tbody>
${rows}
</tbody>
<tfoot><tr><td colspan="5">合計（新台幣元）</td><td class="num">${money(quote.total)}</td><td></td></tr></tfoot>
</table>
</body>
</html>
`;
}
