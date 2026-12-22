import test from 'node:test';
import assert from 'node:assert/strict';
import plugin from '../server.ts';

async function start(store) {
  let handlers;
  let configure;
  const bb = {
    storage: { kv: {
      get: async key => structuredClone(store.get(key)),
      set: async (key, value) => { store.set(key, structuredClone(value)); },
    } },
    agents: { configure: callback => { configure = callback; } },
    rpc: { register: (_contract, methods) => { handlers = methods; } },
    realtime: { publish: () => {} },
  };
  await plugin(bb);
  return { handlers, instructions: threadId => configure({ thread: { id: threadId } }).instructions };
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
