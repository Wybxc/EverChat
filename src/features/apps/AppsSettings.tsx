import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Checkbox } from '@/components/ui/checkbox';
import { NativeSelect } from '@/components/ui/native-select';
import {
  MCP_APP_AUTH_MODES,
  MCP_APP_AVAILABILITIES,
  MCP_APP_EXECUTORS,
  MCP_APP_PERMISSIONS,
  type McpApp,
  type McpAppCatalogResult,
} from '../../../shared/tools/mcp-apps';
import { remoteMcpEndpoint } from '../../../shared/tools/remote-mcp';
import { api } from '../../platform/api';
import './locales';

const key = ['remote-mcp-apps'];
const availabilityKey = { auto: 'auto', explicit: 'explicit', disabled: 'disabled' } as const;
const permissionKey = { ask: 'ask', 'read-only': 'readOnly', 'allow-all': 'allowAll' } as const;
const executorKey = { auto: 'executorAuto', everchat: 'everchat', provider: 'provider' } as const;
const authModeKey = { none: 'authNone', bearer: 'authBearer', oauth: 'authOAuth' } as const;
const oauthStatusKey = {
  disconnected: 'oauthDisconnected',
  connected: 'oauthConnected',
  reconnect_required: 'oauthReconnectRequired',
} as const;
type EditorState = { id: string } | { id: 'new' };

function AppEditor({
  app,
  close,
  save,
}: {
  app?: McpApp;
  close: () => void;
  save: (id: string, input: Record<string, unknown>) => Promise<void>;
}) {
  const { t } = useTranslation('apps', { useSuspense: false });
  const [name, setName] = useState(app?.name ?? '');
  const [description, setDescription] = useState(app?.description ?? '');
  const [endpoint, setEndpoint] = useState(app?.endpoint ?? '');
  const [authMode, setAuthMode] = useState(app?.authMode ?? 'none');
  const [token, setToken] = useState('');
  const [removeToken, setRemoveToken] = useState(false);
  const [availability, setAvailability] = useState(app?.availability ?? 'auto');
  const [permission, setPermission] = useState(app?.permission ?? 'ask');
  const [executor, setExecutor] = useState(app?.executor ?? 'auto');
  const [providerTools, setProviderTools] = useState<string[]>(app?.providerTools ?? []);
  const [consent, setConsent] = useState(
    Boolean(app && app.providerConsentRevision === app.revision),
  );
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const catalog = useQuery({
    queryKey: ['remote-mcp-catalog', app?.id, app?.revision],
    enabled: Boolean(app) && executor === 'provider',
    queryFn: ({ signal }) =>
      api<McpAppCatalogResult>(`/settings/remote-mcp/${app!.id}/tools`, 'GET', undefined, signal),
    retry: false,
  });
  useEffect(() => {
    if (app && executor === 'provider') {
      setProviderTools((current) => (current.length ? current : (app.providerTools ?? [])));
    }
  }, [app, executor]);
  const likelyInvalid =
    !name.trim() ||
    !remoteMcpEndpoint(endpoint.trim()) ||
    (executor === 'provider' && (!providerTools.length || !consent));
  const submit = async () => {
    if (busy || likelyInvalid) return;
    setBusy(true);
    setFailed(false);
    try {
      await save(app?.id ?? crypto.randomUUID(), {
        name: name.trim(),
        description: description.trim(),
        endpoint: endpoint.trim(),
        authMode,
        ...(authMode === 'bearer'
          ? token.trim()
            ? { token: token.trim() }
            : removeToken
              ? { token: null }
              : {}
          : {}),
        availability,
        permission,
        executor,
        ...(executor === 'provider' ? { tools: providerTools, providerConsent: consent } : {}),
      });
      close();
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  };
  const tools = catalog.data?.tools ?? [];
  return (
    <div className="space-y-3 rounded border p-3">
      <label className="block space-y-1 text-xs">
        <span>{t(($) => $.name)}</span>
        <Input value={name} maxLength={80} onChange={(e) => setName(e.currentTarget.value)} />
      </label>
      <label className="block space-y-1 text-xs">
        <span>{t(($) => $.description)}</span>
        <Input
          value={description}
          maxLength={300}
          onChange={(e) => setDescription(e.currentTarget.value)}
        />
        <span className="block text-muted-foreground">{t(($) => $.descriptionHint)}</span>
      </label>
      <label className="block space-y-1 text-xs">
        <span>{t(($) => $.endpoint)}</span>
        <Input
          type="url"
          value={endpoint}
          maxLength={1200}
          onChange={(e) => {
            setEndpoint(e.currentTarget.value);
            setConsent(false);
          }}
        />
      </label>
      <label className="block space-y-1 text-xs">
        <span>{t(($) => $.authMode)}</span>
        <NativeSelect
          className="w-full"
          value={authMode}
          onChange={(e) => {
            setAuthMode(e.currentTarget.value as typeof authMode);
            setToken('');
            setRemoveToken(false);
            setConsent(false);
          }}
        >
          {MCP_APP_AUTH_MODES.map((value) => (
            <option key={value} value={value}>
              {t(($) => $[authModeKey[value]])}
            </option>
          ))}
        </NativeSelect>
        {authMode === 'oauth' && (
          <span className="block text-muted-foreground">{t(($) => $.authOAuthHint)}</span>
        )}
      </label>
      {authMode === 'bearer' && (
        <>
          <label className="block space-y-1 text-xs">
            <span>{t(($) => $.token)}</span>
            <Input
              type="password"
              autoComplete="off"
              value={token}
              maxLength={4096}
              onChange={(e) => {
                setToken(e.currentTarget.value);
                setConsent(false);
              }}
            />
          </label>
          {app?.hasToken && !token && (
            <label className="flex items-center gap-2 text-xs">
              <Checkbox
                checked={removeToken}
                onCheckedChange={(checked) => setRemoveToken(checked === true)}
              />
              {t(($) => $.clearToken)}
            </label>
          )}
        </>
      )}
      <div className="grid gap-2 sm:grid-cols-2">
        <label className="block space-y-1 text-xs">
          <span>{t(($) => $.availability)}</span>
          <NativeSelect
            className="w-full"
            value={availability}
            onChange={(e) => setAvailability(e.currentTarget.value as typeof availability)}
          >
            {MCP_APP_AVAILABILITIES.map((value) => (
              <option key={value} value={value}>
                {t(($) => $[availabilityKey[value]])}
              </option>
            ))}
          </NativeSelect>
        </label>
        <label className="block space-y-1 text-xs">
          <span>{t(($) => $.permission)}</span>
          <NativeSelect
            className="w-full"
            value={permission}
            onChange={(e) => {
              setPermission(e.currentTarget.value as typeof permission);
              setConsent(false);
            }}
          >
            {MCP_APP_PERMISSIONS.map((value) => (
              <option key={value} value={value}>
                {t(($) => $[permissionKey[value]])}
              </option>
            ))}
          </NativeSelect>
        </label>
      </div>
      <label className="block space-y-1 text-xs">
        <span>{t(($) => $.executor)}</span>
        <NativeSelect
          className="w-full"
          value={executor}
          disabled={!app}
          onChange={(e) => {
            setExecutor(e.currentTarget.value as typeof executor);
            setConsent(false);
          }}
        >
          {MCP_APP_EXECUTORS.map((value) => (
            <option key={value} value={value}>
              {t(($) => $[executorKey[value]])}
            </option>
          ))}
        </NativeSelect>
        <span className="block text-muted-foreground">
          {t(($) =>
            executor === 'auto'
              ? $.autoHint
              : executor === 'provider'
                ? $.providerHint
                : $.everchatHint,
          )}
        </span>
      </label>
      {executor === 'provider' && (
        <div className="space-y-2 rounded border p-2 text-xs">
          <p className="text-muted-foreground">{t(($) => $.providerHint)}</p>
          <span className="block">{t(($) => $.providerTools)}</span>
          {catalog.isError && <p className="text-destructive">{t(($) => $.toolsLoadFailed)}</p>}
          {tools.length === 0 && !catalog.isError && (
            <p className="text-muted-foreground">{t(($) => $.selectTools)}</p>
          )}
          <div className="max-h-40 space-y-1 overflow-auto">
            {tools.map((tool) => (
              <label key={tool.name} className="flex items-start gap-2 break-words">
                <Checkbox
                  checked={providerTools.includes(tool.name)}
                  onCheckedChange={(checked) =>
                    setProviderTools(
                      checked
                        ? [...new Set([...providerTools, tool.name])]
                        : providerTools.filter((name) => name !== tool.name),
                    )
                  }
                />
                <span>
                  {tool.title || tool.name}
                  {tool.readOnly && (
                    <span className="block text-muted-foreground">{t(($) => $.readOnlyHint)}</span>
                  )}
                </span>
              </label>
            ))}
          </div>
          <label className="flex items-start gap-2">
            <Checkbox
              checked={consent}
              onCheckedChange={(checked) => setConsent(checked === true)}
            />
            {t(($) => $.providerConsent)}
          </label>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          type="button"
          size="sm"
          disabled={busy || likelyInvalid}
          onClick={() => void submit()}
        >
          {t(($) => $.save)}
        </Button>
        <Button type="button" size="sm" variant="ghost" disabled={busy} onClick={close}>
          {t(($) => $.cancel)}
        </Button>
      </div>
      {failed && (
        <p role="alert" className="text-xs text-destructive">
          {t(($) => $.saveFailed)}
        </p>
      )}
    </div>
  );
}

export default function AppsSettings() {
  const { t, i18n } = useTranslation('apps', { useSuspense: false });
  const cache = useQueryClient();
  const [editing, setEditing] = useState<EditorState>();
  const [confirmDelete, setConfirmDelete] = useState<string>();
  const [failed, setFailed] = useState<string>();
  const [oauthBusy, setOauthBusy] = useState<string>();
  const [oauthNotice, setOauthNotice] = useState<{ appId: string; ok: boolean }>();
  const popupRef = useRef<Window | null>(null);
  const pollRef = useRef<number | undefined>(undefined);
  const stopPolling = () => {
    if (pollRef.current !== undefined) {
      window.clearInterval(pollRef.current);
      pollRef.current = undefined;
    }
  };
  useEffect(() => {
    const onMessage = (event: MessageEvent<unknown>) => {
      if (event.origin !== window.location.origin) return;
      if (!event.data || typeof event.data !== 'object') return;
      const data = event.data as Record<string, unknown>;
      if (data.type !== 'everchat-oauth') return;
      if (popupRef.current && event.source !== popupRef.current) return;
      stopPolling();
      popupRef.current = null;
      setOauthBusy(undefined);
      setOauthNotice({
        appId: typeof data.appId === 'string' ? data.appId : '',
        ok: data.ok === true,
      });
      void cache.invalidateQueries({ queryKey: key });
      void cache.invalidateQueries({ queryKey: ['remote-mcp-catalog'] });
    };
    window.addEventListener('message', onMessage);
    return () => {
      window.removeEventListener('message', onMessage);
      stopPolling();
      popupRef.current?.close();
    };
  }, [cache]);
  const apps = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => api<McpApp[]>('/settings/remote-mcp', 'GET', undefined, signal),
  });
  const save = async (id: string, input: Record<string, unknown>) => {
    await api(`/settings/remote-mcp/${id}`, 'PUT', input);
    await cache.invalidateQueries({ queryKey: key });
    await cache.invalidateQueries({ queryKey: ['remote-mcp-catalog'] });
  };
  const refresh = async (id: string) => {
    try {
      await api(`/settings/remote-mcp/${id}/refresh`, 'POST');
      await cache.invalidateQueries({ queryKey: key });
      await cache.invalidateQueries({ queryKey: ['remote-mcp-catalog'] });
    } catch {
      setFailed(id);
    }
  };
  const remove = async (id: string) => {
    try {
      await api(`/settings/remote-mcp/${id}`, 'DELETE');
      await cache.invalidateQueries({ queryKey: key });
    } catch {
      setFailed(id);
    }
  };
  const revoke = async (id: string, tool: string) => {
    try {
      await api(`/settings/remote-mcp/${id}/grants/${encodeURIComponent(tool)}`, 'DELETE');
      await cache.invalidateQueries({ queryKey: key });
    } catch {
      setFailed(id);
    }
  };
  const connectOAuth = async (id: string) => {
    if (oauthBusy) return;
    setOauthNotice(undefined);
    setFailed(undefined);
    const popup = window.open('about:blank', 'everchat-oauth', 'popup=yes,width=520,height=720');
    if (!popup) {
      setOauthNotice({ appId: id, ok: false });
      return;
    }
    popupRef.current = popup;
    setOauthBusy(id);
    try {
      const result = await api<{ authorizationUrl: string }>(
        `/settings/remote-mcp/${id}/oauth/start`,
        'POST',
      );
      if (!result.authorizationUrl.startsWith('https://'))
        throw new Error('Invalid authorization URL');
      if (popup.closed) throw new Error('Popup closed');
      popup.location.replace(result.authorizationUrl);
    } catch {
      popup.close();
      popupRef.current = null;
      setOauthBusy(undefined);
      setOauthNotice({ appId: id, ok: false });
      return;
    }
    stopPolling();
    pollRef.current = window.setInterval(() => {
      if (!popup.closed) return;
      stopPolling();
      popupRef.current = null;
      setOauthBusy(undefined);
      void cache.invalidateQueries({ queryKey: key });
      void cache.invalidateQueries({ queryKey: ['remote-mcp-catalog'] });
    }, 500);
  };
  const disconnectOAuth = async (id: string) => {
    try {
      await api(`/settings/remote-mcp/${id}/oauth`, 'DELETE');
      setOauthNotice(undefined);
      await cache.invalidateQueries({ queryKey: key });
      await cache.invalidateQueries({ queryKey: ['remote-mcp-catalog'] });
    } catch {
      setFailed(id);
    }
  };
  return (
    <div className="space-y-3">
      <p className="text-sm text-muted-foreground">{t(($) => $.intro)}</p>
      {apps.isError && (
        <p role="alert" className="text-sm text-destructive">
          {t(($) => $.loadFailed)}
        </p>
      )}
      {apps.data?.length === 0 && (
        <p className="text-sm text-muted-foreground">{t(($) => $.noApps)}</p>
      )}
      {apps.data?.map((app) => {
        const editingThis = editing?.id === app.id;
        const grants = Object.keys(app.grantedTools ?? {});
        const oauthStatus = app.oauth?.status ?? 'disconnected';
        return (
          <section key={app.id} className="space-y-2 rounded-md border p-3">
            {editingThis ? (
              <AppEditor app={app} close={() => setEditing(undefined)} save={save} />
            ) : (
              <>
                <div className="flex flex-wrap items-start justify-between gap-2">
                  <div className="min-w-0 space-y-1">
                    <h3 className="break-words text-sm font-medium">{app.name}</h3>
                    {app.description && (
                      <p className="break-words text-xs text-muted-foreground">{app.description}</p>
                    )}
                    <p className="break-all text-xs text-muted-foreground">{app.endpoint}</p>
                  </div>
                  <div className="flex flex-wrap gap-1">
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => setEditing({ id: app.id })}
                    >
                      {t(($) => $.edit)}
                    </Button>
                    {app.authMode === 'oauth' && (
                      <>
                        <Button
                          type="button"
                          size="sm"
                          variant="secondary"
                          disabled={Boolean(oauthBusy)}
                          onClick={() => void connectOAuth(app.id)}
                        >
                          {oauthBusy === app.id
                            ? t(($) => $.oauthConnecting)
                            : oauthStatus === 'connected'
                              ? t(($) => $.oauthReconnect)
                              : t(($) => $.oauthConnect)}
                        </Button>
                        {oauthStatus !== 'disconnected' && (
                          <Button
                            type="button"
                            size="sm"
                            variant="ghost"
                            disabled={Boolean(oauthBusy)}
                            onClick={() => void disconnectOAuth(app.id)}
                          >
                            {t(($) => $.oauthDisconnect)}
                          </Button>
                        )}
                      </>
                    )}
                    <Button
                      type="button"
                      size="sm"
                      variant="ghost"
                      onClick={() => void refresh(app.id)}
                    >
                      {t(($) => $.refresh)}
                    </Button>
                    <Button
                      type="button"
                      size="sm"
                      variant="outline"
                      onClick={() =>
                        confirmDelete === app.id ? void remove(app.id) : setConfirmDelete(app.id)
                      }
                    >
                      {confirmDelete === app.id ? t(($) => $.confirmDelete) : t(($) => $.delete)}
                    </Button>
                  </div>
                </div>
                <div className="flex flex-wrap gap-2 text-xs text-muted-foreground">
                  <span>
                    {t(($) => $.authMode)}: {t(($) => $[authModeKey[app.authMode]])}
                  </span>
                  <span>
                    {t(($) => $.availability)}: {t(($) => $[availabilityKey[app.availability]])}
                  </span>
                  <span>
                    {t(($) => $.permission)}: {t(($) => $[permissionKey[app.permission]])}
                  </span>
                  <span>
                    {t(($) => $.executor)}: {t(($) => $[executorKey[app.executor]])}
                  </span>
                </div>
                {app.authMode === 'oauth' && (
                  <p className="text-xs text-muted-foreground">
                    OAuth: {t(($) => $[oauthStatusKey[oauthStatus]])}
                    {app.oauth?.connectedAt &&
                      ` · ${t(($) => $.oauthConnectedAt, {
                        time: new Intl.DateTimeFormat(i18n.language, {
                          dateStyle: 'short',
                          timeStyle: 'short',
                        }).format(app.oauth!.connectedAt),
                      })}`}
                  </p>
                )}
                {oauthNotice?.appId === app.id && !oauthNotice.ok && (
                  <p role="alert" className="text-xs text-destructive">
                    {t(($) => $.oauthFailed)}
                  </p>
                )}
                <p className="text-xs text-muted-foreground">
                  {app.executor === 'provider' && app.providerTools?.length
                    ? t(($) => $.toolCount, { count: app.providerTools!.length })
                    : t(($) => $.toolCount, { count: app.toolCount ?? 0 })}
                  {' · '}
                  {app.authMode === 'oauth' && oauthStatus === 'disconnected'
                    ? t(($) => $.oauthDisconnected)
                    : app.discovery.status === 'ready'
                      ? t(($) => $.ready)
                      : app.discovery.status === 'failed'
                        ? t(($) => $.failed)
                        : t(($) => $.pending)}
                  {app.discovery.refreshedAt > 0 &&
                    ` · ${t(($) => $.lastDiscovered, {
                      time: new Intl.DateTimeFormat(i18n.language, {
                        dateStyle: 'short',
                        timeStyle: 'short',
                      }).format(app.discovery.refreshedAt),
                    })}`}
                </p>
                {app.discovery.status === 'failed' && app.discovery.error && (
                  <p role="alert" className="break-words text-xs text-destructive">
                    {app.discovery.error}{' '}
                    <Button
                      type="button"
                      size="sm"
                      variant="secondary"
                      onClick={() => void refresh(app.id)}
                    >
                      {t(($) => $.retry)}
                    </Button>
                  </p>
                )}
                {grants.length > 0 && (
                  <div className="space-y-1 border-t pt-2 text-xs">
                    <span className="font-medium">{t(($) => $.grants)}</span>
                    <div className="flex flex-wrap gap-2">
                      {grants.map((tool) => (
                        <Button
                          key={tool}
                          type="button"
                          size="sm"
                          variant="secondary"
                          onClick={() => void revoke(app.id, tool)}
                        >
                          {tool} · {t(($) => $.revokeGrant)}
                        </Button>
                      ))}
                    </div>
                  </div>
                )}
                {failed === app.id && (
                  <p role="alert" className="text-xs text-destructive">
                    {t(($) => $.removeFailed)}
                  </p>
                )}
              </>
            )}
          </section>
        );
      })}
      {editing?.id === 'new' ? (
        <AppEditor close={() => setEditing(undefined)} save={save} />
      ) : (
        <Button
          type="button"
          size="sm"
          variant="secondary"
          onClick={() => setEditing({ id: 'new' })}
        >
          {t(($) => $.add)}
        </Button>
      )}
    </div>
  );
}
