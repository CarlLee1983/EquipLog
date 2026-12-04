// 各模組 routes 共用的小工具。
/** 請求內容不是合法 JSON 時回 null，交給各路由的 zod 驗證回 400。 */
export const readJson = (c: { req: { json(): Promise<unknown> } }) => c.req.json().catch(() => null);

/** 操作者：登入者所屬的維保商與帳號。 */
export const actorOf = (auth: { providerId: string; account: { id: string } }) => ({ providerId: auth.providerId, accountId: auth.account.id });
