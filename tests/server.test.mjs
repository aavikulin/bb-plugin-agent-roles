import test from 'node:test';
import assert from 'node:assert/strict';
import plugin from '../server.ts';

async function start(store, tasks) {
  let handlers;
  let configure;
  let dispatch;
  let mention;
  const bb = {
    log: { warn() {} },
    sdk: { plugins: { callRpc: async ({pluginId, method, input, outputSchema}) => {
      assert.equal(pluginId, 'tasks');
      return outputSchema.parse(await tasks(method, input));
    } } },
    storage: { kv: {
      get: async key => structuredClone(store.get(key)),
      set: async (key, value) => { store.set(key, structuredClone(value)); },
    } },
    agents: { configure: callback => { configure = callback; } },
    experimental_hooks: { on: (_name, callback) => { dispatch = callback; } },
    ui: { registerMentionProvider: provider => { mention = provider; } },
    rpc: { register: (_contract, methods) => { handlers = methods; } },
    realtime: { publish: () => {} },
  };
  await plugin(bb);
  return { handlers, dispatch, mention, instructions: threadId => configure({ thread: { id: threadId } }).instructions };
}

const developer = { id: 'developer', name: 'Developer', description: '', instructions: 'Build software.' };

test('selection and instructions survive a plugin restart', async () => {
  const store = new Map();
  const first = await start(store);
  await first.handlers.save({ role: developer, mode: 'create' });
  await first.handlers.select({ threadId: 'thread-1', roleId: developer.id });
  assert.match(first.instructions('thread-1'), /Build software/);
  assert.equal(first.instructions('thread-2'), undefined);
  const restarted = await start(store);
  assert.equal((await restarted.handlers.selection({ threadId: 'thread-1' })).roleId, developer.id);
  assert.match(restarted.instructions('thread-1'), /Build software/);
});

test('deleting a role clears all its assignments, including after recreation', async () => {
  const store = new Map();
  const first = await start(store);
  await first.handlers.save({ role: developer, mode: 'create' });
  await first.handlers.select({ threadId: 'a', roleId: developer.id });
  await first.handlers.select({ threadId: 'b', roleId: developer.id });
  await first.handlers.remove({ id: developer.id });
  await first.handlers.save({ role: developer, mode: 'create' });
  const restarted = await start(store);
  for (const threadId of ['a', 'b']) {
    assert.equal((await restarted.handlers.selection({ threadId })).roleId, null);
    assert.equal(restarted.instructions(threadId), undefined);
  }
});

test('unknown roles cannot be assigned and existing assignments remain intact', async () => {
  const { handlers } = await start(new Map());
  await handlers.save({ role: developer, mode: 'create' });
  await handlers.select({ threadId: 'a', roleId: developer.id });
  await assert.rejects(handlers.select({ threadId: 'a', roleId: 'missing' }), /Role not found/);
  assert.equal((await handlers.selection({ threadId: 'a' })).roleId, developer.id);
});

test('duplicate creation and editing a deleted role are rejected', async () => {
  const { handlers } = await start(new Map());
  await handlers.save({ role: developer, mode: 'create' });
  await assert.rejects(handlers.save({ role: { ...developer, instructions: 'Overwrite' }, mode: 'create' }), /already exists/);
  assert.equal((await handlers.list()).roles[0].instructions, developer.instructions);
  await handlers.remove({ id: developer.id });
  await assert.rejects(handlers.save({ role: developer, mode: 'edit', original: developer }), /not found/);
  assert.deepEqual((await handlers.list()).roles, []);
});

test('stale edits cannot overwrite a newer role', async () => {
  const { handlers } = await start(new Map());
  await handlers.save({ role: developer, mode: 'create' });
  const newer = { ...developer, instructions: 'New instructions' };
  await handlers.save({ role: newer, original: developer, mode: 'edit' });
  await assert.rejects(handlers.save({ role: { ...developer, name: 'Stale' }, original: developer, mode: 'edit' }), /changed since editing/);
  assert.deepEqual((await handlers.list()).roles, [newer]);
});

test('new thread role mention supplies context and persists its selection', async () => {
  const store = new Map();
  const first = await start(store);
  await first.handlers.save({ role: developer, mode: 'create' });
  assert.match(first.mention.resolve('developer').context, /Build software/);
  const ctx = { thread: { id: 'new-thread', status: 'pending' }, input: { blocks: [{ type: 'text', mentions: [{ resource: { kind: 'plugin', pluginId: 'agent-roles', itemId: 'role:developer' } }] }] } };
  assert.deepEqual(await first.dispatch(ctx), { action: 'proceed' });
  assert.match(first.instructions('new-thread'), /Build software/);
  const restarted = await start(store);
  assert.equal((await restarted.handlers.selection({ threadId: 'new-thread' })).roleId, 'developer');
});

test('missing role mention rejects dispatch rather than silently losing role', async () => {
  const first = await start(new Map());
  const ctx = { thread: { id: 'new-thread', status: 'pending' }, input: { blocks: [{ type: 'text', mentions: [{ resource: { kind: 'plugin', pluginId: 'agent-roles', itemId: 'role:missing' } }] }] } };
  assert.equal((await first.dispatch(ctx)).action, 'reject');
  assert.throws(() => first.mention.resolve('missing'), /не найдена/);
});

const review = { id: 'code-reviewer', name: 'Code Reviewer', description: '', instructions: 'Review only.' };
function delegation() {
  return {
    thread: { id: 'thr_worker', status: 'pending' },
    project: { id: 'proj_test' },
    origin: 'plugin', originPluginId: 'tasks',
    input: { blocks: [], text: '# JOB-2 · Test\n\n## Description\n\nrole:code-reviewer\n# JOB-1 · Another task' },
  };
}

async function setupTasks(labelIds, parent = null) {
  const projectId = 'tracker';
  const store = new Map();
  const requests = [];
  const task = { id: 'child', key: 'JOB-2', projectId, labelIds, parentTaskId: parent ? 'parent' : null };
  const replies = {
    getTaskByKey: { task },
    getTask: { task: { id: 'parent', key: 'JOB-1', projectId, labelIds: parent, parentTaskId: null } },
    listProjects: { projects: [{ id: projectId, linkedBbProjectId: 'proj_test' }] },
    listLabels: { labels: ['bug', 'role:developer', 'role:code-reviewer', 'role:gone', 'role:'].map(name =>
      ({ id: 'id-' + name, projectId, name })) },
  };
  const api = await start(store, (method, input) => {
    requests.push({ method, input });
    return replies[method];
  });
  for (const role of [developer, review]) await api.handlers.save({ mode: 'create', role });
  return { ...api, store, requests, replies };
}

test('Tasks delegation persists the role before configuration and keeps it on queued retries', async () => {
  const api = await setupTasks(['id-bug', 'id-role:developer']);
  const ctx = delegation();
  assert.equal((await api.dispatch(ctx)).action, 'proceed');
  assert.deepEqual(api.requests[0], { method: 'getTaskByKey', input: { taskKey: 'JOB-2' } });
  assert.match(api.instructions(ctx.thread.id), /Build software/);
  api.replies.getTaskByKey.task.labelIds = ['id-role:code-reviewer'];
  const restarted = await start(api.store);
  assert.equal((await restarted.dispatch(ctx)).action, 'proceed');
  assert.equal((await restarted.handlers.selection({ threadId: ctx.thread.id })).roleId, developer.id);
});

test('a subtask inherits only without a role label, its own role overrides the parent', async () => {
  const api = await setupTasks(['id-bug'], ['id-role:developer']);
  const ctx = delegation();
  assert.equal((await api.dispatch(ctx)).action, 'proceed');
  assert.match(api.instructions(ctx.thread.id), /Build software/);
  assert.deepEqual(api.requests.at(-1), { method: 'getTask', input: { taskId: 'parent' } });
  const override = await setupTasks(['id-role:code-reviewer'], ['id-role:developer']);
  assert.equal((await override.dispatch(ctx)).action, 'proceed');
  assert.match(override.instructions(ctx.thread.id), /Review only/);
  assert.ok(!override.requests.some(r => r.method === 'getTask'));
});

test('only pending Tasks delegations look up roles, text alone never assigns one', async () => {
  const api = await setupTasks(['id-bug']);
  const ctx = delegation();
  for (const change of [{origin:'user', originPluginId:null}, {originPluginId:'other'}, {thread:{...ctx.thread, status:'active'}}]) {
    assert.equal((await api.dispatch({ ...ctx, ...change })).action, 'proceed');
  }
  assert.equal(api.requests.length, 0);
  assert.equal((await api.dispatch(ctx)).action, 'proceed');
  assert.equal(api.instructions(ctx.thread.id), undefined);
});

test('multiple, missing or malformed roles stop delegation without falling back to the parent', async () => {
  for (const [ids, message] of [
    [['id-role:developer', 'id-role:code-reviewer'], /одну метку/],
    [['id-role:gone'], /gone/],
    [['id-role:'], /Исправьте/],
    [['deleted-label'], /изменились/],
  ]) {
    const api = await setupTasks(ids, ['id-role:developer']);
    const result = await api.dispatch(delegation());
    assert.equal(result.action, 'reject');
    assert.match(result.message, message);
    assert.equal(api.store.has('assignments'), false);
  }
});

test('wrong project, invalid parent, changed prompt and RPC failure cannot assign a role', async () => {
  const api = await setupTasks([], ['id-role:developer']);
  const ctx = delegation();
  assert.equal((await api.dispatch({ ...ctx, project: { id: 'proj_wrong' } })).action, 'reject');
  assert.equal((await api.dispatch({ ...ctx, input: { text: 'skip\n' + ctx.input.text, blocks: [] } })).action, 'reject');
  api.replies.getTask.task.projectId = 'another';
  assert.equal((await api.dispatch(ctx)).action, 'reject');
  api.replies.listLabels = {};
  assert.equal((await api.dispatch(ctx)).action, 'reject');
  assert.equal(api.store.has('assignments'), false);
});
