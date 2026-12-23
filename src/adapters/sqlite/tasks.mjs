import { assertStateDirectory } from '../storage-boundary.mjs';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

export function openTasks(stateDir) {
  assertStateDirectory(stateDir);
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  // This independent lock database releases its exclusive lock even on process death.
  const lock = new DatabaseSync(join(stateDir, 'instance.sqlite'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
  } catch (error) {
    lock.close();
    throw new Error('已有控制进程正在使用这个状态目录。', { cause: error });
  }
  let db;
  try {
    db = new DatabaseSync(join(stateDir, 'tasks.sqlite'));
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL; CREATE TABLE IF NOT EXISTS tasks (id TEXT PRIMARY KEY, data TEXT NOT NULL)');
  } catch (error) {
    db?.close();
    lock.close();
    throw error;
  }
  const upsert = db.prepare('INSERT INTO tasks(id, data) VALUES(?, ?) ON CONFLICT(id) DO UPDATE SET data=excluded.data');
  const byId = db.prepare('SELECT data FROM tasks WHERE id=?');
  const androidBindings = db.prepare(`SELECT DISTINCT json_extract(data,'$.workspace') AS workspace,
    json_extract(data,'$.androidHandoff.projectId') AS projectId FROM tasks WHERE json_extract(data,'$.androidHandoff.projectId') IS NOT NULL`);
  const listRows = db.prepare("SELECT data FROM tasks ORDER BY json_extract(data, '$.updatedAt') DESC, rowid DESC");
  const nextRow = db.prepare(`SELECT data FROM tasks WHERE json_extract(data, '$.status')='queued'
    AND coalesce(json_extract(data, '$.route'),'quick') != 'android-qa'
    AND (json_extract(data, '$.androidHandoff') IS NULL OR json_extract(data, '$.androidHandoff.owner')=?)
    AND (json_extract(data, '$.multi.capabilityId') IS NULL OR
         json_extract(data, '$.multi.capabilityId') IN (SELECT value FROM json_each(?)))
    ORDER BY json_extract(data, '$.updatedAt'), rowid LIMIT 1`);
  return {db, upsert, byId, androidBindings, listRows, nextRow, close() {
    try { db.close(); } finally { lock.close(); }
  }};
}
