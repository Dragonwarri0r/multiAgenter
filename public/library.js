function libraryLink(pin, kind, label) {
  const a = element('a','design-source',label);
  a.href = '/api/tasks/' + encodeURIComponent(pin.sourceId) + '/library/' + pin.generation + '/' + kind;
  a.target = '_blank';
  a.rel = 'noopener';
  return a;
}

function archiveLinks(pin) {
  const links = element('div','library-links');
  links.append(libraryLink(pin,'feature','功能文件'),libraryLink(pin,'experience','经验 v' + pin.version),
    libraryLink(pin,'index','工作集目录'));
  return links;
}

function taskLibraryPanel(task) {
  const panel = element('details','ws-panel library-panel');
  const title = element('summary','',task.status === 'delivered' ? '功能归档与项目经验' : '规划引用的项目经验');
  panel.append(title);
  for (const pin of task.experience || []) {
    const row = element('p','library-row');
    row.append(libraryLink(pin,'experience',pin.title + ' · v' + pin.version),element('span','field-help','规划输入'));
    panel.append(row);
  }
  if (task.status !== 'delivered' || task.androidHandoff?.sourceId) return panel;
  const box = element('div','library-content');
  panel.append(box);
  let loaded = false;
  let draft;
  const url = '/api/tasks/' + encodeURIComponent(task.id) + '/library';
  async function load() {
    box.textContent = '正在读取项目归档…';
    try {
      const result = await api(url); draft = result.draft;
      display(result.archive);
    }
    catch (e) {
      box.replaceChildren(element('p','error',describeError(e)),wsButton('重试',load));
    }
  }
  function display(pin) {
    box.replaceChildren();
    if (pin) {
      box.append(archiveLinks(pin),element('p','',pin.applies),element('p','library-practice',pin.practice),
        wsButton('修订经验',() => edit(pin),'ws-text-action'));
      const where = element('details','library-location');
      where.append(element('summary','','文件位置'),
        element('code','','docspace/projects/' + pin.scope + '/g' + String(pin.generation).padStart(8,'0') + '/'));
      for (const kinds of [['brief','feature'],['experience'],['index','workset']]) {
        const row = element('div','library-folder');
        const path = pin.files[kinds[0]].path;
        const folder = element('code','',path.slice(0,path.lastIndexOf('/')+1));
        folder.title = folder.textContent;
        const links = element('div','library-links');
        for (const kind of kinds) {
          const file = pin.files[kind].path;
          const a = libraryLink(pin,kind,file.split('/').at(-1));
          a.title = file; links.append(a);
        }
        row.append(folder,links); where.append(row);
      }
      box.append(where);
    } else edit(null);
  }
  function edit(pin) {
    const editor = element('form','revision-form');
    const applies = element('textarea'), practice = element('textarea');
    for (const [input,label,value,limit,rows] of [
      [applies,'适用条件',pin?.applies ?? draft?.applies,240,2],[practice,'可复用做法',pin?.practice ?? draft?.practice,1600,3],
    ]) {
      input.value = value || ''; input.maxLength = limit; input.required = true; input.rows = rows;
      const field = element('label','',label); field.append(input); editor.append(field);
    }
    const save = element('button','primary','保存到项目归档'); save.type = 'submit';
    const cancel = wsButton('取消',() => {if (pin) {display(pin); box.querySelector('button')?.focus();} else {panel.open=false; title.focus();}});
    const message = element('p','field-help','代码位置、候选版本和验证依据随经验一起归档。');
    message.setAttribute('role','status');
    const actions = element('div','library-links'); actions.append(save,cancel);
    editor.append(message,actions);
    editor.addEventListener('submit',async e => {
      e.preventDefault();
      if (save.disabled) return;
      save.disabled = cancel.disabled = true; message.textContent = '正在固定交付文件与工作集…';
      const values = {applies:applies.value.trim(),practice:practice.value.trim(),baseVersion:pin?.version || 0};
      try {
        const {archive} = await api(url,values);
        display({...archive,practice:values.practice}); box.querySelector('a')?.focus();
      } catch (err) {
        message.textContent = describeError(err); save.disabled = cancel.disabled = false;
      }
    });
    box.replaceChildren(editor); if (pin) applies.focus();
  }
  panel.addEventListener('toggle',() => { if (panel.open && !loaded) { loaded = true; load(); } });
  return panel;
}

async function showLibraryDirectory(body) {
  const entry = element('section','ws-directory-entry');
  entry.append(element('h3','','项目经验'));
  body.prepend(entry);
  try {
    const {records} = await api('/api/library');
    if (!records.length) { entry.append(element('p','field-help','可从已交付的来源任务归档经验。')); return; }
    const search = element('input','library-search'); search.type = 'search';
    search.placeholder = '搜索项目、功能、代码入口或适用条件'; search.setAttribute('aria-label',search.placeholder);
    const list = element('div');
    function filter() {
      const query = search.value.trim().toLowerCase().split(/\s+/);
      list.replaceChildren();
      for (const pin of records.filter(r => query.every(q=>[r.title,r.project,r.applies,...r.locations.map(l=>l.path)].join(' ').toLowerCase().includes(q)))) {
        const item = element('div','library-entry');
        const source = element('button','ws-text-action',pin.title);
        source.addEventListener('click',() => {
          const task = (tasks || []).find(t => t.id === pin.sourceId);
          if (task) {byId('workspace-dialog').close(); openTask(task);}
        });
        item.append(pin.external ? libraryLink(pin,'feature',pin.title) : source,
          element('p','field-help',pin.project + ' · ' + pin.applies),archiveLinks(pin));
        list.append(item);
      }
      if (!list.childElementCount) list.append(element('p','field-help','没有匹配的经验。'));
    }
    search.addEventListener('input',filter); entry.append(search,list); filter();
  } catch (e) { entry.append(element('p','error',describeError(e))); }
}

let libraryChoices = [];
let choiceSequence = 0;
async function updateLibraryChoices() {
  const sequence = ++choiceSequence;
  const select = byId('library-source'), route = byId('delivery-route').value;
  const current = select.value;
  const savedSpace = workspaceCatalog.workspaces.find(s => s.id === byId('multi-workspace').value);
  const paths = route === 'multi' ? (savedSpace?.modules.map(m => m.path) ||
    [...byId('multi-modules').querySelectorAll('[data-module-field="path"]')].map(i => i.value.trim())) : [form.elements.workspace.value.trim().replace(/\/+$/, '')];
  const scopes = new Set();
  if (androidHandoffSelected()) scopes.add('android-' + byId('android-handoff-project').value);
  else if (libraryChoices.length) {
    if (route === 'multi' && savedSpace) scopes.add(savedSpace.id);
    for (const path of [...paths].filter(Boolean)) {
      const source = typeof registeredSource === 'function' && registeredSource(path);
      if (source) {
        scopes.add('project-' + source.id);
        paths.push(...source.aliases);
      }
    }
    for (const path of new Set(paths.filter(Boolean))) {
      const hash = await crypto.subtle.digest('SHA-256',new TextEncoder().encode(path));
      scopes.add('repo-' + Array.from(new Uint8Array(hash).slice(0,12),x => x.toString(16).padStart(2,'0')).join(''));
    }
  }
  if (sequence !== choiceSequence) return;
  const matches = libraryChoices.filter(pin => scopes.has(pin.scope) || scopes.has(pin.repository));
  byId('library-choice').hidden = select.disabled = route === 'android-qa' || !matches.length;
  const auto = element('option','','自动匹配适用经验'); auto.value = ''; select.replaceChildren(auto);
  for (const pin of matches) {
    const option = element('option','',pin.title + ' · v' + pin.version); option.value = pin.sourceId; option.dataset.ref = pin.ref;
    select.append(option);
  }
  select.value = matches.some(p => p.sourceId === current) ? current : '';
}
async function loadLibraryChoices() {
  libraryChoices = []; updateLibraryChoices();
  try { libraryChoices = (await api('/api/library')).records; updateLibraryChoices(); }
  catch { /* Automatic selection is also checked server-side when the task is submitted. */ }
}
document.addEventListener('DOMContentLoaded',() => {
  form.addEventListener('change',e => { if (e.target.id !== 'library-source') updateLibraryChoices(); });
  form.addEventListener('focusin',e => { if (e.target.id !== 'library-source') updateLibraryChoices(); });
});
