import { AsyncLocalStorage } from 'node:async_hooks';

// Persist the stop latch in the same SQLite transaction as the interrupted tasks.
// A generation follows async operations so late results cannot revive an old run.
export function createExecutionControl(db, RequestError) {
  db.exec('CREATE TABLE IF NOT EXISTS execution_control (id INTEGER PRIMARY KEY CHECK(id=1), stopped_at TEXT, affected INTEGER NOT NULL)');
  const row = db.prepare('SELECT stopped_at, affected FROM execution_control WHERE id=1').get();
  const write = db.prepare('INSERT OR REPLACE INTO execution_control(id,stopped_at,affected) VALUES(1,?,?)');
  const scope = new AsyncLocalStorage();
  let generation = new AbortController();
  let stoppedAt = row?.stopped_at ?? null;
  let affected = row?.affected ?? 0;
  const reason = () => new RequestError(409, '已停止全部任务。请先恢复调度，再重试需要继续的任务。');
  if (stoppedAt) generation.abort(reason());
  const signal = () => scope.getStore() ?? generation.signal;
  return {
    signal,
    checkWrite() { scope.getStore()?.throwIfAborted(); },
    get paused() { return stoppedAt !== null; },
    snapshot(busy) { return {paused:stoppedAt !== null, stopping:stoppedAt !== null && busy, stoppedAt, affected}; },
    run(action, extra) {
      const current = signal();
      current.throwIfAborted();
      return scope.run(extra ? AbortSignal.any([current,extra]) : current, action);
    },
    stop(markTasks) {
      if (stoppedAt) return;
      const at = new Date().toISOString();
      db.exec('BEGIN IMMEDIATE');
      try {
        const count = markTasks(at, reason().message);
        write.run(at, count);
        db.exec('COMMIT');
        stoppedAt = at;
        affected = count;
      } catch (error) {
        db.exec('ROLLBACK');
        throw error;
      }
      generation.abort(reason());
    },
    resume(busy) {
      if (!stoppedAt) return;
      if (busy) throw new RequestError(409, '正在等待已停止的执行退出，请稍后恢复。');
      write.run(null, 0);
      generation = new AbortController();
      stoppedAt = null;
      affected = 0;
    },
  };
}
