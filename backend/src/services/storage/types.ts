export interface UploadTarget {
  url: string;
  method: 'PUT';
  headers: Record<string, string>;
  expiresAt: string;
}
export interface StorageProvider {
  readonly name: string;
  createUploadTarget(key: string, mimeType: string, size: number): Promise<UploadTarget>;
  createDownloadUrl(key: string, filename: string, mimeType?: string): Promise<string>;
  head(key: string): Promise<{ size: number } | null>;
  readHead(key: string, bytes: number): Promise<Buffer>;
  downloadToFile(key: string, destPath: string): Promise<void>;
  delete(key: string): Promise<void>;
}
