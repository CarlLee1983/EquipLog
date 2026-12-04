import type { Clock } from '../../clock';
import type { Sql, Tx } from '../../db/client';
import { withProvider } from '../../db/tenant';
import type { ObjectStorage } from '../../storage/object-storage';
import { findFile as findFileRow, insertFile, type FileRow } from './repository';

export const SIGNED_URL_TTL_SECONDS = 300;
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
/** 照片與單據（PDF）；其他類型一律拒收，避免把儲存桶當任意檔案空間。 */
export const ALLOWED_CONTENT_TYPES: readonly string[] = ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'application/pdf'];

export type FileErrorCode = 'file_not_found' | 'file_conflict' | 'unsupported_type' | 'file_too_large' | 'empty_file';

export class FileError extends Error {
  constructor(readonly code: FileErrorCode) {
    super(code);
  }
}

export interface FileDeps {
  sql: Sql;
  clock: Clock;
  storage: ObjectStorage;
}

export type FileView = Pick<FileRow, 'id' | 'contentType' | 'sizeBytes'>;

/** 物件路徑以維保商 id 開頭（規格「租戶隔離」）。 */
const objectKey = (providerId: string, fileId: string) => `${providerId}/files/${fileId}`;

const toView = ({ id, contentType, sizeBytes }: FileRow): FileView => ({ id, contentType, sizeBytes });

/** 給其他模組確認檔案存在（受 RLS 約束，別家維保商的檔案回 null）。 */
export const findFile = (tx: Tx, id: string): Promise<FileView | null> =>
  findFileRow(tx, id).then((file) => (file ? toView(file) : null));

/**
 * 以呼叫端給的檔案 id 冪等上傳：同 id 同內容重送不再寫入；同 id 不同內容、或 id 已被別家維保商用掉，回 file_conflict。
 * 先寫物件再寫紀錄，所以有紀錄的檔案一定讀得到；物件路徑由 id 決定，重送不會留下第二份。
 */
export async function uploadFile(
  deps: FileDeps,
  providerId: string,
  input: { id: string; contentType: string; bytes: Uint8Array },
): Promise<{ file: FileView; created: boolean }> {
  if (!ALLOWED_CONTENT_TYPES.includes(input.contentType)) throw new FileError('unsupported_type');
  if (input.bytes.length === 0) throw new FileError('empty_file');
  if (input.bytes.length > MAX_FILE_BYTES) throw new FileError('file_too_large');
  const sha256 = new Bun.CryptoHasher('sha256').update(input.bytes).digest('hex');
  const candidate: FileRow = { id: input.id, contentType: input.contentType, sizeBytes: input.bytes.length, sha256 };

  const sameContent = (file: FileRow | null) => file?.sha256 === sha256 && file.contentType === input.contentType;
  const existing = await withProvider(deps.sql, providerId, (tx) => findFileRow(tx, input.id));
  if (existing) {
    if (!sameContent(existing)) throw new FileError('file_conflict');
    return { file: toView(existing), created: false };
  }

  await deps.storage.put(objectKey(providerId, input.id), input.bytes, input.contentType);
  const inserted = await withProvider(deps.sql, providerId, async (tx) => {
    const row = await insertFile(tx, { ...candidate, providerId, createdAt: deps.clock.now() });
    return row ?? { raced: await findFileRow(tx, input.id) };
  });
  if ('raced' in inserted) {
    if (!sameContent(inserted.raced)) throw new FileError('file_conflict');
    return { file: toView(inserted.raced!), created: false };
  }
  return { file: toView(inserted), created: true };
}

/** 權限檢查（RLS 之內找得到檔案）通過才簽發；別家維保商的檔案與不存在的檔案同樣回 file_not_found。 */
export async function getFileUrl(deps: FileDeps, providerId: string, id: string): Promise<{ url: string; expiresAt: string }> {
  const file = await withProvider(deps.sql, providerId, (tx) => findFileRow(tx, id));
  if (!file) throw new FileError('file_not_found');
  return {
    url: deps.storage.presignGet(objectKey(providerId, id), SIGNED_URL_TTL_SECONDS),
    expiresAt: new Date(deps.clock.now().getTime() + SIGNED_URL_TTL_SECONDS * 1000).toISOString(),
  };
}
