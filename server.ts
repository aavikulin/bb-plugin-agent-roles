import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const roleSchema = z.object({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(1000),
  instructions: z.string().max(30000),
});
export type Role = z.infer<typeof roleSchema>;

// Tasks attaches its thread only after spawn returns. At dispatch time the
// delegation heading is the only task reference available to other plugins.
const taskResult = z.object({
  task: z.object({
    id: z.string(),
    key: z.string(),
    projectId: z.string(),
    parentTaskId: z.string().nullable(),
    labelIds: z.array(z.string()),
  }).nullable(),
});
const projectList = z.object({
  projects: z.array(z.object({ id: z.string(), linkedBbProjectId: z.string().nullable() })),
});
const labelList = z.object({
  labels: z.array(z.object({ id: z.string(), projectId: z.string(), name: z.string() })),
});

class TaskRoleError extends Error {}

async function taskRole(bb: BbPluginApi, text: string, bbProjectId: string): Promise<string | null> {
  const taskKey = /^# ([A-Z][A-Z0-9]{0,9}-[0-9]+) · /.exec(text)?.[1];
  if (!taskKey) throw new TaskRoleError("Не удалось определить задачу по заголовку Tasks.");

  // Keep the entire lookup inside the dispatch hook's 10 second deadline.
  const options = { pluginId: "tasks", signal: AbortSignal.timeout(6000) };
  const { task } = await bb.sdk.plugins.callRpc({
    ...options, method: "getTaskByKey", input: { taskKey }, outputSchema: taskResult,
  });
  if (!task) throw new TaskRoleError(`Задача ${taskKey} не найдена в Tasks.`);
  const { projectId } = task;
  const [{ projects }, { labels }] = await Promise.all([
    bb.sdk.plugins.callRpc({ ...options, method: "listProjects", input: {}, outputSchema: projectList }),
    bb.sdk.plugins.callRpc({ ...options, method: "listLabels", input: { projectId }, outputSchema: labelList }),
  ]);
  if (!projects.some(p => p.id === projectId && p.linkedBbProjectId === bbProjectId)) {
    throw new TaskRoleError(`Проверьте привязку проекта задачи ${taskKey} к проекту BB.`);
  }
  const names = new Map(labels.filter(l => l.projectId === projectId).map(l => [l.id, l.name]));
  function fromLabels(source: NonNullable<z.infer<typeof taskResult>["task"]>) {
    const matches = source.labelIds.map(id => {
      const name = names.get(id);
      if (name === undefined) throw new TaskRoleError(`Метки ${source.key} изменились. Повторите запуск.`);
      return name;
    }).filter(name => name.startsWith("role:"));
    if (!matches.length) return null;
    if (matches.length > 1) throw new TaskRoleError(`Оставьте одну метку role:<id> у ${source.key}.`);
    const parsed = roleSchema.shape.id.safeParse(matches[0].slice(5));
    if (!parsed.success) throw new TaskRoleError(`Исправьте метку роли у ${source.key}. Пример — role:developer.`);
    return parsed.data;
  }
  const own = fromLabels(task);
  if (own || !task.parentTaskId) return own;
  const { task: parent } = await bb.sdk.plugins.callRpc({
    ...options, method: "getTask", input: { taskId: task.parentTaskId }, outputSchema: taskResult,
  });
  if (!parent || parent.id !== task.parentTaskId || parent.projectId !== projectId) {
    throw new TaskRoleError(`Не удалось проверить родительскую задачу для ${taskKey}.`);
  }
  return fromLabels(parent);
}

export const rpcContract = defineRpcContract({
  list: { input: z.null(), output: z.object({ roles: z.array(roleSchema) }) },
  save: { input: z.discriminatedUnion("mode", [z.object({ role: roleSchema, mode: z.literal("create") }), z.object({ role: roleSchema, mode: z.literal("edit"), original: roleSchema })]), output: roleSchema },
  selection: { input: z.object({ threadId: z.string().min(1) }), output: z.object({ roleId: z.string().nullable() }) },
  select: { input: z.object({ threadId: z.string().min(1), roleId: roleSchema.shape.id.nullable() }), output: z.object({ roleId: z.string().nullable() }) },
  remove: { input: z.object({ id: roleSchema.shape.id }), output: z.object({ removed: z.boolean() }) },
});

export default async function plugin(bb: BbPluginApi) {
  // Each role has its own key, so independent edits do not overwrite the catalogue.
  const indexKey = "role-ids";
  const readIds = async () => (await bb.storage.kv.get<string[]>(indexKey)) ?? [];
  // Serialize catalogue changes within this plugin instance.
  let pending: Promise<unknown> = Promise.resolve();
  function serialized<T>(fn: () => Promise<T>): Promise<T> {
    const next = pending.then(fn, fn);
    pending = next.catch(() => {});
    return next;
  }
  let assignments = (await bb.storage.kv.get<Record<string, string>>("assignments")) ?? {};
  const cachedRoles = new Map<string, Role>();
  for (const id of await readIds()) { const role = await bb.storage.kv.get<Role>(`role:${id}`); if (role) cachedRoles.set(id, role); }
  bb.ui.registerMentionProvider({
    id: "role", label: "Роли", search: () => [],
    resolve: id => {
      const role = cachedRoles.get(id);
      if (!role) throw new Error("Роль не найдена. Выберите другую роль.");
      return { context: `Role: ${role.name}\n\n${role.instructions}` };
    },
  });
  bb.experimental_hooks.on("message.dispatch", async ctx => {
    if (ctx.thread.status !== "pending") return { action: "proceed" };
    const delegated = ctx.origin === "plugin" && ctx.originPluginId === "tasks";
    let roleId: string | null;
    if (delegated) {
      if (assignments[ctx.thread.id]) return { action: "proceed" };
      try {
        roleId = await taskRole(bb, ctx.input.text, ctx.project.id);
      } catch (error) {
        if (error instanceof TaskRoleError) return { action: "reject", message: error.message };
        bb.log.warn("Не удалось получить данные Tasks для назначения роли.");
        return { action: "reject", message: "Не удалось проверить роль в Tasks. Проверьте доступность плагина и повторите запуск." };
      }
    } else {
      const ids = ctx.input.blocks.flatMap(block => block.type === "text" ? block.mentions.flatMap(mention => {
        const resource = mention.resource;
        return resource.kind === "plugin" && resource.pluginId === "agent-roles" && resource.itemId.startsWith("role:") ? [resource.itemId.slice(5)] : [];
      }) : []);
      if (new Set(ids).size > 1) return { action: "reject", message: "Выберите одну роль для нового диалога." };
      roleId = ids[0] ?? null;
    }
    if (!roleId) return { action: "proceed" };
    return serialized(async () => {
      if (!cachedRoles.has(roleId)) return { action: "reject" as const, message: delegated
        ? `Роль «${roleId}» не найдена в Agent Roles. Проверьте метку задачи или её родителя.`
        : "Роль не найдена. Выберите другую роль." };
      if (!assignments[ctx.thread.id]) {
        const next = { ...assignments, [ctx.thread.id]: roleId };
        await bb.storage.kv.set("assignments", next);
        assignments = next;
        bb.realtime.publish("roles-changed", {});
      }
      return { action: "proceed" as const };
    });
  });
  bb.agents.configure(ctx => {
    const role = cachedRoles.get(assignments[ctx.thread.id]);
    return { tools: [], skills: [], ...(role ? { instructions: `Role: ${role.name}\n\n${role.instructions}` } : {}) };
  });
  bb.rpc.register(rpcContract, {
    selection: ({threadId}) => ({ roleId: assignments[threadId] ?? null }),
    select: ({threadId, roleId}) => serialized(async () => {
      if (roleId && !cachedRoles.has(roleId)) throw new Error("Role not found");
      const next = { ...assignments };
      if (roleId) next[threadId] = roleId; else delete next[threadId];
      await bb.storage.kv.set("assignments", next); assignments = next;
      bb.realtime.publish("roles-changed", {});
      return { roleId };
    }),
    list: () => serialized(async () => {
      const roles = await Promise.all((await readIds()).map(id => bb.storage.kv.get<Role>(`role:${id}`)));
      return { roles: roles.filter((role): role is Role => role != null) };
    }),
    save: input => serialized(async () => {
      const { role, mode } = input;
      const ids = await readIds();
      if (mode === "create" && ids.includes(role.id)) throw new Error("Role already exists");
      if (mode === "edit" && !ids.includes(role.id)) throw new Error("Role not found");
      if (input.mode === "edit") {
        const current = await bb.storage.kv.get<Role>(`role:${role.id}`);
        if (input.original.id !== role.id || !current || (["id", "name", "description", "instructions"] as const).some(key => current[key] !== input.original[key])) {
          throw new Error("Role changed since editing began; reload it and retry");
        }
      }
      await bb.storage.kv.set(`role:${role.id}`, role);
      if (!ids.includes(role.id)) await bb.storage.kv.set(indexKey, [...ids, role.id]);
      cachedRoles.set(role.id, role);
      bb.realtime.publish("roles-changed", {});
      return role;
    }),
    remove: ({ id }) => serialized(async () => {
      const ids = await readIds();
      if (!ids.includes(id)) return { removed: false };
      const nextAssignments = Object.fromEntries(Object.entries(assignments).filter(([, roleId]) => roleId !== id));
      await bb.storage.kv.set("assignments", nextAssignments);
      assignments = nextAssignments;
      await bb.storage.kv.set(indexKey, ids.filter(item => item !== id));
      cachedRoles.delete(id);
      bb.realtime.publish("roles-changed", {});
      return { removed: true };
    }),
  });
}
