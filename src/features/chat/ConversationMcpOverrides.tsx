import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Button } from '@/components/ui/button';
import { Switch } from '@/components/ui/switch';
import type { ConversationMcpPolicy, McpApp } from '../../../shared/tools/mcp-apps';
import { api } from '../../platform/api';
import './locales';

export function ConversationMcpOverrides({
  open,
  enabled,
  value,
  onChange,
}: {
  open: boolean;
  enabled: boolean;
  value: ConversationMcpPolicy;
  onChange: (value: ConversationMcpPolicy) => void;
}) {
  const { t } = useTranslation('chat', { useSuspense: false });
  const apps = useQuery({
    queryKey: ['remote-mcp-apps'],
    enabled: open,
    queryFn: ({ signal }) => api<McpApp[]>('/settings/remote-mcp', 'GET', undefined, signal),
  });
  const legacy = value.legacySelections ?? [];
  if (legacy.length)
    return (
      <section className="space-y-2 border-t pt-3" aria-label={t(($) => $.mcpApps)}>
        <h3 className="text-sm font-medium">{t(($) => $.mcpApps)}</h3>
        <p className="text-xs text-muted-foreground">{t(($) => $.mcpLegacyHint)}</p>
        <ul className="space-y-1 text-xs text-muted-foreground">
          {legacy.map((selection) => {
            const app = apps.data?.find((item) => item.id === selection.id);
            return (
              <li key={selection.id} className="break-words">
                {app?.name ?? selection.id} · {selection.tools.join(', ')}
                {selection.executor ? ` · ${selection.executor}` : ''}
              </li>
            );
          })}
        </ul>
        <Button
          type="button"
          size="sm"
          variant="secondary"
          onClick={() => onChange({ enabled: true, appOverrides: {} })}
        >
          {t(($) => $.mcpSwitchToApps)}
        </Button>
      </section>
    );
  return (
    <section className="space-y-2 border-t pt-3" aria-label={t(($) => $.mcpApps)}>
      <div className="flex items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-medium">{t(($) => $.mcpApps)}</h3>
          <p className="text-xs text-muted-foreground">{t(($) => $.mcpAppsHint)}</p>
        </div>
        <Switch
          checked={value.enabled}
          disabled={!enabled}
          onCheckedChange={(checked) => onChange({ ...value, enabled: checked })}
        />
      </div>
      {!enabled && <p className="text-xs text-muted-foreground">{t(($) => $.toolsUnsupported)}</p>}
      {apps.isError && (
        <p role="alert" className="text-xs text-destructive">
          {t(($) => $.mcpAppsLoadFailed)}
        </p>
      )}
      {value.enabled && (
        <div className="space-y-2">
          {apps.data
            ?.filter((app) => app.availability !== 'disabled')
            .map((app) => {
              const override = value.appOverrides[app.id];
              const checked =
                app.availability === 'auto' ? override !== 'disabled' : override === 'enabled';
              const setOverride = (next: boolean) => {
                const overrides = { ...value.appOverrides };
                if (app.availability === 'auto') {
                  if (next) delete overrides[app.id];
                  else overrides[app.id] = 'disabled';
                } else {
                  if (next) overrides[app.id] = 'enabled';
                  else delete overrides[app.id];
                }
                onChange({ ...value, appOverrides: overrides });
              };
              return (
                <label
                  key={app.id}
                  className="flex items-start justify-between gap-3 rounded border px-2 py-1.5 text-sm"
                >
                  <span className="min-w-0 break-words">
                    <span className="font-medium">{app.name}</span>
                    {app.description && (
                      <span className="block text-xs text-muted-foreground">{app.description}</span>
                    )}
                    <span className="block text-xs text-muted-foreground">
                      {app.availability === 'auto' ? t(($) => $.mcpAuto) : t(($) => $.mcpExplicit)}
                      {' · '}
                      {app.permission === 'ask'
                        ? t(($) => $.mcpAsk)
                        : app.permission === 'read-only'
                          ? t(($) => $.mcpReadOnly)
                          : t(($) => $.mcpAllowAll)}
                      {app.discovery.status !== 'ready' && ` · ${t(($) => $.mcpUnavailable)}`}
                    </span>
                  </span>
                  <Switch
                    checked={checked}
                    disabled={app.discovery.status !== 'ready' && !checked}
                    onCheckedChange={setOverride}
                  />
                </label>
              );
            })}
        </div>
      )}
    </section>
  );
}
