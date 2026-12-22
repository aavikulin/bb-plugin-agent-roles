import { defineRpcContract, type BbPluginApi } from "@get-bb/plugin-sdk";
import { z } from "zod";

const roleSchema = z.object({
  id: z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).max(80),
  name: z.string().trim().min(1).max(120),
  description: z.string().max(1000),
  instructions: z.string().max(30000),
});
export type Role = z.infer<typeof roleSchema>;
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
    const ids = ctx.input.blocks.flatMap(block => block.type === "text" ? block.mentions.flatMap(mention => {
      const resource = mention.resource;
      return resource.kind === "plugin" && resource.pluginId === "agent-roles" && resource.itemId.startsWith("role:") ? [resource.itemId.slice(5)] : [];
    }) : []);
    if (!ids.length) return { action: "proceed" };
    if (new Set(ids).size !== 1) return { action: "reject", message: "Выберите одну роль для нового диалога." };
    return serialized(async () => {
      if (!cachedRoles.has(ids[0])) return { action: "reject" as const, message: "Роль не найдена. Выберите другую роль." };
      if (!assignments[ctx.thread.id]) {
        const next = { ...assignments, [ctx.thread.id]: ids[0] };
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
