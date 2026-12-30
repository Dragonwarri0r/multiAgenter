import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createController, RequestError } from './controller.mjs';
import { resolveWorkspace as resolveGitWorkspace } from './executor.mjs';
import { readModelContext } from './agents/model-policy.mjs';
import { readDesignAsset } from './p2/design.mjs';
import { readRequirement } from './p2/docspace.mjs';

const assets = new Map([
  ['/', ['index.html', 'text/html']],
  ['/styles.css', ['styles.css', 'text/css']],
  ['/app.js', ['app.js', 'text/javascript']],
  ['/execution-controls.js', ['execution-controls.js', 'text/javascript']],
  ['/android-qa.js', ['android-qa.js', 'text/javascript']],
  ['/workspace.js', ['workspace.js', 'text/javascript']],
  ['/library.js', ['library.js', 'text/javascript']],
  ['/delivery.js', ['delivery.js', 'text/javascript']],
  ['/projects.js', ['projects.js', 'text/javascript']],
  ['/workflow.js', ['workflow.js', 'text/javascript']],
]);

async function readInput(req) {
  if (req.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') {
    throw new RequestError(415, '此操作需要 JSON 请求。');
  }
  let size = 0;
  const chunks = [];
  for await (const chunk of req) {
    size += chunk.length;
    if (size > 96 * 1024) throw new RequestError(413, '任务内容过长。');
    chunks.push(chunk);
  }
  try {
    const input = JSON.parse(Buffer.concat(chunks));
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error();
    return input;
  } catch { throw new RequestError(400, '请求内容需为 JSON 对象。'); }
}

function json(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(payload));
}

export function createRequestHandler({stateDir, controller, readContext = readModelContext}) {
  return async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    try {
      const host = req.headers.host;
      const localPort = req.socket.localPort;
      const allowed = ['localhost', '127.0.0.1'].some(name => host === name + ':' + localPort || (localPort === 80 && host === name));
      if (!allowed || (req.headers.origin && req.headers.origin !== 'http://' + host)) {
        throw new RequestError(403, '请从本机工作台访问。');
      }
      const path = new URL(req.url, 'http://' + host).pathname;
      if (req.method === 'GET' && assets.has(path)) {
        const [name, type] = assets.get(path);
        const content = await readFile(new URL('./public/' + name, import.meta.url));
        res.writeHead(200, { 'Content-Type': type + '; charset=utf-8' });
        res.end(content);
      } else if (req.method === 'GET' && path === '/api/model-context') {
        const cancel = new AbortController();
        res.once('close', () => cancel.abort());
        const context = await readContext({signal:cancel.signal});
        if (!cancel.signal.aborted) json(res, 200, context);
      } else if (req.method === 'GET' && path === '/api/workspaces') {
        json(res, 200, await controller.workspaceDirectory());
      } else if (req.method === 'GET' && path === '/api/delivery/options') {
        json(res,200,await controller.deliveryOptions());
      } else if (req.method === 'GET' && path === '/api/projects') {
        json(res,200,{projects:await controller.registeredProjects()});
      } else if (req.method === 'GET' && /^\/api\/projects\/[a-z][a-z0-9-]{0,47}\/check$/.test(path)) {
        json(res,200,await controller.projectPreflight(path.split('/')[3]));
      } else if (req.method === 'GET' && /^\/api\/projects\/[a-z][a-z0-9-]{0,47}\/[1-9]\d{0,7}\/evidence\/[0-9a-f]{64}$/.test(path)) {
        const [,,,id,generation,,sha] = path.split('/');
        const file = await controller.readProjectEvidence(id,Number(generation),sha);
        res.writeHead(200,{'Content-Type':file.type,'X-Content-SHA256':sha});
        res.end(file.bytes);
      } else if (req.method === 'GET' && /^\/api\/tasks\/[0-9a-f-]+\/acceptance\/frame-average$/.test(path)) {
        json(res,200,await controller.replayAcceptance(path.split('/')[3]));
      } else if (req.method === 'POST' && /^\/api\/tasks\/[0-9a-f-]+\/acceptance$/.test(path)) {
        json(res,200,{task:await controller.reviseAcceptance(path.split('/')[3],await readInput(req))});
      } else if (req.method === 'GET' && path === '/api/library') {
        json(res, 200, {records:await controller.projectLibrary()});
      } else if (['GET','POST'].includes(req.method) && /^\/api\/tasks\/[0-9a-f-]+\/library$/.test(path)) {
        const id = path.split('/')[3];
        json(res,200,req.method === 'POST' ? {archive:await controller.archive(id,await readInput(req))} : await controller.featureArchive(id));
      } else if (req.method === 'GET' && /^\/api\/tasks\/[0-9a-f-]+\/library\/[1-9]\d{0,7}\/(brief|feature|experience|workset|index)$/.test(path)) {
        const [, , , id, , gen, kind] = path.split('/');
        const file = await controller.openArchive(id,Number(gen),kind);
        res.writeHead(200,{'Content-Type':'text/plain; charset=utf-8','X-Content-SHA256':file.digest});
        res.end(file.bytes);
      } else if (req.method === 'GET' && /^\/api\/tasks\/[0-9a-f-]+\/workspace-documents\/(brief|contract|integration)\/[1-9]\d{0,6}$/.test(path)) {
        const [, , , id, , kind, version] = path.split('/');
        const doc = await controller.readWorkspaceDocument(id,kind,Number(version));
        res.writeHead(200, {'Content-Type':'text/markdown; charset=utf-8', 'X-Content-SHA256':doc.digest});
        res.end(doc.body);
      } else if (req.method === 'GET' && /^\/api\/tasks\/[0-9a-f-]+\/integration-history\/qa-[0-9a-f-]+\/(receipt|trace)$/.test(path)) {
        const [, , , id, , runId, kind] = path.split('/');
        const file = await controller.workspaceHistory(id,runId,kind);
        res.writeHead(200,{'Content-Type':'application/json','Content-Disposition':'attachment; filename="'+kind+'.json"',
          ...(file.sha256 ? {'X-Content-SHA256':file.sha256} : {})});
        res.end(file.bytes);
      } else if (req.method === 'GET' && /^\/api\/tasks\/[0-9a-f-]+\/integration-trace$/.test(path)) {
        const trace = await controller.workspaceTrace(path.split('/')[3]);
        res.writeHead(200,{'Content-Type':'application/json','Content-Disposition':'attachment; filename="integration-trace.json"',
          'X-Content-SHA256':trace.sha256});
        res.end(trace.bytes);
      } else if (req.method === 'GET' && /^\/api\/tasks\/[0-9a-f-]+\/integration-receipt$/.test(path)) {
        const task = controller.get(path.split('/')[3]);
        if (!task.multi?.qa) throw new RequestError(404, '尚无集成验收回执。');
        res.setHeader('Content-Disposition', 'attachment; filename="integration-receipt.json"');
        json(res, 200, task.multi.qa);
      } else if (req.method === 'GET' && path === '/api/execution') {
        json(res, 200, {execution:controller.executionState()});
      } else if (req.method === 'POST' && ['/api/execution/stop','/api/execution/resume'].includes(path)) {
        await readInput(req);
        const state = path.endsWith('/stop') ? controller.stopAll() : controller.resumeExecution();
        json(res, 200, {execution:state});
      } else if (req.method === 'GET' && path === '/api/tasks') {
        json(res, 200, { tasks: controller.list(), execution:controller.executionState() });
      } else if (req.method === 'POST' && path === '/api/tasks') {
        json(res, 201, { task: await controller.create(await readInput(req)) });
      } else if (req.method === 'GET' && path === '/api/android-handoff/options') {
        json(res, 200, await controller.androidHandoffOptions());
      } else if (req.method === 'GET' && /^\/api\/tasks\/[0-9a-f-]+\/android-handoff\/manifests\/[1-9]\d{0,6}$/.test(path)) {
        const [, , , id, , , version] = path.split('/');
        const cancel = new AbortController();
        res.once('close', () => cancel.abort());
        const {body, digest} = await controller.readAndroidHandoffManifest(id, Number(version), cancel.signal);
        if (cancel.signal.aborted) return;
        res.writeHead(200, {'Content-Type':'application/json; charset=utf-8', 'X-Content-SHA256':digest});
        res.end(body);
      } else if (req.method === 'GET' && path === '/api/android-devices') {
        json(res, 200, { devices: await controller.discoverAndroidDevices() });
      } else if (req.method === 'POST' && /^\/api\/tasks\/[0-9a-f-]+\/android-run$/.test(path)) {
        const id = path.split('/')[3];
        json(res, 202, { task: await controller.startAndroidRun(id, await readInput(req)) });
      } else if (req.method === 'GET' && /^\/api\/tasks\/[0-9a-f-]+\/android-runs\/[0-9a-f-]+\/(?:apk|evidence\/[^/]+)$/.test(path)) {
        const [, , , taskId, , runId, kind, name] = path.split('/');
        const file = await controller.readAndroidArtifact(taskId, runId, kind === 'apk' ? kind : decodeURIComponent(name));
        res.writeHead(200, { 'Content-Type':file.contentType, 'X-Content-SHA256':file.sha256,
          'Content-Length':file.bytes.length, 'Content-Disposition':(kind === 'apk' ? 'attachment' : 'inline') +
            "; filename*=UTF-8''" + encodeURIComponent(file.filename) });
        res.end(file.bytes);
      } else if (req.method === 'GET' && /^\/api\/tasks\/[0-9a-f-]+\/documents\/(requirement|technical-plan)\/[1-9]\d{0,6}$/.test(path)) {
        const [, , , taskId, , kind, version] = path.split('/');
        const task = controller.get(taskId);
        const records = task.workflow ? [task.workflow.product.artifact, task.plan?.document, ...task.workflow.history.map(h => h.artifact?.document)] : [];
        for (const j of task.lead?.work || []) if (j.kind==='product') records.push(j.artifact);
        const pinned = records.find(doc => doc?.kind === kind && doc.version === Number(version));
        if (!pinned) throw new RequestError(404, '没有这版文档。');
        const doc = await readRequirement({stateDir,taskId,kind,version:Number(version),expectedDigest:pinned.digest});
        res.writeHead(200, { 'Content-Type':'text/markdown; charset=utf-8', 'Content-Disposition':'attachment; filename="' + kind + '-v' + version + '.md"' });
        res.end(doc.body);
      } else if (req.method === 'GET' && /^\/api\/tasks\/[0-9a-f-]+\/designs\/[1-9]\d{0,6}\/(source|preview)$/.test(path)) {
        const [, , , taskId, , version, kind] = path.split('/');
        const task = controller.get(taskId);
        const designs = task.workflow ? [task.workflow.design.artifact, ...task.workflow.history.filter(h => h.stage === 'design').map(h => h.artifact)] : [];
        for (const j of task.lead?.work || []) if (j.kind==='design') designs.push(j.artifact);
        if (!designs.some(art => art?.version === Number(version))) throw new RequestError(404, '没有这版设计稿。');
        try {
          const file = await readDesignAsset({stateDir,taskId,version:Number(version),kind});
          res.writeHead(200, { 'Content-Type': kind === 'preview' ? 'image/png' : 'application/octet-stream',
            ...(kind === 'source' ? {'Content-Disposition': 'attachment; filename="design-v' + version + '.fig"'} : {}) });
          res.end(file.bytes ?? file);
        } catch (e) { if (e.code === 'ENOENT') throw new RequestError(404, '设计文件尚未就绪。'); throw e; }
      } else {
        const match = path.match(/^\/api\/tasks\/([0-9a-f-]+)\/(approve|retry|confirm|confirm-work|replan|revise-design|revise-contract|refresh-acceptance|retest-integration)$/);
        if (!match || req.method !== 'POST') throw new RequestError(404, '没有这个接口。');
        const input = await readInput(req);
        const actions = { approve: () => controller.approve(match[1], input.planVersion, input.actor), retry: () => controller.retry(match[1]),
          replan: () => controller.replan(match[1],input), 'confirm-work': () => controller.confirmWork(match[1],input),
          'retest-integration': () => controller.retestIntegration(match[1],input.runId),
          'refresh-acceptance': () => controller.refreshWorkspaceAcceptance(match[1]),
          'revise-contract': () => controller.reviseContract(match[1],input),
          confirm: () => controller.confirm(match[1], input), 'revise-design': () => controller.reviseDesign(match[1], input) };
        const task = actions[match[2]]();
        json(res, 200, { task });
      }
    } catch (error) {
      if (res.destroyed) return;
      if (!error.status) console.error(error);
      json(res, error.status || 500, { error: error.status ? error.message : '本地控制器出现错误，请查看服务日志。' });
    }
  };
}

export async function startServer(options = {}) {
  const stateDir = resolve(options.stateDir ?? process.env.MULTIAGENTER_STATE_DIR ?? '.multiagenter');
  const port = Number(options.port ?? process.env.PORT ?? 4317);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error('PORT 需要是有效的端口号。');
  let controller, handler;
  const http = createServer((req, res) => handler ? handler(req, res) : res.writeHead(503).end());
  // Acquire the port first. A failed bind must leave any persisted task untouched.
  await new Promise((ok, fail) => { http.once('error', fail); http.listen(port, '127.0.0.1', ok); });
  try {
    controller = createController({ stateDir, executor: options.executor, sdkClient:options.sdkClient, readModelContext:options.readModelContext,
      resolveWorkspace: options.resolveWorkspace ?? resolveGitWorkspace,
      origin:'http://127.0.0.1:' + http.address().port, androidServices: options.androidServices, handoffServices:options.handoffServices,
      multiServices:options.multiServices,
      runTimeoutMs: Number(options.runTimeoutMs ?? process.env.MULTIAGENTER_RUN_TIMEOUT_MS ?? 30 * 60_000) });
    handler = createRequestHandler({stateDir, controller, readContext:options.readModelContext});
  } catch (error) { http.close(); throw error; }
  return {
    url: 'http://127.0.0.1:' + http.address().port,
    async close() {
      const stopped = new Promise(ok => http.close(ok));
      http.closeIdleConnections();
      await stopped;
      await controller.close();
    },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const server = await startServer();
    console.log('项目分发墙 ' + server.url);
    let stopping = false;
    const stop = async () => {
      if (stopping) return;
      stopping = true;
      await server.close();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
  } catch (error) {
    console.error('控制器启动失败。' + error.message);
    process.exitCode = 1;
  }
}
