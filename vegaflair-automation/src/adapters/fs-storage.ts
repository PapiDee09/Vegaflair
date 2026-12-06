import fs from 'node:fs';
import path from 'node:path';
import type { ObjectStoreAdapter } from '../types.js';

export class LocalFsObjectStore implements ObjectStoreAdapter {
  public readonly mode: ObjectStoreAdapter['mode'];
  private readonly rootDir: string;

  constructor(rootDir: string, mode: ObjectStoreAdapter['mode'] = 'local_encrypted_r2_sim') {
    this.rootDir = path.resolve(rootDir);
    this.mode = mode;
    fs.mkdirSync(this.rootDir, { recursive: true });
  }

  private resolveSafePath(key: string): string {
    const safeKey = key.replace(/^\/+/, '').replace(/\.\./g, '_');
    const full = path.resolve(this.rootDir, safeKey);
    if (!full.startsWith(this.rootDir)) {
      throw new Error('Invalid storage key path');
    }
    return full;
  }

  async put(key: string, data: Uint8Array): Promise<void> {
    const filePath = this.resolveSafePath(key);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, data);
  }

  async get(key: string): Promise<Uint8Array | null> {
    const filePath = this.resolveSafePath(key);
    if (!fs.existsSync(filePath)) return null;
    return new Uint8Array(fs.readFileSync(filePath));
  }

  async list(prefix = ''): Promise<string[]> {
    const results: string[] = [];
    const walk = (dir: string, relBase: string) => {
      if (!fs.existsSync(dir)) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const rel = relBase ? `${relBase}/${entry.name}` : entry.name;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, rel);
        } else if (rel.startsWith(prefix)) {
          results.push(rel);
        }
      }
    };
    walk(this.rootDir, '');
    return results.sort();
  }

  async delete(key: string): Promise<void> {
    const filePath = this.resolveSafePath(key);
    if (fs.existsSync(filePath)) {
      fs.unlinkSync(filePath);
    }
  }
}
