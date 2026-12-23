let registered = [], checkedProject, projectRequest = 0;
const registeredSource = raw => {
  const path = raw.trim().replace(/\/+$/,'');
  return registered.find(p=>p.workspace === path || p.aliases.includes(path) || path === 'project:' + p.id);
};
function projectSummary(p) {
  return [p.version,p.baseline.slice(0,8),'外部导入','源码交付'].filter(Boolean).join(' · ');
}
function projectPanel(p,full = false) {
  const panel = element('section','project-panel');
  const head = element('div','library-links');
  head.append(element('strong','',p.name + (p.version ? ' ' + p.version : '')),element('code','',p.baseline.slice(0,10)),
    element('span','source-tag','外部导入'));
  panel.append(head);
  if (full) {
    const status = element('p',p.ready ? 'project-ready' : 'error',p.ready
      ? '原工程与基线一致' + (p.priorVersion ? ' · 上次快照 ' + p.priorVersion : '')
      : p.problems.join('。'));
    panel.append(status);
  }
  panel.append(element('p','project-gap','可交付源码 · 独立真机计划未登记'));
  const links = element('div','library-links');
  links.append(libraryLink(p,'feature','工程档案'),libraryLink(p,'experience','复用经验'));
  for (const [label,card] of [['最近源码',p.lastSource],['上次验收',p.lastAccepted]]) {
    if (!card) continue;
    const link = element('a','design-source',label+' '+card.commit.slice(0,8));
    link.title = card.title;
    link.href = '/#task=' + card.id;
    link.target = '_blank';
    link.rel = 'noopener';
    links.append(link);
  }
  panel.append(links);
  const more = element('details','library-location');
  more.append(element('summary','',p.models + ' 个模型资源 · ' + p.evidence + ' 份历史证据与路径'));
  if (!p.lastAccepted) more.append(element('p','field-help','暂无独立验收通过的提交。'));
  more.append(element('p','field-help','原工程'),element('code','',p.source),
    element('p','field-help','开发快照'),element('code','',p.workspace));
  const evidence = element('div','library-links');
  for (const item of p.evidenceFiles || []) {
    const link = element('a','design-source',item.path.split('/').at(-1));
    link.title = item.path + ' · ' + item.sha256;
    link.href = '/api/projects/' + p.id + '/' + p.generation + '/evidence/' + item.sha256;
    link.target = '_blank';
    link.rel = 'noopener';
    evidence.append(link);
  }
  more.append(evidence);
  panel.append(more);
  return panel;
}

async function showProjectDirectory(container) {
  const entry = element('section','ws-directory-entry');
  entry.hidden = true;
  container.prepend(entry);
  try {
    const {projects} = await api('/api/projects');
    if (!projects.length) return;
    entry.hidden = false;
    entry.append(element('h3','','开发基线'));
    for (const p of projects) {
      const holder = element('div','field-help',p.name + ' · 正在核对清单…');
      entry.append(holder);
      api('/api/projects/'+p.id+'/check').then(data=>holder.replaceChildren(projectPanel(data,true)))
        .catch(e=>{holder.textContent=describeError(e);});
    }
  } catch (e) { entry.hidden = false; entry.append(element('p','error',describeError(e))); }
}

function chooseSource(p) {
  form.elements.project.value = p.name;
  form.elements.workspace.value = p.source;
  updateProjectCheck();
  updateLibraryChoices();
}
async function loadProjectPresets() {
  const holder = byId('project-presets');
  holder.replaceChildren();
  registered = [];
  updateProjectCheck();
  try { registered = (await api('/api/projects')).projects; }
  catch { return; } // The controller still checks registered bindings on submit.
  byId('registered-paths').replaceChildren(...registered.map(p=>new Option(p.name,p.source)));
  for (const p of registered) {
    const button = element('button','ws-text-action',p.name + (p.version ? ' · ' + p.version : ''));
    button.type = 'button';
    button.addEventListener('click',()=>chooseSource(p));
    holder.append(button);
  }
  const selected = registered.find(p=>p.name === form.elements.project.value);
  if (selected && !form.elements.workspace.value && byId('delivery-route').value !== 'multi') chooseSource(selected);
  else { updateProjectCheck(); updateLibraryChoices(); }
}

async function updateProjectCheck() {
  const request = ++projectRequest;
  const box = byId('project-check'), route = byId('delivery-route').value;
  const visible = route !== 'multi' && !androidHandoffSelected();
  const project = visible && registeredSource(form.elements.workspace.value);
  checkedProject = undefined;
  byId('project-presets').hidden = !visible || !registered.length;
  byId('android-handoff-toggle').hidden = byId('android-handoff').disabled || !['quick','standard','auto'].includes(route) || Boolean(project);
  byId('workspace-help').hidden = !visible || Boolean(project);
  box.hidden = !project;
  if (!project) return;
  box.replaceChildren(element('p','field-help','正在核对源码、模型与基线…'));
  try {
    const data = await api('/api/projects/' + project.id + '/check');
    if (request !== projectRequest) return;
    checkedProject = data;
    box.replaceChildren(projectPanel(data,true));
    if (form.elements.workspace.value !== data.source)
      box.prepend(element('p','field-help','该目录已关联原工程，将使用下方登记的开发快照。'));
  } catch (e) {
    if (request === projectRequest) box.replaceChildren(element('p','error',describeError(e)));
  }
}

function projectSubmission() {
  const source = registeredSource(form.elements.workspace.value);
  if (!source) return {};
  if (checkedProject?.id !== source.id) throw new Error('请等待工程预检完成。');
  if (!checkedProject.ready) throw new Error('原工程与登记基线不一致，核对清单后再发单。');
  if (byId('delivery-route').value === 'android-qa') throw new Error('该工程缺少独立验收计划。');
  return {projectRevision:checkedProject.revision};
}
document.addEventListener('DOMContentLoaded',()=>{
  form.elements.project.addEventListener('change',()=>{
    const selected = registered.find(p=>p.name === form.elements.project.value);
    if (selected && !form.elements.workspace.value && byId('delivery-route').value !== 'multi') chooseSource(selected);
  });
  form.elements.workspace.addEventListener('input',()=>{updateProjectCheck();updateLibraryChoices();});
  for (const id of ['delivery-route','android-handoff']) byId(id).addEventListener('change',updateProjectCheck);
});
