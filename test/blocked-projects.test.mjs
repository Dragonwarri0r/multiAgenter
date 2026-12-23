import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { setImmediate as settle } from 'node:timers/promises';
import { runInNewContext } from 'node:vm';

const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
const script = readFileSync(new URL('../public/app.js', import.meta.url), 'utf8');
const lanes = ['confirm', 'active', 'blocked', 'delivered'];

class Element extends EventTarget {
  constructor(tagName) {
    super();
    this.tagName = tagName;
    this.dataset = {};
    this.children = [];
    this.value = '';
  }

  append(...children) {
    this.children.push(...children);
  }

  replaceChildren(...children) {
    this.children = children;
    if (this.tagName === 'select') this.value = children[0]?.value ?? '';
  }
}

function loadBoard(initialTasks) {
  const elements = new Map();
  for (const match of html.matchAll(/<(\w+)\b([^>]*\sid="([^"]+)"[^>]*)>([^<]*)/g)) {
    const [, tag, attributes, id, text] = match;
    const element = new Element(tag);
    element.checked = /\schecked\b/.test(attributes);
    element.hidden = /\shidden\b/.test(attributes);
    element.textContent = text.trim();
    elements.set(id, element);
  }
  const get = id => elements.get(id);
  const document = Object.assign(new EventTarget(), {
    getElementById: get,
    createElement: tag => new Element(tag),
    querySelector: () => new Element('main'),
    querySelectorAll: () => [],
  });
  let snapshot = initialTasks;
  let tick;
  runInNewContext(script, {
    document,
    window: new EventTarget(),
    location: { hash: '' },
    Option: class {
      constructor(text, value) { this.text = text; this.value = value; }
    },
    fetch: async path => {
      assert.equal(path, '/api/tasks');
      return { ok: true, json: async () => ({ tasks: snapshot }) };
    },
    setInterval(callback) { tick = callback; },
  }, { filename: 'public/app.js' });

  return {
    get,
    async poll(nextTasks) {
      snapshot = nextTasks;
      tick();
      await settle();
    },
  };
}

function taskIds(node) {
  if (node.dataset.task) return [node.dataset.task];
  return node.children.flatMap(taskIds);
}

function assertBoard(board, expected) {
  for (const [index, lane] of lanes.entries()) {
    const ids = expected[index];
    assert.deepEqual(taskIds(board.get(lane + '-items')), ids, lane + ' tasks');
    assert.equal(String(board.get(lane + '-count').textContent), String(ids.length), lane + ' count');
  }
}

function task(id, project, status) {
  return { id, project, status, title: id, updatedAt: '2026-11-27T00:00:00Z' };
}

test('首次读取空列表后显示空状态，加载期间保留勾选', async () => {
  const board = loadBoard([]);
  const checkbox = board.get('blocked-projects-only');
  const empty = board.get('blocked-projects-empty');
  checkbox.checked = true;
  checkbox.dispatchEvent(new Event('change'));
  assert.equal(empty.hidden, true);
  await settle();
  assert.equal(checkbox.checked, true);
  assert.equal(empty.hidden, false);
  assertBoard(board, [[], [], [], []]);
});

test('阻塞项目保留四栏全部任务，与所选项目取交集，并随轮询更新', async () => {
  const tasks = [
    task('a-confirm', '甲', 'awaiting_approval'), task('a-active', '甲', 'implementing'),
    task('a-blocked', '甲', 'blocked'), task('a-done', '甲', 'delivered'),
    task('b-active', '乙', 'planning'), task('c-done', '丙', 'delivered'),
  ];
  const board = loadBoard(tasks);
  await settle();
  const checkbox = board.get('blocked-projects-only');
  const project = board.get('project-filter');
  const empty = board.get('blocked-projects-empty');
  const toggle = checked => {
    checkbox.checked = checked;
    checkbox.dispatchEvent(new Event('change'));
  };
  const select = name => {
    assert.ok(project.children.some(option => option.value === name), '项目选项 ' + name);
    project.value = name;
    project.dispatchEvent(new Event('change'));
  };

  assert.equal(checkbox.checked, false);
  assert.equal(empty.hidden, true);
  assertBoard(board, [['a-confirm'], ['a-active', 'b-active'], ['a-blocked'], ['a-done', 'c-done']]);
  toggle(true);
  assertBoard(board, [['a-confirm'], ['a-active'], ['a-blocked'], ['a-done']]);
  assert.equal(empty.hidden, true);

  select('乙');
  assertBoard(board, [[], [], [], []]);
  assert.equal(empty.hidden, false);
  assert.match(empty.textContent, /没有阻塞项目/);
  toggle(false);
  assertBoard(board, [[], ['b-active'], [], []]);
  assert.equal(empty.hidden, true);

  select('甲');
  toggle(true);
  const nextTasks = tasks.map(item => item.id === 'a-blocked' ? { ...item, status: 'delivered' } : item);
  await board.poll([...nextTasks, task('b-blocked', '乙', 'blocked')]);
  assert.equal(project.value, '甲');
  assert.equal(checkbox.checked, true);
  assertBoard(board, [[], [], [], []]);
  assert.equal(empty.hidden, false);

  select('');
  assertBoard(board, [[], ['b-active'], ['b-blocked'], []]);
  assert.equal(empty.hidden, true);
});
