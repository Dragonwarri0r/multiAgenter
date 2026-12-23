// Only the baseline verifier produces checks. The host binds them to the pinned candidate trees.
export const verifierSchema = 'workspace.integration/v1';
export const receiptSchema = 'workspace.integration.receipt/v1';

export function validateChecks(payload, modules) {
  // The first v1 examples only emitted {checks}. Never silently interpret a future version.
  if (payload?.schemaVersion !== undefined && payload.schemaVersion !== verifierSchema)
    throw new Error('不支持的验收器输出版本。');
  const checks = payload?.checks;
  if (!Array.isArray(checks) || !checks.length || !checks.every(c => typeof c?.id === 'string' && c.id.trim() &&
      c.id === c.id.trim() && !/[\x00-\x1f\x7f]/.test(c.id) &&
      typeof c.passed === 'boolean' && typeof c.detail === 'string' && c.detail.trim()) ||
      new Set(checks.map(c => c.id.normalize('NFC'))).size !== checks.length) throw new Error('基线验收器必须返回有唯一 id、布尔 passed 与证据说明的 checks。');
  const members = new Set(modules.map(module => module.id));
  return checks.map(({ id, passed, detail, affectedModules }) => {
    if (affectedModules === undefined) return { id, passed, detail };
    if (!Array.isArray(affectedModules) || new Set(affectedModules).size !== affectedModules.length ||
        (passed && affectedModules.length) || !affectedModules.every(member => members.has(member))) {
      throw new Error('验收器只能为失败断言标注本工作区有效且唯一的受影响工程。');
    }
    return { id, passed, detail, affectedModules };
  });
}
