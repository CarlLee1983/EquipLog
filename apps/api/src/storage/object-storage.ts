import { S3Client } from 'bun';

/** 物件儲存的最小介面：寫入與簽發短效下載網址。下載一律先經 API 檢查權限，再發簽名網址（ADR 0001、規格「租戶隔離」）。 */
export interface ObjectStorage {
  put(key: string, bytes: Uint8Array, contentType: string): Promise<void>;
  /** 簽發 GET 網址；有效秒數由呼叫端決定，到期後同一網址失效。 */
  presignGet(key: string, expiresInSeconds: number): string;
}

export interface S3Config {
  /** API 連 S3 用的端點（compose 內是 http://minio:9000）。 */
  endpoint: string;
  /** 簽進網址的端點：瀏覽器要連得到，簽名涵蓋主機名，所以不能用內部端點簽。 */
  publicEndpoint: string;
  bucket: string;
  accessKey: string;
  secretKey: string;
}

export function createS3Storage(config: S3Config): ObjectStorage {
  const credentials = { accessKeyId: config.accessKey, secretAccessKey: config.secretKey, bucket: config.bucket };
  const internal = new S3Client({ ...credentials, endpoint: config.endpoint });
  const external = new S3Client({ ...credentials, endpoint: config.publicEndpoint });
  return {
    async put(key, bytes, contentType) {
      await internal.write(key, bytes, { type: contentType });
    },
    presignGet(key, expiresInSeconds) {
      return external.presign(key, { method: 'GET', expiresIn: expiresInSeconds });
    },
  };
}
