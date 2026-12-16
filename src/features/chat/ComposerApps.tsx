import { useQuery } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Boxes, X } from 'lucide-react';
import { ActionMenu, ActionMenuItem } from '../../components/ActionMenu';
import type { ConversationMcpPolicy, McpApp } from '../../../shared/tools/mcp-apps';
import { api } from '../../platform/api';
import './locales';

const key = ['remote-mcp-apps'];
function useApps(enabled: boolean) {
  return useQuery({
    queryKey: key,
    enabled,
    queryFn: ({ signal }) => api<McpApp[]>('/settings/remote-mcp', 'GET', undefined, signal),
  });
}
function mentionable(app: McpApp, policy: ConversationMcpPolicy) {
  if (!policy.enabled || policy.legacySelections?.length) return false;
  if (app.availability === 'disabled' || app.discovery.status !== 'ready') return false;
  return policy.appOverrides[app.id] !== 'disabled';
}
export function ComposerAppsMenu({
  policy,
  selected,
  disabled,
  onChange,
}: {
  policy: ConversationMcpPolicy;
  selected: string[];
  disabled: boolean;
  onChange: (value: string[]) => void;
}) {
  const { t } = useTranslation('chat', { useSuspense: false });
  const apps = useApps(!disabled);
  const available = apps.data?.filter((app) => mentionable(app, policy)) ?? [];
  if (!policy.enabled || policy.legacySelections?.length) return null;
  return (
    <ActionMenu
      label={t(($) => $.composerApps)}
      icon={<Boxes className="h-[1.125rem] w-[1.125rem]" />}
      placement="dropdown-top dropdown-start"
      className="composer-icon"
      disabled={disabled}
    >
      {available.length === 0 ? (
        <ActionMenuItem disabled>{t(($) => $.composerAppsNone)}</ActionMenuItem>
      ) : (
        available.map((app) => {
          const active = selected.includes(app.id);
          return (
            <ActionMenuItem
              key={app.id}
              keepOpen
              onClick={() =>
                onChange(active ? selected.filter((id) => id !== app.id) : [...selected, app.id])
              }
            >
              <span className="min-w-0 truncate">
                {active ? '✓ ' : ''}@{app.name}
              </span>
            </ActionMenuItem>
          );
        })
      )}
    </ActionMenu>
  );
}
export function ComposerAppChips({
  selected,
  onChange,
}: {
  selected: string[];
  onChange: (value: string[]) => void;
}) {
  const apps = useApps(selected.length > 0);
  if (!selected.length) return null;
  return (
    <div className="flex flex-wrap gap-1 p-1" data-testid="selected-apps">
      {selected.map((id) => {
        const app = apps.data?.find((item) => item.id === id);
        return (
          <span
            key={id}
            className="inline-flex items-center gap-1 rounded-full bg-accent px-2 py-0.5 text-xs text-accent-foreground"
          >
            @{app?.name ?? id}
            <button
              type="button"
              aria-label={`remove ${app?.name ?? id}`}
              onClick={() => onChange(selected.filter((value) => value !== id))}
            >
              <X className="size-3" />
            </button>
          </span>
        );
      })}
    </div>
  );
}

export function MessageAppRefs({ ids }: { ids: string[] }) {
  const apps = useApps(ids.length > 0);
  if (!ids.length) return null;
  return (
    <div className="flex flex-wrap justify-end gap-1">
      {ids.map((id) => (
        <span
          key={id}
          className="inline-flex items-center rounded-full bg-accent px-2 py-0.5 text-xs text-accent-foreground"
        >
          @{apps.data?.find((app) => app.id === id)?.name ?? id}
        </span>
      ))}
    </div>
  );
}
