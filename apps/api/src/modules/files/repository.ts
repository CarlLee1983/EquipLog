import type { Tx } from '../../db/client';

export interface FileRow {
  id: string;
  contentType: string;
  sizeBytes: number;
  sha256: string;
}

const toFile = (row: Record<string, any>): FileRow => ({
  id: row.id,
  contentType: row.content_type,
  sizeBytes: row.size_bytes,
  sha256: row.sha256,
});

export async function findFile(tx: Tx, id: string): Promise<FileRow | null> {
  const [row] = await tx`SELECT id, content_type, size_bytes, sha256 FROM files WHERE id = ${id}`;
  return row ? toFile(row) : null;
}

/** 檔案 id 已存在（含其他維保商用掉的 id）時不寫入並回 null。 */
export async function insertFile(
  tx: Tx,
  file: FileRow & { providerId: string; createdAt: Date },
): Promise<FileRow | null> {
  const [row] = await tx`
    INSERT INTO files (id, provider_id, content_type, size_bytes, sha256, created_at)
    VALUES (${file.id}, ${file.providerId}, ${file.contentType}, ${file.sizeBytes}, ${file.sha256}, ${file.createdAt})
    ON CONFLICT (id) DO NOTHING
    RETURNING id, content_type, size_bytes, sha256`;
  return row ? toFile(row) : null;
}
