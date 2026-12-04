import { Hono } from 'hono';
import { z } from 'zod';
import { requireAuth, requireRole, type AuthEnv } from '../auth/middleware';
import type { AuthDeps } from '../auth/service';
import {
  FileError,
  MAX_FILE_BYTES,
  getFileUrl,
  uploadFile,
  type FileDeps,
  type FileErrorCode,
} from './service';

const STATUS: Record<FileErrorCode, 400 | 404 | 409 | 413 | 415> = {
  file_not_found: 404,
  file_conflict: 409,
  unsupported_type: 415,
  file_too_large: 413,
  empty_file: 400,
};

const fileId = z.string().uuid();
const invalidRequest = { error: 'invalid_request' } as const;

export function fileRoutes(deps: FileDeps & Pick<AuthDeps, 'sessionTtlMs'>) {
  const app = new Hono<AuthEnv>();

  app.onError((error, c) => {
    if (error instanceof FileError) return c.json({ error: error.code }, STATUS[error.code]);
    throw error;
  });

  // 現場拍照的技師與櫃檯上傳；對帳人員不需要。
  app.put('/:id', requireAuth(deps), requireRole('counter', 'technician'), async (c) => {
    const id = fileId.safeParse(c.req.param('id'));
    if (!id.success) return c.json(invalidRequest, 400);
    if (Number(c.req.header('content-length')) > MAX_FILE_BYTES) throw new FileError('file_too_large');
    const contentType = (c.req.header('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
    const bytes = new Uint8Array(await c.req.arrayBuffer());
    const { file, created } = await uploadFile(deps, c.get('auth').providerId, { id: id.data, contentType, bytes });
    return c.json({ file }, created ? 201 : 200);
  });

  // 簽名網址只在權限檢查後簽發；任何登入角色都能取（細分到「只有被指派的技師」留給工單相關的票）。
  app.get('/:id/url', requireAuth(deps), async (c) => {
    const id = fileId.safeParse(c.req.param('id'));
    if (!id.success) throw new FileError('file_not_found');
    return c.json(await getFileUrl(deps, c.get('auth').providerId, id.data));
  });

  return app;
}
