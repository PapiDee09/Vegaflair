import type { R2Bucket } from '@cloudflare/workers-types';
import type { ObjectStoreAdapter, Env } from '../types.js';

export class MemoryObjectStore implements ObjectStoreAdapter {
  public readonly mode: ObjectStoreAdapter['mode'];
  private readonly store = new Map<string, Uint8Array>();

  constructor(mode: ObjectStoreAdapter['mode'] = 'local_encrypted_r2_sim') {
    this.mode = mode;
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    this.store.set(key, new Uint8Array(data));
  }

  async get(key: string): Promise<Uint8Array | null> {
    const found = this.store.get(key);
    return found ? new Uint8Array(found) : null;
  }

  async list(prefix = ''): Promise<string[]> {
    return Array.from(this.store.keys())
      .filter((k) => k.startsWith(prefix))
      .sort();
  }

  async delete(key: string): Promise<void> {
    this.store.delete(key);
  }
}

export class CloudflareR2ObjectStore implements ObjectStoreAdapter {
  public readonly mode = 'cloudflare_r2' as const;
  constructor(private readonly bucket: R2Bucket) {}

  async put(key: string, data: Uint8Array, metadata?: Record<string, string>): Promise<void> {
    await this.bucket.put(key, data, {
      customMetadata: metadata,
    });
  }

  async get(key: string): Promise<Uint8Array | null> {
    const obj = await this.bucket.get(key);
    if (!obj) return null;
    return new Uint8Array(await obj.arrayBuffer());
  }

  async list(prefix = ''): Promise<string[]> {
    const listed = await this.bucket.list({ prefix });
    return listed.objects.map((o) => o.key).sort();
  }

  async delete(key: string): Promise<void> {
    await this.bucket.delete(key);
  }
}

const fallbackMemoryBackups = new MemoryObjectStore('local_encrypted_r2_sim');
const fallbackMemoryDocs = new MemoryObjectStore('memory_sim');

export function resolveBackupStore(env: Env): ObjectStoreAdapter {
  if (env.BACKUPS_BUCKET) {
    return new CloudflareR2ObjectStore(env.BACKUPS_BUCKET);
  }
  if (env.LOCAL_BACKUP_STORE) {
    return env.LOCAL_BACKUP_STORE;
  }
  return fallbackMemoryBackups;
}

export function resolveDocumentStore(env: Env): ObjectStoreAdapter {
  if (env.DOCUMENTS_BUCKET) {
    return new CloudflareR2ObjectStore(env.DOCUMENTS_BUCKET);
  }
  if (env.LOCAL_DOCUMENT_STORE) {
    return env.LOCAL_DOCUMENT_STORE;
  }
  return fallbackMemoryDocs;
}
