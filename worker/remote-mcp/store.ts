import { createHash } from 'node:crypto';
import type {
  RemoteMcpCall,
  RemoteMcpSelection,
  RemoteMcpTool,
  ResolvedRemoteMcp,
} from '../../shared/tools/remote-mcp';
import {
  MCP_APP_DISCOVERY_TTL,
  MAX_MCP_PROVIDER_TOOLS,
  mcpToolRequiresApproval,
  searchMcpTools,
  type McpApp,
  type McpAppCatalogResult,
  type McpAppInput,
  type McpAppPermission,
  type McpDiscoverInput,
  type McpDiscoverOutput,
  type McpToolGrant,
  type ResolvedMcpApp,
  type ConversationMcpPolicy,
} from '../../shared/tools/mcp-apps';
import { AppError, problem } from '../../shared/errors/descriptor';
import { listRemoteMcpTools } from './client';

type Saved = {
  id: string;
  revision: string;
  name: string;
  description: string;
  endpoint: string;
  token?: string;
  availability: 'auto' | 'explicit' | 'disabled';
  permission: McpAppPermission;
  executor: 'everchat' | 'provider';
  providerConsentRevision?: string;
  providerTools?: string[];
  grantedTools?: Record<string, McpToolGrant>;
  discovery?: { status: 'pending' | 'ready' | 'failed'; error?: string; refreshedAt: number };
};
type CachedCatalog = {
  revision: string;
  catalogRevision?: string;
  savedAt: number;
  tools: RemoteMcpTool[];
};
const profiles = 'remote-mcp-connections-v1';
const catalogKey = (id: string) => `remote-mcp-catalog-v1:${id}`;
const digest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
export const mcpToolDefinitionHash = (tool: RemoteMcpTool) =>
  digest({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    readOnly: tool.readOnly,
    inputSchema: tool.inputSchema,
  });
const catalogRevision = (tools: RemoteMcpTool[]) =>
  digest(
    [...tools]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map((tool) => ({
        name: tool.name,
        title: tool.title,
        description: tool.description,
        readOnly: tool.readOnly,
        inputSchema: tool.inputSchema,
      })),
  );
const policyHash = (
  saved: Pick<
    Saved,
    'availability' | 'permission' | 'executor' | 'providerTools' | 'providerConsentRevision'
  >,
) =>
  digest({
    availability: saved.availability,
    permission: saved.permission,
    executor: saved.executor,
    providerTools: saved.executor === 'provider' ? [...(saved.providerTools ?? [])].sort() : [],
    providerConsentRevision:
      saved.executor === 'provider' ? (saved.providerConsentRevision ?? null) : null,
  });
const stale = () =>
  new AppError(problem('TOOL_INVALID'), '远程 MCP 连接已变化，请重新选择或重新发送消息。');
const appChanged = () =>
  new AppError(problem('TOOL_INVALID'), '应用配置或工具目录已变化，请重新发送消息。');
const normalize = (
  record: Partial<Saved> & Pick<Saved, 'id' | 'revision' | 'name' | 'endpoint'>,
): Saved => ({
  ...record,
  description: record.description ?? '',
  availability: record.availability ?? 'explicit',
  permission: record.permission ?? 'ask',
  executor: record.executor ?? 'everchat',
  ...(record.executor === 'provider'
    ? { providerTools: record.providerTools ?? [] }
    : { providerTools: undefined }),
});
const sanitize = (error: unknown, token?: string) => {
  const raw = error instanceof Error ? error.message : '无法读取远程 MCP 工具。';
  return (
    (token ? raw.replaceAll(token, '[隐藏]') : raw)
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .trim()
      .slice(0, 240) || '无法读取远程 MCP 工具。'
  );
};
export class RemoteMcpStore {
  constructor(private readonly storage: DurableObjectStorage) {}

  private async rawProfiles(): Promise<Saved[]> {
    return ((await this.storage.get<Saved[]>(profiles)) ?? []).map(normalize);
  }
  private async connection(id: string) {
    return (await this.rawProfiles()).find((profile) => profile.id === id);
  }
  private publicApp(saved: Saved, cached?: CachedCatalog): McpApp {
    const discovery =
      saved.discovery ??
      (cached && cached.revision === saved.revision
        ? { status: 'ready' as const, refreshedAt: cached.savedAt }
        : { status: 'pending' as const, refreshedAt: 0 });
    const grantedEntries = Object.entries(saved.grantedTools ?? {});
    return {
      id: saved.id,
      revision: saved.revision,
      name: saved.name,
      description: saved.description,
      endpoint: saved.endpoint,
      hasToken: Boolean(saved.token),
      availability: saved.availability,
      permission: saved.permission,
      executor: saved.executor,
      ...(saved.executor === 'provider' && saved.providerConsentRevision
        ? { providerConsentRevision: saved.providerConsentRevision }
        : {}),
      ...(grantedEntries.length ? { grantedTools: Object.fromEntries(grantedEntries) } : {}),
      ...(saved.executor === 'provider' && saved.providerTools
        ? { providerTools: [...saved.providerTools] }
        : {}),
      ...(cached ? { toolCount: cached.tools.length } : {}),
      discovery,
    };
  }
  private publicLegacyConnection(saved: Saved) {
    return {
      id: saved.id,
      revision: saved.revision,
      name: saved.name,
      endpoint: saved.endpoint,
      hasToken: Boolean(saved.token),
    };
  }

  async list(): Promise<McpApp[]> {
    const all = await this.rawProfiles();
    return Promise.all(
      all.map(async (saved) =>
        this.publicApp(saved, await this.storage.get<CachedCatalog>(catalogKey(saved.id))),
      ),
    );
  }

  async getApp(id: string): Promise<McpApp | undefined> {
    const saved = await this.connection(id);
    return saved
      ? this.publicApp(saved, await this.storage.get<CachedCatalog>(catalogKey(id)))
      : undefined;
  }

  async save(id: string, input: McpAppInput): Promise<McpApp> {
    return this.storage.transaction(async (tx) => {
      const raw = (await tx.get<Saved[]>(profiles)) ?? [];
      const all = raw.map(normalize);
      const previous = all.find((profile) => profile.id === id);
      if (!previous && all.length >= 12)
        throw new AppError(problem('TOOL_INVALID'), '最多可保存 12 个远程 MCP 应用。');
      const endpoint = new URL(input.endpoint).href;
      const token =
        input.token === undefined && previous?.endpoint === endpoint
          ? previous.token
          : (input.token ?? undefined);
      const revision =
        previous && endpoint === previous.endpoint && token === previous.token
          ? previous.revision
          : crypto.randomUUID();
      const availability = input.availability ?? previous?.availability ?? 'auto';
      const permission = input.permission ?? previous?.permission ?? 'ask';
      const executor = input.executor ?? previous?.executor ?? 'everchat';
      let providerTools: string[] | undefined;
      if (executor === 'provider') {
        const fallback = previous?.executor === 'provider' ? (previous.providerTools ?? []) : [];
        providerTools = input.tools ?? fallback;
      }
      if (executor === 'provider') {
        if (!providerTools?.length)
          throw new AppError(problem('TOOL_INVALID'), '供应商托管模式需要预先固定工具子集。');
        if (providerTools.length > MAX_MCP_PROVIDER_TOOLS)
          throw new AppError(problem('TOOL_INVALID'), '供应商托管的工具子集过大。');
        if (new Set(providerTools).size !== providerTools.length)
          throw new AppError(problem('TOOL_INVALID'), '供应商托管工具不能重复。');
      }
      let providerConsentRevision =
        executor === 'provider' ? previous?.providerConsentRevision : undefined;
      if (executor === 'provider') {
        if (revision !== previous?.revision || previous?.executor !== 'provider')
          providerConsentRevision = input.providerConsent ? revision : undefined;
        else if (input.providerConsent === false) providerConsentRevision = undefined;
        else if (input.providerConsent === true) providerConsentRevision = revision;
        if (providerConsentRevision !== revision)
          throw new AppError(
            problem('TOOL_INVALID'),
            '供应商托管模式需要明确同意将 MCP Token 发送给模型供应商。',
          );
      }
      if (
        previous?.providerConsentRevision &&
        (revision !== previous.revision || executor !== 'provider') &&
        input.providerConsent !== true
      )
        providerConsentRevision = undefined;
      const candidate: Saved = {
        id,
        revision,
        name: input.name,
        description: input.description ?? previous?.description ?? '',
        endpoint,
        ...(token ? { token } : {}),
        availability,
        permission,
        executor,
        ...(providerConsentRevision ? { providerConsentRevision } : {}),
        ...(executor === 'provider' ? { providerTools } : {}),
        ...(previous &&
        previous.revision === revision &&
        policyHash(previous) ===
          policyHash({
            availability,
            permission,
            executor,
            providerTools,
            providerConsentRevision,
          })
          ? previous.grantedTools
            ? { grantedTools: previous.grantedTools }
            : {}
          : {}),
        discovery:
          previous && previous.revision === revision
            ? (previous.discovery ?? { status: 'pending', refreshedAt: 0 })
            : { status: 'pending', refreshedAt: 0 },
      };
      if (
        executor === 'provider' &&
        policyHash(previous ?? candidate) !==
          policyHash({
            availability,
            permission,
            executor,
            providerTools,
            providerConsentRevision,
          })
      )
        delete candidate.grantedTools;
      const next = [...all.filter((profile) => profile.id !== id), candidate];
      await tx.put(profiles, next);
      if (previous?.revision !== revision) await tx.delete(catalogKey(id));
      const cached =
        previous?.revision === revision ? await tx.get<CachedCatalog>(catalogKey(id)) : undefined;
      return this.publicApp(candidate, cached);
    });
  }

  async remove(id: string) {
    await this.storage.transaction(async (tx) => {
      await tx.put(
        profiles,
        ((await tx.get<Saved[]>(profiles)) ?? []).filter((item) => item.id !== id),
      );
      await tx.delete(catalogKey(id));
    });
  }

  private async markDiscoveryFailed(id: string, revision: string, error: string) {
    await this.storage.transaction(async (tx) => {
      const all = ((await tx.get<Saved[]>(profiles)) ?? []).map(normalize);
      const current = all.find((profile) => profile.id === id);
      if (!current || current.revision !== revision) return;
      current.discovery = { status: 'failed', error, refreshedAt: Date.now() };
      await tx.put(
        profiles,
        all.map((profile) => (profile.id === id ? current : profile)),
      );
    });
  }

  async catalog(id: string, refresh = false): Promise<McpAppCatalogResult> {
    const saved = await this.connection(id);
    if (!saved) throw stale();
    const cached = await this.storage.get<CachedCatalog>(catalogKey(id));
    if (
      !refresh &&
      cached &&
      cached.revision === saved.revision &&
      Date.now() - cached.savedAt < MCP_APP_DISCOVERY_TTL
    ) {
      const revision = cached.catalogRevision ?? catalogRevision(cached.tools);
      return {
        app: this.publicApp(saved, cached),
        revision: cached.revision,
        catalogRevision: revision,
        refreshedAt: cached.savedAt,
        tools: cached.tools,
      };
    }
    let tools: RemoteMcpTool[];
    try {
      tools = await listRemoteMcpTools({ endpoint: saved.endpoint, token: saved.token });
    } catch (error) {
      const message = sanitize(error, saved.token);
      await this.markDiscoveryFailed(id, saved.revision, message);
      throw new AppError(problem('PROVIDER_FAILED'), message);
    }
    const refreshedAt = Date.now(),
      revision = catalogRevision(tools);
    return this.storage.transaction(async (tx) => {
      const all = ((await tx.get<Saved[]>(profiles)) ?? []).map(normalize);
      const current = all.find((profile) => profile.id === id);
      if (!current || current.revision !== saved.revision) throw stale();
      current.discovery = { status: 'ready', refreshedAt };
      await tx.put(
        profiles,
        all.map((profile) => (profile.id === id ? current : profile)),
      );
      await tx.put(catalogKey(id), {
        revision: current.revision,
        catalogRevision: revision,
        savedAt: refreshedAt,
        tools,
      });
      return {
        app: this.publicApp(current, {
          revision: current.revision,
          catalogRevision: revision,
          savedAt: refreshedAt,
          tools,
        }),
        revision: current.revision,
        catalogRevision: revision,
        refreshedAt,
        tools,
      };
    });
  }

  async discover(id: string): Promise<McpApp> {
    const before = await this.connection(id);
    if (!before) throw stale();
    try {
      return (await this.catalog(id, true)).app;
    } catch (error) {
      const current = await this.connection(id);
      if (!current) throw stale();
      if (current.revision !== before.revision)
        return this.publicApp(current, await this.storage.get<CachedCatalog>(catalogKey(id)));
      const message = sanitize(error, current.token);
      await this.markDiscoveryFailed(id, current.revision, message);
      const updated = (await this.connection(id)) ?? current;
      return this.publicApp(updated, await this.storage.get<CachedCatalog>(catalogKey(id)));
    }
  }

  async resolve(selections: RemoteMcpSelection[]): Promise<ResolvedRemoteMcp[]> {
    return Promise.all(
      selections.map(async (selection) => {
        const saved = await this.connection(selection.id);
        if (!saved || saved.revision !== selection.revision) throw stale();
        const catalog = await this.catalog(selection.id);
        const selected = catalog.tools.filter(({ name }) => selection.tools.includes(name));
        if (selected.length !== selection.tools.length) throw stale();
        const identity = this.publicLegacyConnection(saved);
        delete (identity as Partial<typeof identity>).hasToken;
        return {
          ...identity,
          tools: selected,
          ...(selection.executor ? { executor: selection.executor } : {}),
        };
      }),
    );
  }

  async resolveApps(
    policy: ConversationMcpPolicy,
    mentioned: readonly string[] = [],
  ): Promise<ResolvedMcpApp[]> {
    if (!policy.enabled || policy.legacySelections?.length) return [];
    const all = await this.rawProfiles();
    const mentions = new Set(mentioned);
    const resolved: ResolvedMcpApp[] = [];
    for (const saved of all) {
      if (saved.availability === 'disabled') continue;
      const override = policy.appOverrides[saved.id];
      if (override === 'disabled') continue;
      if (saved.availability === 'explicit' && override !== 'enabled' && !mentions.has(saved.id))
        continue;
      if (saved.executor === 'provider' && saved.providerConsentRevision !== saved.revision)
        continue;
      let catalog: McpAppCatalogResult;
      try {
        catalog = await this.catalog(saved.id);
      } catch {
        continue;
      }
      const currentRaw = await this.connection(saved.id);
      if (!currentRaw) continue;
      const current = normalize(currentRaw);
      if (current.revision !== saved.revision || saved.executor !== current.executor) continue;
      const hash = policyHash(current);
      if (current.executor === 'provider') {
        const names = current.providerTools ?? [];
        if (!names.length) continue;
        const tools = names.flatMap((name) => {
          const tool = catalog.tools.find((item) => item.name === name);
          return tool ? [tool] : [];
        });
        if (tools.length !== names.length) continue;
        resolved.push({
          id: current.id,
          revision: current.revision,
          catalogRevision: catalog.catalogRevision,
          policyHash: hash,
          toolCount: catalog.tools.length,
          name: current.name,
          description: current.description,
          endpoint: current.endpoint,
          availability: current.availability,
          permission: current.permission,
          executor: 'provider',
          providerTools: tools,
        });
      } else {
        resolved.push({
          id: current.id,
          revision: current.revision,
          catalogRevision: catalog.catalogRevision,
          policyHash: hash,
          toolCount: catalog.tools.length,
          name: current.name,
          description: current.description,
          endpoint: current.endpoint,
          availability: current.availability,
          permission: current.permission,
          executor: 'everchat',
        });
      }
    }
    return resolved;
  }

  async credential(
    connection: ResolvedRemoteMcp,
    call: Pick<RemoteMcpCall, 'connection' | 'tool'>,
  ) {
    const saved = await this.connection(connection.id);
    if (
      !saved ||
      saved.revision !== connection.revision ||
      saved.endpoint !== connection.endpoint ||
      connection.id !== call.connection ||
      !connection.tools.some(({ name }) => name === call.tool) ||
      (connection.permission !== undefined &&
        (saved.permission !== connection.permission ||
          saved.executor !== 'provider' ||
          saved.providerConsentRevision !== saved.revision ||
          (saved.providerTools ?? []).length !== connection.tools.length ||
          connection.tools.some(({ name }) => !saved.providerTools?.includes(name))))
    )
      throw stale();
    return { endpoint: saved.endpoint, token: saved.token };
  }

  private async verifiedApp(snapshot: ResolvedMcpApp) {
    const raw = await this.connection(snapshot.id);
    if (!raw) throw appChanged();
    const saved = normalize(raw);
    if (
      saved.revision !== snapshot.revision ||
      policyHash(saved) !== snapshot.policyHash ||
      saved.executor !== snapshot.executor
    )
      throw appChanged();
    const catalog = await this.catalog(snapshot.id);
    if (catalog.catalogRevision !== snapshot.catalogRevision) throw appChanged();
    return { saved, catalog };
  }

  async discoverTools(
    snapshots: readonly ResolvedMcpApp[],
    input: McpDiscoverInput,
  ): Promise<McpDiscoverOutput> {
    const sources = [];
    for (const snapshot of snapshots) {
      if (snapshot.executor !== 'everchat') continue;
      try {
        const { catalog } = await this.verifiedApp(snapshot);
        sources.push({
          appId: snapshot.id,
          name: snapshot.name,
          description: snapshot.description,
          catalogRevision: catalog.catalogRevision,
          tools: catalog.tools,
        });
      } catch (error) {
        if (
          input.app &&
          (input.app === snapshot.id || input.app.toLowerCase() === snapshot.name.toLowerCase())
        )
          throw error;
      }
    }
    return searchMcpTools(sources, input);
  }

  async prepareMcpCall(
    snapshot: ResolvedMcpApp,
    call: { app: string; tool: string; arguments: Record<string, unknown> },
    approval?: {
      appId: string;
      appName: string;
      endpoint: string;
      tool: string;
      title: string;
      definitionHash: string;
      catalogRevision: string;
      policyHash: string;
    },
  ) {
    if (snapshot.executor !== 'everchat' || call.app !== snapshot.id)
      throw new AppError(problem('TOOL_INVALID'), '该应用不支持 EverChat 渐进式调用。');
    const { saved, catalog } = await this.verifiedApp(snapshot);
    const tool = catalog.tools.find((item) => item.name === call.tool);
    if (!tool) throw new AppError(problem('TOOL_INVALID'), '该应用没有已发现的对应工具。');
    const definitionHash = mcpToolDefinitionHash(tool);
    if (approval) {
      if (
        approval.appId !== saved.id ||
        approval.tool !== tool.name ||
        approval.definitionHash !== definitionHash ||
        approval.catalogRevision !== snapshot.catalogRevision ||
        approval.policyHash !== snapshot.policyHash
      )
        throw appChanged();
      return {
        status: 'approved' as const,
        tool: { name: tool.name, title: tool.title, readOnly: tool.readOnly },
        endpoint: saved.endpoint,
        token: saved.token,
      };
    }
    const grant = saved.grantedTools?.[tool.name];
    const granted = Boolean(
      grant && grant.definitionHash === definitionHash && grant.revision === saved.revision,
    );
    if (!mcpToolRequiresApproval(saved, tool, granted))
      return {
        status: 'approved' as const,
        tool: { name: tool.name, title: tool.title, readOnly: tool.readOnly },
        endpoint: saved.endpoint,
        token: saved.token,
      };
    return {
      status: 'approval_required' as const,
      approval: {
        appId: saved.id,
        appName: saved.name,
        endpoint: saved.endpoint,
        tool: tool.name,
        title: tool.title,
        definitionHash,
        catalogRevision: snapshot.catalogRevision,
        policyHash: snapshot.policyHash,
      },
    };
  }

  async grantTool(
    snapshot: ResolvedMcpApp,
    approval: {
      appId: string;
      tool: string;
      definitionHash: string;
      catalogRevision: string;
      policyHash: string;
    },
  ) {
    const { saved, catalog } = await this.verifiedApp(snapshot);
    if (
      approval.appId !== saved.id ||
      approval.catalogRevision !== snapshot.catalogRevision ||
      approval.policyHash !== snapshot.policyHash
    )
      throw appChanged();
    const tool = catalog.tools.find((item) => item.name === approval.tool);
    if (!tool || mcpToolDefinitionHash(tool) !== approval.definitionHash) throw appChanged();
    const grant = { definitionHash: approval.definitionHash, revision: saved.revision };
    return this.storage.transaction(async (tx) => {
      const all = ((await tx.get<Saved[]>(profiles)) ?? []).map(normalize);
      const current = all.find((profile) => profile.id === saved.id);
      if (
        !current ||
        current.revision !== saved.revision ||
        policyHash(current) !== snapshot.policyHash
      )
        throw appChanged();
      current.grantedTools = { ...(current.grantedTools ?? {}), [tool.name]: grant };
      await tx.put(
        profiles,
        all.map((profile) => (profile.id === current.id ? current : profile)),
      );
      return this.publicApp(current);
    });
  }

  async revokeToolGrant(id: string, tool: string) {
    return this.storage.transaction(async (tx) => {
      const all = ((await tx.get<Saved[]>(profiles)) ?? []).map(normalize);
      const current = all.find((profile) => profile.id === id);
      if (!current) throw stale();
      if (current.grantedTools?.[tool]) {
        const grants = { ...current.grantedTools };
        delete grants[tool];
        current.grantedTools = Object.keys(grants).length ? grants : undefined;
        await tx.put(
          profiles,
          all.map((profile) => (profile.id === id ? current : profile)),
        );
      }
      return this.publicApp(current, await tx.get<CachedCatalog>(catalogKey(id)));
    });
  }
}
