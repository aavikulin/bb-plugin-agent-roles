import { useCallback, useEffect, useState } from "react";
import { definePluginApp, useRealtime, useRpc, useComposer } from "@get-bb/plugin-sdk/app";
import type { Role, rpcContract } from "./server";
import { Icon } from "./components/ui/icon";
import * as Popover from "@radix-ui/react-popover";
import { usePortalScopeProps } from "./lib/portal-scope";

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
function RolePicker({ menu = false, onChosen }: { menu?: boolean; onChosen?: () => void }) {
  const composer = useComposer();
  const [open, setOpen] = useState(false);
  const portalScope = usePortalScopeProps();
  const rpc = useRpc<typeof rpcContract>();
  const threadId = composer.scope.kind === "thread" ? composer.scope.threadId : null;
  const [roles, setRoles] = useState<Role[]>([]);
  const [selected, setSelected] = useState<string>("");
  const [error, setError] = useState("");
  const refresh = useCallback(() => {
    if (!threadId) return;
    Promise.all([rpc.call("list"), rpc.call("selection", {threadId})]).then(([catalog, selection]) => {
      setRoles(catalog.roles); setSelected(selection.roleId ?? "");
    }, e => setError(String(e)));
  }, [rpc, threadId]);
  useEffect(refresh, [refresh]);
  useRealtime("roles-changed", refresh);
  if (!threadId) return null;
  if (!menu) return <Popover.Root open={open} onOpenChange={setOpen}><Popover.Trigger asChild><button type="button" title="Инструкции роли применяются при следующем запуске сессии агента" aria-label="Выбрать роль агента" className="inline-flex h-7 items-center gap-1 rounded px-1.5 text-xs text-muted-foreground hover:bg-accent hover:text-accent-foreground focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring">
    <span>Роль:</span><span>{roles.find(role => role.id === selected)?.name ?? "Без роли"}</span><Icon name="ChevronDown" className="size-3" />
  </button></Popover.Trigger><Popover.Portal><Popover.Content {...portalScope} side="top" align="start" sideOffset={4} collisionPadding={8} className="z-50 rounded-md border border-border bg-popover shadow-md outline-none"><RolePicker menu onChosen={() => setOpen(false)} /></Popover.Content></Popover.Portal></Popover.Root>;
  const options = [{ id: "", name: "Без роли" }, ...roles];
  return <div className="min-w-36 p-1 text-xs text-popover-foreground">
    <div role="group" aria-label="Роль агента" className="max-h-72 overflow-y-auto">
      {options.map(option => <button key={option.id} type="button" onClick={() => {
        const roleId = option.id || null;
        rpc.call("select", {threadId, roleId}).then(() => { setSelected(option.id); setError(""); if (onChosen) onChosen(); else composer.experimental_closePopup(); }, e => setError(String(e)));
      }} className="flex min-h-6 w-full items-center gap-1.5 rounded-sm px-1.5 py-1 text-left text-xs hover:bg-accent hover:text-accent-foreground focus-visible:bg-accent focus-visible:outline-none">
        <span className="w-3.5 shrink-0">{selected === option.id && <Icon name="Check" className="size-3.5" />}</span><span>{option.name}</span>
      </button>)}
    </div>
    <p className="border-t border-border px-1.5 pt-1.5 pb-0.5 text-xs text-muted-foreground">Со следующей сессии</p>
    {error && <p role="alert" className="px-2 py-1 text-xs text-destructive">{error}</p>}
  </div>;
}
function RoleMenu() { return <RolePicker menu />; }
export default definePluginApp(app => { app.composer.customize({ id: "role-picker", scopes: ["thread"], actions: [{ id: "select-role", component: RolePicker }], plusMenu: [{ id: "role-menu", label: "Выбрать роль", icon: "Users", run: ({ composer }) => { composer.experimental_openPopup("role-popup"); } }], experimental_popups: [{ id: "role-popup", label: "Выбор роли агента", component: RoleMenu }] }); app.slots.navPanel({ id: "roles", title: "Agent Roles", icon: "Users", path: "roles", component: RolesPage }); });
