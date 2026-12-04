// PROTOTYPE 假資料：依 Notion 規劃「清水店那台冰箱又不冷了」情境虛構
export const today = '2026-12-05'
export const customers = [
  { id: 'C1', name: '好食堂餐飲股份有限公司', taxId: '12345678' },
  { id: 'C2', name: '阿明小吃店（好食堂梧棲加盟）', taxId: '87654321' },
]
export const sites = [
  { id: 'S1', customerId: 'C1', name: '好食堂 清水店', address: '台中市清水區中山路 100 號', phone: '04-2622-1111',
    contacts: [{ name: '王小姐', role: '店長', phone: '0912-111-222' }, { name: '小李', role: '早班', phone: '0933-333-444' }] },
  { id: 'S2', customerId: 'C1', name: '好食堂 沙鹿店', address: '台中市沙鹿區光華路 50 號', phone: '04-2662-2222',
    contacts: [{ name: '張先生', role: '店長', phone: '0922-555-666' }] },
  { id: 'S3', customerId: 'C2', name: '好食堂 梧棲店', address: '台中市梧棲區文化路 8 號', phone: '04-2656-3333',
    contacts: [{ name: '阿明', role: '加盟主', phone: '0955-777-888' }] },
]
export const equipment = [
  { id: 'E1', siteId: 'S1', kind: '冷藏櫃', brand: '大同', model: 'RF-400 四門', serial: 'TD2301-0087', aliases: ['大冰箱', '前面那台'], location: '廚房入口左側', color: '#7fb3d5' },
  { id: 'E2', siteId: 'S1', kind: '冷藏櫃', brand: '大同', model: 'RF-400 四門', serial: 'TD2301-0091', aliases: ['後面冰箱'], location: '後場洗碗區旁', color: '#a9cce3' },
  { id: 'E3', siteId: 'S1', kind: '冷凍櫃', brand: '瑞興', model: 'SF-200 臥式', serial: '', aliases: ['冰淇淋櫃', '冷凍櫃'], location: '外場櫃台下', color: '#d6eaf8' },
  { id: 'E4', siteId: 'S2', kind: '冷藏櫃', brand: '大同', model: 'RF-400 四門', serial: 'TD2207-0012', aliases: ['大冰箱'], location: '廚房', color: '#7fb3d5' },
  { id: 'E5', siteId: 'S2', kind: '製冰機', brand: 'Hoshizaki', model: 'IM-45', serial: 'HZ45-99120', aliases: ['製冰機'], location: '吧台後', color: '#e8daef' },
  { id: 'E6', siteId: 'S3', kind: '冷藏櫃', brand: '瑞興', model: 'RS-300 三門', serial: '', aliases: ['冰箱'], location: '廚房', color: '#a3e4d7' },
]
// 每台設備的最近處置（跨工單）
export const history = [
  { equipmentId: 'E1', date: '2026-11-02', workOrder: 'W-1188', tech: '陳師傅', summary: '門封條老化，更換門封條 ×1', completed: true },
  { equipmentId: 'E1', date: '2026-03-20', workOrder: 'W-0950', tech: '林師傅', summary: '定保：清潔冷凝器', completed: true },
  { equipmentId: 'E2', date: '2026-08-15', workOrder: 'W-1102', tech: '林師傅', summary: '冷媒不足，補 R134a 300g', completed: true },
  { equipmentId: 'E3', date: '2026-12-01', workOrder: 'W-1207', tech: '陳師傅', summary: '結霜嚴重，壓縮機待料', completed: false },
  { equipmentId: 'E4', date: '2026-10-10', workOrder: 'W-1150', tech: '陳師傅', summary: '溫控器更換', completed: true },
]
export const openWorkOrders = [
  { id: 'W-1207', siteId: 'S1', status: '暫停：待料', equipmentIds: ['E3'], summary: '冷凍櫃結霜，壓縮機待料（追蹤 12/08）' },
]
export const technicians = ['陳師傅', '林師傅', '黃師傅']

const norm = (s) => (s || '').toLowerCase().replace(/[-\s]/g, '')
export function siteMatches(q) {
  const words = (q || '').split(/\s+/).map(norm).filter(Boolean); if (!words.length) return []
  const siteText = (s) => norm([s.name, s.address, s.phone, ...s.contacts.map((c) => c.phone + c.name)].join(' '))
  return sites.filter((s) => words.every((w) => siteText(s).includes(w) || equipment.some((e) => e.siteId === s.id && equipmentText(e).includes(w))))
}
export const equipmentText = (e) => norm([e.kind, e.brand, e.model, e.serial, e.location, ...e.aliases].join(' '))
export const equipmentOf = (siteId) => equipment.filter((e) => e.siteId === siteId)
export const historyOf = (eid) => history.filter((h) => h.equipmentId === eid).sort((a, b) => b.date.localeCompare(a.date))
export const openOf = (siteId) => openWorkOrders.filter((w) => w.siteId === siteId)
export const customerOf = (site) => customers.find((c) => c.id === site.customerId)
export function reworkHint(eid) {
  const days = (d) => (new Date(today) - new Date(d)) / 86400000
  return history.find((h) => h.equipmentId === eid && h.completed && days(h.date) <= 90)
}
