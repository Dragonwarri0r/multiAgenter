import { digest } from './graph.mjs';

// Workspace membership persists across tasks. Each new task resolves its own Git baselines.
export function createWorkspaces(db, resolveGit, RequestError) {
  db.exec('CREATE TABLE IF NOT EXISTS workspaces (id TEXT PRIMARY KEY, name TEXT NOT NULL, modules TEXT NOT NULL)');
  const read = db.prepare('SELECT id,name,modules FROM workspaces WHERE id=?');
  const all = db.prepare('SELECT id,name,modules FROM workspaces ORDER BY name,id');
  const insert = db.prepare('INSERT OR IGNORE INTO workspaces(id,name,modules) VALUES(?,?,?)');
  const decode = row => ({ ...row, modules: JSON.parse(row.modules) });
  const invalid = message => { throw new RequestError(400, message); };
  return {
    list: () => all.all().map(decode),
    async bind(input, project) {
      const stored = input.workspaceId && read.get(input.workspaceId);
      if (input.workspaceId && !stored) invalid('所选工作区不存在。');
      const modules = stored ? decode(stored).modules : input.modules;
      if (!Array.isArray(modules) || modules.length < 2 || modules.length > 12) invalid('多线工作区需要绑定 2 至 12 个工程。');
      const ids = new Set();
      for (const module of modules) {
        if (!module || typeof module.id !== 'string' || !/^[a-z][a-z0-9-]{0,39}$/.test(module.id) || ids.has(module.id)) invalid('工程标识需唯一，使用小写英文、数字和连字符。');
        ids.add(module.id);
      }
      let bindings;
      try {
        bindings = await Promise.all(modules.map(async m => {
          const { workspace, baseline, projectSource, bootstrap } = await resolveGit(m.path);
          if (bootstrap) invalid('框架自举必须独立发单，不能与业务工程组队。');
          return { id:m.id, path:workspace, baseline, ...(projectSource ? {projectSource} : {}) };
        }));
      } catch (e) { invalid(e.message); }
      if (new Set(bindings.map(m => m.path)).size !== bindings.length) invalid('一个 Git 工程不能绑定为多条工程线。');
      if (input.workspaceName && typeof input.workspaceName !== 'string') invalid('工作区名称无效。');
      const name = stored?.name || (input.workspaceName || project).trim();
      if (!name || name.length > 160) invalid('工作区名称无效。');
      const locations = bindings.map(({ id, path, projectSource }) => ({ id, path:projectSource ? 'project:' + projectSource.id : path }));
      const id = stored?.id || 'ws-' + digest(JSON.stringify([name,[...locations].sort((a,b) => a.id.localeCompare(b.id))])).slice(0,24);
      // Registration is a separate operation so malformed tasks cannot create a half-bound space.
      const alignOrder = order => {
        const rank = new Map(order.map((module, index) => [module.id,index]));
        bindings.sort((left,right) => rank.get(left.id) - rank.get(right.id));
      };
      const existing = read.get(id);
      if (existing) alignOrder(decode(existing).modules);
      return { id, name, modules:bindings, register() {
        insert.run(id, name, JSON.stringify(locations));
        alignOrder(decode(read.get(id)).modules);
      } };
    }
  };
}
