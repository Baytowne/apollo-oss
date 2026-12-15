import { useEffect, useMemo, useRef, useState } from "react";
import type { HarnessSettings, ModelInfo, ModelRole, ThinkingLevel } from "@apollo/protocol";
import { refreshModelsCatalog } from "../client/models";
import { useApp } from "../context";
import { modelOptions } from "./Composer";
import { THINKING, effortLevels } from "./effort";
import { Icon, errorText } from "./common";
import { Picker } from "./Picker";
import { FallbackEditor } from "./FallbackEditor";

const NAME = /^[a-z][a-z0-9_]{0,31}$/;
const MAX_ROLES = 24;

export type SettingsUpdate = (
  patch: Partial<HarnessSettings>,
  opts?: { onError?: (message: string) => void },
) => Promise<boolean>;

interface PendingEdit {
  id: number;
  rowKey: string;
  apply: (roles: ModelRole[]) => ModelRole[];
}

/**
 * Changing a role's model keeps its effort only when the new model offers it. Its fallbacks stay, minus the new model
 * itself; clearing the model clears them, since a role without a model is not offered at all.
 */
export function withModel(role: ModelRole, model: string | null, models: ModelInfo[]): ModelRole {
  const offered = effortLevels(models.find((m) => m.id === model));
  const { fallbacks, ...rest } = role;
  const kept = model ? (fallbacks ?? []).filter((f) => f.model !== model) : [];
  return { ...rest, model, thinking: offered.includes(role.thinking) ? role.thinking : "auto", ...(kept.length ? { fallbacks: kept } : {}) };
}

/** Why `name` can't be a new role name, or null. */
export function roleNameProblem(name: string, roles: readonly ModelRole[]): string | null {
  if (!NAME.test(name)) return "Use lowercase letters, digits and _, starting with a letter (up to 32).";
  if (roles.some((r) => r.name === name)) return `${name} already exists.`;
  return null;
}

/**
 * The owner's default agent role: a task call that names no role runs on it. "None" (the default) keeps today's
 * behavior, the child inherits the chat's model. An explicit role in the call always wins.
 */
function DefaultRole({ settings, roles, value, busy, saving, onChange }: {
  settings: HarnessSettings;
  roles: ModelRole[];
  value: string | null | undefined;
  busy: boolean;
  saving: boolean;
  onChange: (next: string | null) => void;
}) {
  if (!("defaultAgentRole_v1" in settings)) return null;
  const current = value ?? "";
  const missing = current && !roles.some((r) => r.name === current && r.model);
  return (
    <div className="settings-row role-row role-default">
      <div>
        <span className="role-name">Default agent role</span>
        <small>Used when an agent delegates without naming a role.</small>
      </div>
      <div className="role-controls">
        {saving && <span className="role-saving" role="status">Saving…</span>}
        <select aria-label="Default agent role" value={current} disabled={busy || saving} onChange={(e) => onChange(e.target.value || null)}>
          <option value="">None: use the chat&apos;s model</option>
          {missing && <option value={current}>{current} (no model set)</option>}
          {roles.filter((r) => r.model).map((r) => <option key={r.name} value={r.name}>{r.name}</option>)}
        </select>
      </div>
    </div>
  );
}

/**
 * Owner-assigned model roles, like OMP's modelRoles: named models and efforts agents can delegate to. An agent may also
 * name a model itself. A role without a model is not offered to agents.
 */
export function ModelRoles({ settings, models, busy, update }: {
  settings: HarnessSettings;
  models: ModelInfo[];
  busy: boolean;
  update: SettingsUpdate;
}) {
  const { call, store } = useApp();
  const [refreshed, setRefreshed] = useState<ModelInfo[] | null>(null);
  useEffect(() => { setRefreshed(null); }, [models]);
  const catalog = refreshed ?? models;

  const hasRoles = settings.modelRoles_v1 !== undefined;
  const [baseRoles, setBaseRoles] = useState<ModelRole[]>(() => settings.modelRoles_v1 ?? []);
  const baseRolesRef = useRef(baseRoles);
  baseRolesRef.current = baseRoles;
  useEffect(() => {
    const next = settings.modelRoles_v1 ?? [];
    baseRolesRef.current = next;
    setBaseRoles(next);
  }, [settings.modelRoles_v1]);

  const [pendingEdits, setPendingEdits] = useState<PendingEdit[]>([]);
  const nextEditId = useRef(1);
  const writeQueue = useRef<Promise<void>>(Promise.resolve());
  const [roleError, setRoleError] = useState<string | null>(null);

  const [defaultRole, setDefaultRole] = useState<string | null | undefined>(() => settings.defaultAgentRole_v1);
  useEffect(() => { setDefaultRole(settings.defaultAgentRole_v1); }, [settings.defaultAgentRole_v1]);
  const [savingDefaultRole, setSavingDefaultRole] = useState(false);

  const [refreshing, setRefreshing] = useState(false);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const [adding, setAdding] = useState<{ name: string; description: string } | null>(null);

  const roles = useMemo(
    () => pendingEdits.reduce((acc, edit) => edit.apply(acc), baseRoles),
    [baseRoles, pendingEdits],
  );
  const savingRows = useMemo(() => new Set(pendingEdits.map((e) => e.rowKey)), [pendingEdits]);

  const modelById = useMemo(() => new Map(catalog.map((m) => [m.id, m])), [catalog]);
  const baseOptions = useMemo(
    () => [{ value: "", label: "Not set", detail: "Agents can't use this role" }, ...modelOptions(catalog, "")],
    [catalog],
  );
  const baseOptionValues = useMemo(() => new Set(baseOptions.map((o) => o.value)), [baseOptions]);

  if (!hasRoles) return null;

  const commitRoleMutation = (rowKey: string, apply: (list: ModelRole[]) => ModelRole[], rethrow = false): Promise<void> => {
    const id = nextEditId.current++;
    if (!rethrow) setRoleError(null);
    setPendingEdits((edits) => [...edits, { id, rowKey, apply }]);
    const run = async () => {
      const next = apply(baseRolesRef.current);
      let errMsg: string | null = null;
      let ok = false;
      try {
        ok = await update({ modelRoles_v1: next }, { onError: (msg) => { errMsg = msg; } });
      } catch (e) {
        errMsg = errorText(e);
        ok = false;
      }
      if (ok) {
        baseRolesRef.current = next;
        setBaseRoles(next);
        setPendingEdits((edits) => edits.filter((e) => e.id !== id));
        return;
      }
      setPendingEdits((edits) => edits.filter((e) => e.id !== id));
      const message = errMsg ?? "Settings refused this change.";
      if (rethrow) throw new Error(message);
      setRoleError(message);
    };
    const chained = writeQueue.current.then(run, run);
    writeQueue.current = chained.catch(() => {});
    return chained;
  };

  const changeDefaultRole = async (next: string | null) => {
    const prev = defaultRole ?? null;
    setDefaultRole(next);
    setSavingDefaultRole(true);
    setRoleError(null);
    let errMsg: string | null = null;
    let ok = false;
    try {
      ok = await update({ defaultAgentRole_v1: next }, { onError: (msg) => { errMsg = msg; } });
    } catch (e) {
      errMsg = errorText(e);
      ok = false;
    } finally {
      setSavingDefaultRole(false);
    }
    if (!ok) {
      setDefaultRole(prev);
      setRoleError(errMsg ?? "Settings refused this change.");
    }
  };

  const refreshModels = async () => {
    setRefreshing(true);
    setRefreshError(null);
    try {
      const res = await refreshModelsCatalog(call, store);
      if (res) setRefreshed(res.models);
    } catch (e) {
      setRefreshError(errorText(e));
    } finally {
      setRefreshing(false);
    }
  };

  const problem = adding ? roleNameProblem(adding.name.trim(), roles) : null;
  const assigned = roles.filter((r) => r.model).length;

  return (
    <section className="settings-group model-roles" aria-label="Model roles">
      <header className="settings-group-head roles-toolbar">
        <h4>Model roles</h4>
        <button type="button" className="text-button" disabled={refreshing} onClick={() => void refreshModels()}>
          {refreshing ? "Refreshing…" : "Refresh models"}
        </button>
      </header>
      {refreshError && <div className="notice error" role="alert">{refreshError}</div>}
      {roleError && <div className="notice error" role="alert">{roleError}</div>}
      <div className="settings-group-body">
        {roles.map((role) => {
          const rowOptions = role.model && !baseOptionValues.has(role.model)
            ? [...baseOptions, ...modelOptions(catalog, role.model).filter((o) => o.value === role.model)]
            : baseOptions;
          const levels = effortLevels(role.model ? modelById.get(role.model) : undefined);
          const rowSaving = savingRows.has(role.name);
          return (
            <div key={role.name} className="settings-row role-row">
              <div>
                <span className="role-name">{role.name}</span>
                {role.description && <small>{role.description}</small>}
              </div>
              <div className="role-controls">
                {rowSaving && <span className="role-saving" role="status">Saving…</span>}
                <Picker
                  label={`${role.name} model`}
                  className="model-select"
                  searchable
                  value={role.model ?? ""}
                  options={rowOptions}
                  suggested={["", role.model ?? ""]}
                  moreLabel="All models"
                  disabled={busy || rowSaving}
                  onChange={(v) => {
                    const nextModel = v || null;
                    void commitRoleMutation(role.name, (list) => list.map((r) => (r.name === role.name ? withModel(r, nextModel, catalog) : r)));
                  }}
                />
                <select
                  aria-label={`${role.name} effort`}
                  value={role.thinking}
                  disabled={busy || rowSaving || !role.model || (!levels.length && role.thinking === "auto") || (levels.length < 2 && levels.includes(role.thinking))}
                  onChange={(e) => {
                    const thinking = e.target.value as ThinkingLevel;
                    void commitRoleMutation(role.name, (list) => list.map((r) => (r.name === role.name ? { ...r, thinking } : r)));
                  }}
                >
                  {!levels.length && role.thinking === "auto" && <option value="auto">Default</option>}
                  {(levels.length > 0 || role.thinking !== "auto") && !levels.includes(role.thinking) && <option disabled value={role.thinking}>{THINKING[role.thinking]} (unavailable)</option>}
                  {levels.map((l) => <option key={l} value={l}>{THINKING[l]}</option>)}
                </select>
                {role.name !== "advisor" && (
                  <button
                    type="button"
                    className="icon-button"
                    aria-label={`Remove ${role.name}`}
                    title={`Remove ${role.name}`}
                    disabled={busy || rowSaving}
                    onClick={() => void commitRoleMutation(role.name, (list) => list.filter((r) => r.name !== role.name))}
                  >
                    <Icon name="close" />
                  </button>
                )}
              </div>
              {role.model && (
                <div className="role-fallbacks" aria-label={`${role.name} fallbacks`}>
                  <FallbackEditor
                    primary={role.model}
                    value={role.fallbacks ?? []}
                    busy={busy || rowSaving}
                    save={(chain) => commitRoleMutation(role.name, (list) => list.map((r) => {
                      if (r.name !== role.name) return r;
                      const { fallbacks: _, ...rest } = r;
                      return { ...rest, ...(chain.length ? { fallbacks: chain } : {}) };
                    }), true)}
                  />
                </div>
              )}
            </div>
          );
        })}
        <DefaultRole
          settings={settings}
          roles={roles}
          value={defaultRole}
          busy={busy}
          saving={savingDefaultRole}
          onChange={(r) => void changeDefaultRole(r)}
        />
        {adding ? (
          <form
            className="settings-row role-add"
            onSubmit={(e) => {
              e.preventDefault();
              if (problem) return;
              const newRole: ModelRole = { name: adding.name.trim(), description: adding.description.trim(), model: null, thinking: "auto" };
              setAdding(null);
              void commitRoleMutation(`add:${newRole.name}`, (list) => [...list, newRole]);
            }}
          >
            <input aria-label="Role name" placeholder="role_name" value={adding.name} maxLength={32} autoFocus onChange={(e) => setAdding({ ...adding, name: e.target.value })} />
            <input aria-label="Role description" placeholder="What it's for" value={adding.description} maxLength={200} onChange={(e) => setAdding({ ...adding, description: e.target.value })} />
            <button type="submit" className="primary" disabled={busy || !!problem}>Add</button>
            <button type="button" onClick={() => setAdding(null)}>Cancel</button>
            {adding.name.trim() && problem && <small className="role-problem" role="alert">{problem}</small>}
          </form>
        ) : roles.length < MAX_ROLES && (
          <div className="settings-row"><div /><button type="button" disabled={busy} onClick={() => setAdding({ name: "", description: "" })}>Add role</button></div>
        )}
      </div>
      <p className="settings-group-note">
        Agents can delegate to these roles{assigned ? ` (${assigned} set)` : ""} or name a model themselves. A role without a model isn&apos;t offered. A role&apos;s fallbacks are tried in order if its model fails before answering.
      </p>
    </section>
  );
}
