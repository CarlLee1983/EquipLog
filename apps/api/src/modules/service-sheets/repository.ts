import type { Tx } from '../../db/client';
import type { SheetSnapshot } from './snapshot';

export interface SignedInfo {
  signedAt: Date;
  signer: { name: string; phone: string | null; role: string | null };
  signatureFileId: string | null;
  /** 在現場收簽名的技師。 */
  signedBy: string;
  /** 簽收當下凍結的 A4 PDF。 */
  pdfFileId: string;
}

export interface SheetRow {
  id: string;
  workOrderId: string;
  versionNo: number;
  snapshot: SheetSnapshot;
  contentHash: string;
  createdBy: string;
  createdAt: Date;
  /** null 即未簽收。 */
  signed: SignedInfo | null;
}

const toSheet = (row: Record<string, any>): SheetRow => ({
  id: row.id,
  workOrderId: row.work_order_id,
  versionNo: row.version_no,
  snapshot: row.snapshot,
  contentHash: row.content_hash,
  createdBy: row.created_by,
  createdAt: row.created_at,
  signed:
    row.signed_at === null
      ? null
      : {
          signedAt: row.signed_at,
          signer: { name: row.signer_name, phone: row.signer_phone, role: row.signer_role },
          signatureFileId: row.signature_file_id,
          signedBy: row.signed_by,
          pdfFileId: row.pdf_file_id,
        },
});

export async function insertVersion(
  tx: Tx,
  v: { providerId: string; workOrderId: string; versionNo: number; snapshot: SheetSnapshot; contentHash: string; createdBy: string; createdAt: Date },
): Promise<SheetRow> {
  const [row] = await tx`
    INSERT INTO service_sheet_versions (provider_id, work_order_id, version_no, snapshot, content_hash, created_by, created_at)
    VALUES (${v.providerId}, ${v.workOrderId}, ${v.versionNo}, ${v.snapshot}::jsonb, ${v.contentHash}, ${v.createdBy}, ${v.createdAt})
    RETURNING *`;
  return toSheet(row);
}

/** 只有未簽收的版本改得動（已簽收的由資料庫 trigger 擋下）。 */
export async function updateDraft(tx: Tx, id: string, snapshot: SheetSnapshot, contentHash: string): Promise<void> {
  await tx`UPDATE service_sheet_versions SET snapshot = ${snapshot}::jsonb, content_hash = ${contentHash} WHERE id = ${id}`;
}

export async function markSigned(
  tx: Tx,
  id: string,
  s: { signedAt: Date; signer: SignedInfo['signer']; signatureFileId: string | null; signedBy: string; pdfFileId: string },
): Promise<void> {
  await tx`
    UPDATE service_sheet_versions SET signed_at = ${s.signedAt}, signer_name = ${s.signer.name}, signer_phone = ${s.signer.phone},
      signer_role = ${s.signer.role}, signature_file_id = ${s.signatureFileId}, signed_by = ${s.signedBy}, pdf_file_id = ${s.pdfFileId}
    WHERE id = ${id}`;
}

export async function findVersion(tx: Tx, id: string): Promise<SheetRow | null> {
  const [row] = await tx`SELECT * FROM service_sheet_versions WHERE id = ${id}`;
  return row ? toSheet(row) : null;
}

export async function latestVersion(tx: Tx, workOrderId: string): Promise<SheetRow | null> {
  const [row] = await tx`SELECT * FROM service_sheet_versions WHERE work_order_id = ${workOrderId} ORDER BY version_no DESC LIMIT 1`;
  return row ? toSheet(row) : null;
}

/** 工單最後簽收的版本（版次最大且已簽收）；計費明細從它產生。 */
export async function latestSignedVersion(tx: Tx, workOrderId: string): Promise<SheetRow | null> {
  const [row] = await tx`
    SELECT * FROM service_sheet_versions WHERE work_order_id = ${workOrderId} AND signed_at IS NOT NULL ORDER BY version_no DESC LIMIT 1`;
  return row ? toSheet(row) : null;
}

export async function listVersions(tx: Tx, workOrderId: string): Promise<SheetRow[]> {
  const rows = await tx`SELECT * FROM service_sheet_versions WHERE work_order_id = ${workOrderId} ORDER BY version_no`;
  return rows.map(toSheet);
}
