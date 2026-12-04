export interface Identity {
  account: { id: string; email: string; name: string; roles: string[] };
  provider: { id: string; name: string };
}

export async function send(method: string, path: string, body?: unknown): Promise<Response> {
  return fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body === undefined ? undefined : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

/** 目前登入者；未登入回 null。 */
export async function fetchMe(): Promise<Identity | null> {
  const res = await send('GET', '/api/auth/me');
  if (res.status === 401) return null;
  if (!res.ok) throw new Error(`取得登入資訊失敗（${res.status}）`);
  return (await res.json()) as Identity;
}

/** 帳密正確回身分，帳密不符回 null。 */
export async function login(email: string, password: string): Promise<Identity | null> {
  const res = await send('POST', '/api/auth/login', { email, password });
  if (res.status === 401) return null;
  if (!res.ok) throw new Error(`登入失敗（${res.status}）`);
  return (await res.json()) as Identity;
}

export async function logout(): Promise<void> {
  await send('POST', '/api/auth/logout');
}
