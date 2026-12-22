import { useCallback, useEffect, useRef, useState } from "react";
import { definePluginApp, useRealtime, useRpc, useComposer, experimental_DetailRow as DetailRow } from "@get-bb/plugin-sdk/app";
import type { Role, rpcContract } from "./server";
import { Icon } from "./components/ui/icon";

const empty: Role = { id: "", name: "", description: "", instructions: "" };
function RolesPage() {
  const rpc = useRpc<typeof rpcContract>();
  const [roles, setRoles] = useState<Role[]>([]);
  const [role, setRole] = useState<Role>(empty);
  const [original, setOriginal] = useState<Role | null>(null);
  const [error, setError] = useState("");
  const [saving, setSaving] = useState(false);
  const refresh = useCallback(() => { rpc.call("list").then(result => setRoles(result.roles), e => setError(String(e))); }, [rpc]);
  useEffect(refresh, [refresh]);
  useRealtime("roles-changed", refresh);
  async function save(e: React.FormEvent) {
    e.preventDefault(); setSaving(true); setError("");
    try { await rpc.call("save", original ? { role, mode: "edit", original } : { role, mode: "create" }); setRole(empty); setOriginal(null); refresh(); }
    catch (e) { setError(String(e)); } finally { setSaving(false); }
  }
  return <div className="h-full overflow-y-auto p-5"><div className="mx-auto max-w-3xl space-y-4">
    <h1 className="text-xl font-semibold">Agent Roles</h1>
    <p className="text-sm text-muted-foreground">Каталог инструкций ролей. Инструкции выбранной роли применяются при следующем запуске сессии агента.</p>
    {error && <p role="alert" className="text-destructive">{error}</p>}
    <ul className="space-y-2">{roles.map(item => <li key={item.id} className="rounded border border-border p-3">
      <div className="font-medium">{item.name} <span className="text-xs text-muted-foreground">{item.id}</span></div>
      <p className="text-sm">{item.description}</p>
      <button className="mr-4 underline" onClick={() => { setRole(item); setOriginal(item); }}>Изменить</button>
      <button className="underline" onClick={() => { if (window.confirm(`Удалить роль ${item.name}?`)) rpc.call("remove", { id: item.id }).then(refresh, e => setError(String(e))); }}>Удалить</button>
    </li>)}</ul>
    <form onSubmit={save} className="space-y-3 rounded border border-border p-4">
      <h2 className="font-medium">Создать или изменить роль</h2>
      <label className="block text-sm">Идентификатор <input className="block w-full rounded border border-border bg-background p-2" required disabled={original !== null} pattern="[a-z0-9]+(-[a-z0-9]+)*" maxLength={80} value={role.id} onChange={e => setRole({...role, id:e.target.value})} /></label>
      <label className="block text-sm">Название <input className="block w-full rounded border border-border bg-background p-2" required maxLength={120} value={role.name} onChange={e => setRole({...role, name:e.target.value})} /></label>
      <label className="block text-sm">Описание <input className="block w-full rounded border border-border bg-background p-2" maxLength={1000} value={role.description} onChange={e => setRole({...role, description:e.target.value})} /></label>
      <label className="block text-sm">Инструкции <textarea className="block w-full rounded border border-border bg-background p-2" rows={10} maxLength={30000} value={role.instructions} onChange={e => setRole({...role, instructions:e.target.value})} /></label>
      <button disabled={saving} className="rounded border border-border px-3 py-2">Сохранить</button>{" "}<button type="button" className="px-3 py-2" onClick={() => { setRole(empty); setOriginal(null); }}>Очистить</button>
    </form>
  </div></div>;
}
function RoleInfo({ threadId }: { threadId: string }) {
  const rpc = useRpc<typeof rpcContract>();
  const [role, setRole] = useState<{ threadId: string; name: string } | null>(null);
  const request = useRef(0);
  const refresh = useCallback(() => {
    const current = ++request.current;
    if (!threadId) { setRole(null); return; }
    Promise.all([rpc.call("list"), rpc.call("selection", { threadId })]).then(([catalog, selection]) => {
      if (current !== request.current) return;
      const found = catalog.roles.find(item => item.id === selection.roleId);
      setRole(found ? { threadId, name: found.name } : null);
    }, () => { if (current === request.current) setRole(null); });
  }, [rpc, threadId]);
  useEffect(() => { refresh(); return () => { request.current++; }; }, [refresh]);
  useRealtime("roles-changed", refresh);
  return <DetailRow label="Назначенная роль" icon="UserRound"><span title="Роль текущей сессии может отличаться от сохранённого назначения">{role?.threadId === threadId ? role.name : "Не определена"}</span></DetailRow>;
}
function RolePicker() {
  const composer = useComposer();
  const rpc = useRpc<typeof rpcContract>();
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const isNew = composer.scope.kind === "new-thread";
  const [roles, setRoles] = useState<Role[]>([]);
  const [selected, setSelected] = useState<string>("");
  const [error, setError] = useState("");
  const refresh = useCallback(() => {
    if (!threadId && !isNew) return;
    Promise.all([rpc.call("list"), threadId ? rpc.call("selection", {threadId}) : Promise.resolve(null)]).then(([catalog, selection]) => {
      setRoles(catalog.roles); if (selection) setSelected(selection.roleId ?? "");
    }, e => setError(String(e)));
  }, [rpc, threadId, isNew]);
  useEffect(refresh, [refresh]);
  useRealtime("roles-changed", refresh);
  if (!threadId && !isNew) return null;
  const roleMentions = composer.draft.mentions.filter(m => m.kind === "plugin" && m.pluginId === "agent-roles" && m.provider === "role");
  const selectedId = isNew ? (roleMentions[0]?.kind === "plugin" ? roleMentions[0].id : "") : selected;
  const options = [{ id: "", name: "Без роли" }, ...roles];
  return <div className="min-w-36 p-1 text-xs text-popover-foreground">
    <div role="group" aria-label="Роль агента" className="max-h-72 overflow-y-auto">
      {options.map(option => <button key={option.id} type="button" onClick={() => {
        const roleId = option.id || null;
        if (isNew) {
          try {
            composer.replace(current => {
              const removed = current.mentions.filter(m => m.kind === "plugin" && m.pluginId === "agent-roles" && m.provider === "role").sort((a, b) => a.from - b.from);
              let text = current.text;
              for (const m of [...removed].reverse()) text = text.slice(0, m.from) + text.slice(m.to);
              const mentions = current.mentions.filter(m => !removed.includes(m)).map(m => {
                const shift = removed.filter(r => r.to <= m.from).reduce((sum, r) => sum + r.to - r.from, 0);
                return { ...m, from: m.from - shift, to: m.to - shift };
              });
              return { text, mentions };
            });
            if (roleId) composer.insert([{ provider: "role", id: roleId, label: `Роль: ${option.name}` }, " "], { at: "end" });
            setError(""); composer.experimental_closePopup();
          } catch (e) { setError(String(e)); }
          return;
        }
        if (!threadId) return;
        rpc.call("select", {threadId, roleId}).then(() => { setSelected(option.id); setError(""); composer.experimental_closePopup(); }, e => setError(String(e)));
      }} className="flex min-h-6 w-full items-center gap-1.5 rounded-sm px-1.5 py-1 text-left text-xs hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:outline-none">
        <span className="w-3.5 shrink-0">{selectedId === option.id && <Icon name="Check" className="size-3.5" />}</span><span>{option.name}</span>
      </button>)}
    </div>
    <p className="border-t border-border px-1.5 pt-1.5 pb-0.5 text-xs text-muted-foreground">Со следующей сессии</p>
    {error && <p role="alert" className="px-2 py-1 text-xs text-destructive">{error}</p>}
  </div>;
}
export default definePluginApp(app => { app.composer.customize({ id: "role-picker", scopes: ["new-thread"], plusMenu: [{ id: "role-menu", label: "Выбрать роль", icon: "UserRound", run: ({ composer }) => { composer.experimental_openPopup("role-popup"); } }], experimental_popups: [{ id: "role-popup", label: "Выбор роли агента", component: RolePicker }] }); app.slots.experimental_threadInfoRow({ id: "role-info", group: "1_thread", component: RoleInfo }); app.slots.navPanel({ id: "roles", title: "Agent Roles", icon: "UserRound", path: "roles", component: RolesPage }); });
