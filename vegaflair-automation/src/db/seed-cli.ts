import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Env } from '../types.js';
import { LocalFsObjectStore } from '../adapters/fs-storage.js';
import { applyMigrationsFromDir, NodeSqliteD1Database } from './d1-node-adapter.js';
import { seedSyntheticPrototypeData } from './seed.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const projectRoot = path.resolve(__dirname, '..', '..');
const localDataDir = path.join(projectRoot, '.local-data');

async function run() {
  const d1 = new NodeSqliteD1Database(path.join(localDataDir, 'vegaflair.db'));
  applyMigrationsFromDir(d1, path.join(projectRoot, 'migrations'));
  const env: Env = {
    DB: d1.asD1(),
    LOCAL_BACKUP_STORE: new LocalFsObjectStore(path.join(localDataDir, 'r2-backups'), 'local_encrypted_r2_sim'),
    LOCAL_DOCUMENT_STORE: new LocalFsObjectStore(path.join(localDataDir, 'uploads'), 'memory_sim'),
    SIMULATION_MODE: 'true',
  };
  const res = await seedSyntheticPrototypeData(env);
  console.log(res.message);
  d1.close();
}

run().catch((e) => {
  console.error(e);
  process.exit(1);
});
