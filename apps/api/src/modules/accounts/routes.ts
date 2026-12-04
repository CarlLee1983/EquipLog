import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth, requireRole, type AuthEnv } from '../auth/middleware';
import { MIN_PASSWORD_LENGTH } from '../auth/password';
import { ROLES } from '../auth/roles';
import type { AuthDeps } from '../auth/service';
import {
  AccountError,
  acceptInvitation,
  changeRoles,
  disableAccount,
  inviteAccount,
  listProviderAccounts,
  type AccountErrorCode,
} from './service';
import type { AccountRow } from './repository';

const roles = z
  .array(z.enum(ROLES))
  .min(1)
  .transform((list) => [...new Set(list)]);
const inviteBody = z.object({
  email: z.string().trim().toLowerCase().email(),
  name: z.string().trim().min(1),
  roles,
});
const acceptBody = z.object({ token: z.string().min(1), password: z.string().min(MIN_PASSWORD_LENGTH) });
const changeRolesBody = z.object({ roles });

const STATUS: Record<AccountErrorCode, 404 | 409> = {
  email_taken: 409,
  last_owner: 409,
  invalid_invitation: 404,
  account_not_found: 404,
};

const accountView = (a: AccountRow) => ({
  id: a.id,
  email: a.email,
  name: a.name,
  roles: a.roles,
  disabledAt: a.disabledAt,
  createdAt: a.createdAt,
});

export function accountRoutes(deps: AuthDeps) {
  const app = new Hono<AuthEnv>();
  const ownerOnly = [requireAuth(deps), requireRole()] as const;
  const actorOf = (auth: { providerId: string; account: { id: string } }) => ({
    providerId: auth.providerId,
    accountId: auth.account.id,
  });

  app.onError((error, c) => {
    if (error instanceof AccountError) return c.json({ error: error.code }, STATUS[error.code]);
    throw error;
  });

  app.get('/', ...ownerOnly, async (c) => {
    const accounts = await listProviderAccounts(deps, c.get('auth').providerId);
    return c.json({ accounts: accounts.map(accountView) });
  });

  app.post('/invitations', ...ownerOnly, async (c) => {
    const body = inviteBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'invalid_request' }, 400);
    const { invitation, token } = await inviteAccount(deps, actorOf(c.get('auth')), body.data);
    return c.json(
      {
        invitation: {
          id: invitation.id,
          email: invitation.email,
          name: invitation.name,
          roles: invitation.roles,
          expiresAt: invitation.expiresAt,
        },
        token,
      },
      201,
    );
  });

  // 受邀者還沒有帳號，不需登入；權杖本身就是憑證。
  app.post('/invitations/accept', async (c) => {
    const body = acceptBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'invalid_request' }, 400);
    const account = await acceptInvitation(deps, body.data);
    return c.json({ account: accountView(account) }, 201);
  });

  app.patch('/:id', ...ownerOnly, async (c) => {
    const body = changeRolesBody.safeParse(await c.req.json().catch(() => null));
    if (!body.success) return c.json({ error: 'invalid_request' }, 400);
    const account = await changeRoles(deps, actorOf(c.get('auth')), c.req.param('id'), body.data.roles);
    return c.json({ account: accountView(account) });
  });

  app.post('/:id/disable', ...ownerOnly, async (c) => {
    const account = await disableAccount(deps, actorOf(c.get('auth')), c.req.param('id'));
    return c.json({ account: accountView(account) });
  });

  return app;
}
