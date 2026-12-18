import { createHash, randomUUID } from 'node:crypto';
import {
  InsufficientScopeError,
  SdkHttpError,
  UnauthorizedError,
} from '@modelcontextprotocol/client';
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
  type McpAppExecutor,
  type McpDiscoverInput,
  type McpDiscoverOutput,
  type McpToolGrant,
  type ResolvedMcpApp,
  type ConversationMcpPolicy,
  type McpAppAuthMode,
  type McpOAuthState,
  type McpHostedVendor,
  type McpResolvedExecutor,
  automaticMcpProviderEligible,
  providerHostedMcpSupported,
  mcpPolicyNeedsApproval,
  mcpToolScope,
  selectMcpApps,
  type McpAppResolution,
  type McpAppResolutionFailure,
  type McpAppUnavailableReason,
  type McpSelectionReason,
} from '../../shared/tools/mcp-apps';
import { AppError, problem } from '../../shared/errors/descriptor';
import { listRemoteMcpTools, type RemoteEndpoint } from './client';
import {
  createOAuthFlow,
  discoverOAuth,
  exchangeOAuthCode,
  guardedOAuthFetch,
  invalidOAuthCredential,
  isOAuthError,
  oauthErrorCode,
  oauthFlowKey,
  oauthKey,
  registerOAuthClient,
  refreshOAuthTokens,
  revokeOAuthBundle,
  type OAuthBundle,
  type OAuthFlow,
} from './oauth';

type Saved = {
  id: string;
  revision: string;
  name: string;
  description: string;
  endpoint: string;
  token?: string;
  authMode: McpAppAuthMode;
  oauthState?: McpOAuthState;
  availability: 'auto' | 'explicit' | 'disabled';
  permission: McpAppPermission;
  executor: McpAppExecutor;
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
): Saved => {
  const authMode: McpAppAuthMode = record.authMode ?? (record.token ? 'bearer' : 'none');
  const executor = record.executor ?? 'everchat';
  return {
    ...record,
    description: record.description ?? '',
    authMode,
    ...(authMode === 'oauth'
      ? { oauthState: record.oauthState ?? { status: 'disconnected' as const } }
      : { oauthState: undefined }),
    availability: record.availability ?? 'explicit',
    permission: record.permission ?? 'ask',
    executor,
    ...(authMode === 'bearer' && record.token ? { token: record.token } : { token: undefined }),
    ...(executor === 'provider'
      ? { providerTools: record.providerTools ?? [] }
      : { providerTools: undefined, providerConsentRevision: undefined }),
  };
};
const sanitize = (error: unknown, secrets: readonly (string | undefined)[] = []) => {
  const raw = error instanceof Error ? error.message : '无法读取远程 MCP 工具。';
  return (
    secrets
      .reduce<string>((text, token) => (token ? text.replaceAll(token, '[隐藏]') : text), raw)
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
      .trim()
      .slice(0, 240) || '无法读取远程 MCP 工具。'
  );
};
const oauthRequired = () =>
  new AppError(
    problem('PROVIDER_FAILED'),
    'OAuth 授权已失效或尚未连接，请在「设置 → Apps」中重新连接。',
  );
export type RemoteMcpCredential = {
  endpoint: string;
  token?: string;
  refreshable?: boolean;
};

export class RemoteMcpStore {
  private readonly refreshes = new Map<string, Promise<string>>();
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly fetchFn?: typeof fetch,
  ) {}

  private fetch(input: string | URL, init?: RequestInit) {
    return (this.fetchFn ?? globalThis.fetch)(input, init);
  }

  private oauthFetch() {
    return guardedOAuthFetch((input, init) => this.fetch(input, init));
  }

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
      authMode: saved.authMode,
      ...(saved.authMode === 'oauth'
        ? { oauth: saved.oauthState ?? { status: 'disconnected' as const } }
        : {}),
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
    const priorBundle = await this.storage.get<OAuthBundle>(oauthKey(id));
    let retired: OAuthBundle | undefined;
    const app = await this.storage.transaction(async (tx) => {
      const raw = (await tx.get<Saved[]>(profiles)) ?? [];
      const all = raw.map(normalize);
      const previous = all.find((profile) => profile.id === id);
      if (!previous && all.length >= 12)
        throw new AppError(problem('TOOL_INVALID'), '最多可保存 12 个远程 MCP 应用。');
      const endpoint = new URL(input.endpoint).href;
      const authMode: McpAppAuthMode =
        input.authMode ??
        (typeof input.token === 'string' && input.token
          ? 'bearer'
          : (previous?.authMode ?? (previous?.token ? 'bearer' : 'none')));
      if (authMode === 'oauth' && input.token)
        throw new AppError(problem('TOOL_INVALID'), 'OAuth 连接不能同时填写静态 Bearer 令牌。');
      const token =
        authMode === 'bearer'
          ? input.token === undefined &&
            previous?.endpoint === endpoint &&
            previous.authMode === 'bearer'
            ? previous.token
            : (input.token ?? undefined)
          : undefined;
      const sameConnection = Boolean(
        previous &&
        endpoint === previous.endpoint &&
        authMode === previous.authMode &&
        token === previous.token,
      );
      const revision = sameConnection ? previous!.revision : randomUUID();
      const availability = input.availability ?? previous?.availability ?? 'auto';
      const permission = input.permission ?? previous?.permission ?? 'ask';
      const executor: McpAppExecutor = input.executor ?? previous?.executor ?? 'auto';
      let providerTools: string[] | undefined;
      if (executor === 'provider') {
        const fallback = previous?.executor === 'provider' ? (previous.providerTools ?? []) : [];
        providerTools = input.tools ?? fallback;
        if (!providerTools?.length)
          throw new AppError(problem('TOOL_INVALID'), '供应商托管模式需要预先固定工具子集。');
        if (providerTools.length > MAX_MCP_PROVIDER_TOOLS)
          throw new AppError(problem('TOOL_INVALID'), '供应商托管的工具子集过大。');
        if (new Set(providerTools).size !== providerTools.length)
          throw new AppError(problem('TOOL_INVALID'), '供应商托管工具不能重复。');
      }
      let providerConsentRevision: string | undefined;
      if (executor === 'provider') {
        const stillConsented = Boolean(
          previous?.executor === 'provider' &&
          previous.providerConsentRevision === previous.revision &&
          previous.revision === revision,
        );
        if (input.providerConsent === false) providerConsentRevision = undefined;
        else if (input.providerConsent === true) providerConsentRevision = revision;
        else if (stillConsented) providerConsentRevision = previous!.providerConsentRevision;
        if (providerConsentRevision !== revision)
          throw new AppError(
            problem('TOOL_INVALID'),
            '供应商托管模式需要明确同意将 MCP 令牌发送给模型供应商。',
          );
      }
      const candidate: Saved = {
        id,
        revision,
        name: input.name,
        description: input.description ?? previous?.description ?? '',
        endpoint,
        ...(token ? { token } : {}),
        authMode,
        ...(authMode === 'oauth'
          ? {
              oauthState:
                previous?.authMode === 'oauth' && previous.revision === revision
                  ? (previous.oauthState ?? { status: 'disconnected' as const })
                  : { status: 'disconnected' as const },
            }
          : {}),
        availability,
        permission,
        executor,
        ...(providerConsentRevision ? { providerConsentRevision } : {}),
        ...(executor === 'provider' ? { providerTools } : {}),
        discovery:
          previous && previous.revision === revision
            ? (previous.discovery ?? { status: 'pending', refreshedAt: 0 })
            : { status: 'pending', refreshedAt: 0 },
      };
      if (
        previous &&
        previous.revision === revision &&
        policyHash(previous) === policyHash(candidate) &&
        previous.grantedTools
      )
        candidate.grantedTools = previous.grantedTools;
      const next = [...all.filter((profile) => profile.id !== id), candidate];
      await tx.put(profiles, next);
      if (previous?.revision !== revision) {
        await tx.delete(catalogKey(id));
        await tx.delete(oauthKey(id));
        await tx.delete(oauthFlowKey(id));
        if (priorBundle) retired = priorBundle;
      }
      const cached =
        previous?.revision === revision ? await tx.get<CachedCatalog>(catalogKey(id)) : undefined;
      return this.publicApp(candidate, cached);
    });
    if (retired) await revokeOAuthBundle(retired, this.oauthFetch());
    return app;
  }

  async remove(id: string) {
    const bundle = await this.storage.get<OAuthBundle>(oauthKey(id));
    await this.storage.transaction(async (tx) => {
      await tx.put(
        profiles,
        ((await tx.get<Saved[]>(profiles)) ?? []).filter((item) => item.id !== id),
      );
      await tx.delete(catalogKey(id));
      await tx.delete(oauthKey(id));
      await tx.delete(oauthFlowKey(id));
    });
    if (bundle) await revokeOAuthBundle(bundle, this.oauthFetch());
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

  private async oauthSecrets(id: string, saved?: Saved) {
    const bundle = await this.storage.get<OAuthBundle>(oauthKey(id));
    return [saved?.token, bundle?.tokens?.access_token, bundle?.tokens?.refresh_token].filter(
      (value): value is string => Boolean(value),
    );
  }

  private async markOAuthFailure(saved: Saved, error: string, clear = false) {
    await this.storage.transaction(async (tx) => {
      const all = ((await tx.get<Saved[]>(profiles)) ?? []).map(normalize);
      const current = all.find((profile) => profile.id === saved.id);
      if (!current || current.revision !== saved.revision || current.authMode !== 'oauth') return;
      current.oauthState = {
        status: 'reconnect_required',
        ...(current.oauthState?.connectedAt ? { connectedAt: current.oauthState.connectedAt } : {}),
        error,
      };
      await tx.put(
        profiles,
        all.map((profile) => (profile.id === saved.id ? current : profile)),
      );
      if (clear) await tx.delete(oauthKey(saved.id));
    });
  }

  private async performOAuthRefresh(saved: Saved, bundle: OAuthBundle): Promise<string> {
    let refreshed;
    try {
      refreshed = await refreshOAuthTokens(bundle, this.oauthFetch());
    } catch (error) {
      if (isOAuthError(error)) {
        await this.markOAuthFailure(saved, oauthErrorCode(error), invalidOAuthCredential(error));
        throw oauthRequired();
      }
      throw new AppError(
        problem('PROVIDER_FAILED'),
        '暂时无法刷新 OAuth 授权，请稍后重试或在「设置 → Apps」中重新连接。',
      );
    }
    const now = Date.now();
    return this.storage.transaction(async (tx) => {
      const all = ((await tx.get<Saved[]>(profiles)) ?? []).map(normalize);
      const current = all.find((profile) => profile.id === saved.id);
      const stored = await tx.get<OAuthBundle>(oauthKey(saved.id));
      if (
        !current ||
        current.authMode !== 'oauth' ||
        current.revision !== saved.revision ||
        stored?.revision !== saved.revision ||
        !stored.tokens?.access_token
      )
        throw oauthRequired();
      if (stored.tokens.access_token !== bundle.tokens?.access_token)
        return stored.tokens.access_token;
      const updated: OAuthBundle = { ...stored, tokens: refreshed, refreshedAt: now };
      current.oauthState = {
        status: 'connected',
        connectedAt: current.oauthState?.connectedAt ?? stored.connectedAt,
        refreshedAt: now,
      };
      await tx.put(oauthKey(saved.id), updated);
      await tx.put(
        profiles,
        all.map((profile) => (profile.id === saved.id ? current : profile)),
      );
      return refreshed.access_token;
    });
  }

  private async oauthAccessToken(saved: Saved, force = false): Promise<string> {
    if (saved.authMode !== 'oauth') {
      if (!saved.token) throw stale();
      return saved.token;
    }
    const pending = this.refreshes.get(saved.id);
    if (pending) return pending;
    const bundle = await this.storage.get<OAuthBundle>(oauthKey(saved.id));
    if (!bundle || bundle.revision !== saved.revision || !bundle.tokens?.access_token) {
      await this.markOAuthFailure(saved, 'authorization_required', true);
      throw oauthRequired();
    }
    if (!force && (!bundle.tokens.refreshAt || Date.now() < bundle.tokens.refreshAt))
      return bundle.tokens.access_token;
    if (!bundle.tokens.refresh_token) {
      await this.markOAuthFailure(saved, 'refresh_token_missing');
      throw oauthRequired();
    }
    const refresh = this.performOAuthRefresh(saved, bundle).finally(() => {
      if (this.refreshes.get(saved.id) === refresh) this.refreshes.delete(saved.id);
    });
    this.refreshes.set(saved.id, refresh);
    return refresh;
  }

  private async endpointFor(saved: Saved): Promise<RemoteEndpoint> {
    if (saved.authMode !== 'oauth') return { endpoint: saved.endpoint, token: saved.token };
    const token = await this.oauthAccessToken(saved);
    return {
      endpoint: saved.endpoint,
      token,
      refreshToken: () => this.oauthAccessToken(saved, true),
    };
  }

  async beginOAuth(
    id: string,
    input: { owner: string; redirectUri: string },
  ): Promise<{ authorizationUrl: string }> {
    const saved = await this.connection(id);
    if (!saved) throw stale();
    if (saved.authMode !== 'oauth')
      throw new AppError(problem('TOOL_INVALID'), '请先将应用的认证方式设为 OAuth。');
    const fetchFn = this.oauthFetch();
    let discovery;
    try {
      discovery = await discoverOAuth(saved.endpoint, fetchFn);
    } catch {
      throw new AppError(
        problem('PROVIDER_FAILED'),
        '无法发现远程服务的 OAuth 配置，请检查应用地址或服务的 OAuth 元数据。',
      );
    }
    const existing = await this.storage.get<OAuthBundle>(oauthKey(id));
    let clientInformation;
    if (
      existing &&
      existing.revision === saved.revision &&
      existing.issuer === discovery.metadata.issuer &&
      existing.authorizationServerUrl === discovery.authorizationServerUrl
    )
      clientInformation = existing.clientInformation;
    else {
      try {
        clientInformation = await registerOAuthClient(discovery, input.redirectUri, fetchFn);
      } catch {
        throw new AppError(
          problem('PROVIDER_FAILED'),
          '远程认证服务不支持或拒绝动态客户端注册，暂时无法连接。',
        );
      }
    }
    const random = crypto.getRandomValues(new Uint8Array(32));
    const suffix = btoa(String.fromCharCode(...random))
      .replaceAll('+', '-')
      .replaceAll('/', '_')
      .replaceAll('=', '');
    const state = `${id}.${suffix}`;
    let flow;
    try {
      flow = await createOAuthFlow({
        appId: id,
        owner: input.owner,
        revision: saved.revision,
        redirectUri: input.redirectUri,
        state,
        discovery,
        clientInformation,
      });
    } catch {
      throw new AppError(
        problem('PROVIDER_FAILED'),
        '远程认证服务配置不兼容，无法开始 OAuth 授权。',
      );
    }
    await this.storage.put(oauthFlowKey(id), flow);
    return { authorizationUrl: flow.authorizationUrl };
  }

  async completeOAuth(input: {
    state: string;
    owner: string;
    code?: string;
    error?: string;
    iss?: string;
  }): Promise<
    | { ok: true; appId: string }
    | {
        ok: false;
        appId?: string;
        code: 'invalid_state' | 'expired' | 'denied' | 'changed' | 'failed';
      }
  > {
    const separator = input.state.indexOf('.');
    const appId = input.state.slice(0, separator);
    const suffix = input.state.slice(separator + 1);
    if (
      separator < 0 ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(appId) ||
      !/^[A-Za-z0-9_-]{43}$/.test(suffix)
    )
      return { ok: false, code: 'invalid_state' };
    const key = oauthFlowKey(appId);
    const flow = await this.storage.get<OAuthFlow>(key);
    if (!flow || flow.appId !== appId || flow.state !== input.state || flow.owner !== input.owner)
      return { ok: false, code: 'invalid_state' };
    await this.storage.delete(key);
    if (Date.now() > flow.expiresAt) return { ok: false, appId, code: 'expired' };
    const saved = await this.connection(appId);
    if (!saved || saved.authMode !== 'oauth' || saved.revision !== flow.revision)
      return { ok: false, appId, code: 'changed' };
    if (input.error)
      return { ok: false, appId, code: input.error === 'access_denied' ? 'denied' : 'failed' };
    if (!input.code || input.code.length > 4096) return { ok: false, appId, code: 'failed' };
    let tokens;
    try {
      tokens = await exchangeOAuthCode(flow, input.code, input.iss, this.oauthFetch());
    } catch (error) {
      if (invalidOAuthCredential(error)) await this.storage.delete(oauthKey(appId));
      return { ok: false, appId, code: 'failed' };
    }
    const previousBundle = await this.storage.get<OAuthBundle>(oauthKey(appId));
    const now = Date.now();
    const newRevision = randomUUID();
    const bundle: OAuthBundle = {
      version: 1,
      revision: newRevision,
      issuer: flow.metadata.issuer,
      authorizationServerUrl: flow.authorizationServerUrl,
      metadata: flow.metadata,
      ...(flow.resourceMetadata ? { resourceMetadata: flow.resourceMetadata } : {}),
      ...(flow.resource ? { resource: flow.resource } : {}),
      ...(flow.scope ? { scope: flow.scope } : {}),
      clientInformation: flow.clientInformation,
      tokens,
      connectedAt: now,
      refreshedAt: now,
    };
    const success = await this.storage.transaction(async (tx) => {
      const all = ((await tx.get<Saved[]>(profiles)) ?? []).map(normalize);
      const current = all.find((profile) => profile.id === appId);
      if (!current || current.authMode !== 'oauth' || current.revision !== flow.revision)
        return false;
      const updated: Saved = {
        ...current,
        revision: newRevision,
        grantedTools: undefined,
        oauthState: { status: 'connected', connectedAt: now, refreshedAt: now },
        discovery: { status: 'pending', refreshedAt: 0 },
      };
      delete updated.grantedTools;
      delete updated.providerConsentRevision;
      await tx.put(
        profiles,
        all.map((profile) => (profile.id === appId ? updated : profile)),
      );
      await tx.put(oauthKey(appId), bundle);
      await tx.delete(catalogKey(appId));
      return true;
    });
    if (!success) return { ok: false, appId, code: 'changed' };
    if (
      previousBundle &&
      previousBundle.tokens?.refresh_token !== tokens.refresh_token &&
      previousBundle.tokens?.access_token !== tokens.access_token
    )
      await revokeOAuthBundle(previousBundle, this.oauthFetch());
    return { ok: true, appId };
  }

  async disconnectOAuth(id: string) {
    const bundle = await this.storage.get<OAuthBundle>(oauthKey(id));
    const updated = await this.storage.transaction(async (tx) => {
      const all = ((await tx.get<Saved[]>(profiles)) ?? []).map(normalize);
      const current = all.find((profile) => profile.id === id);
      if (!current) throw stale();
      if (current.authMode !== 'oauth')
        throw new AppError(problem('TOOL_INVALID'), '此应用未使用 OAuth 认证。');
      const revision = bundle ? randomUUID() : current.revision;
      const next: Saved = {
        ...current,
        revision,
        oauthState: { status: 'disconnected' },
        discovery: { status: 'pending', refreshedAt: 0 },
      };
      delete next.grantedTools;
      delete next.providerConsentRevision;
      await tx.put(
        profiles,
        all.map((profile) => (profile.id === id ? next : profile)),
      );
      await tx.delete(oauthKey(id));
      await tx.delete(oauthFlowKey(id));
      if (revision !== current.revision) await tx.delete(catalogKey(id));
      return this.publicApp(next);
    });
    if (bundle) await revokeOAuthBundle(bundle, this.oauthFetch());
    return updated;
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
      tools = await listRemoteMcpTools(await this.endpointFor(saved));
    } catch (error) {
      const message = sanitize(error, await this.oauthSecrets(id, saved));
      if (
        saved.authMode === 'oauth' &&
        !(error instanceof AppError) &&
        ((error instanceof SdkHttpError && [401, 403].includes(error.status)) ||
          error instanceof InsufficientScopeError ||
          error instanceof UnauthorizedError)
      )
        await this.markOAuthFailure(
          saved,
          error instanceof SdkHttpError && error.status === 403
            ? 'insufficient_scope'
            : 'authorization_rejected',
        );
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
    if (before.authMode === 'oauth' && before.oauthState?.status === 'disconnected')
      return this.publicApp(before, await this.storage.get<CachedCatalog>(catalogKey(id)));
    try {
      return (await this.catalog(id, true)).app;
    } catch (error) {
      const current = await this.connection(id);
      if (!current) throw stale();
      if (current.revision !== before.revision)
        return this.publicApp(current, await this.storage.get<CachedCatalog>(catalogKey(id)));
      const message = sanitize(error, await this.oauthSecrets(id, current));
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
        const scope = mcpToolScope(selection.tools);
        const selected =
          scope.kind === 'all'
            ? catalog.tools
            : catalog.tools.filter(({ name }) => scope.tools.includes(name));
        if (scope.kind === 'selected' && selected.length !== scope.tools.length) throw stale();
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

  private async freshCachedCatalog(saved: Saved) {
    const cached = await this.storage.get<CachedCatalog>(catalogKey(saved.id));
    if (
      cached &&
      cached.revision === saved.revision &&
      Date.now() - cached.savedAt < MCP_APP_DISCOVERY_TTL
    )
      return cached;
  }

  private snapshot(
    saved: Saved,
    executor: McpResolvedExecutor,
    tools?: RemoteMcpTool[],
    selectionReasons: McpSelectionReason[] = [],
  ) {
    return {
      id: saved.id,
      revision: saved.revision,
      policyHash: policyHash(saved),
      ...(tools ? { toolCount: tools.length } : {}),
      name: saved.name,
      description: saved.description,
      endpoint: saved.endpoint,
      availability: saved.availability,
      permission: saved.permission,
      executor,
      configuredExecutor: saved.executor,
      selectionReasons,
      ...(executor === 'provider' && saved.executor === 'auto' && tools
        ? { providerTools: tools }
        : {}),
    } satisfies ResolvedMcpApp;
  }

  async resolveApps(
    policy: ConversationMcpPolicy,
    mentioned: readonly string[] = [],
    options: { vendor?: McpHostedVendor } = {},
  ): Promise<McpAppResolution> {
    if (!policy.enabled || policy.legacySelections?.length)
      return { available: [], unavailable: [] };
    const all = await this.rawProfiles();
    const available: ResolvedMcpApp[] = [];
    const unavailable: McpAppResolutionFailure[] = [];
    const selected = selectMcpApps(all, policy, mentioned);
    const selectedIds = new Set(selected.map(({ app }) => app.id));
    for (const id of mentioned) {
      if (selectedIds.has(id) || selected.some(({ app }) => app.id === id)) continue;
      const raw = all.find((app) => app.id === id);
      const reason: McpAppUnavailableReason = !raw
        ? 'not_found'
        : raw.availability === 'disabled' || policy.appOverrides[id] === 'disabled'
          ? 'disabled'
          : 'not_found';
      unavailable.push({
        id,
        name: raw?.name ?? id,
        reasons: ['message-mention'],
        reason,
      });
    }
    const results = await mapLimit(selected, 4, async ({ app, reasons }) => {
      const saved = normalize(app as Saved);
      const fail = (reason: McpAppUnavailableReason): { failure: McpAppResolutionFailure } => ({
        failure: {
          id: saved.id,
          name: saved.name,
          reasons: reasons as McpSelectionReason[],
          reason,
        },
      });
      if (saved.authMode === 'oauth' && saved.oauthState?.status !== 'connected')
        return fail('oauth_required');
      const cached = await this.freshCachedCatalog(saved);
      if (saved.executor === 'provider') {
        if (saved.providerConsentRevision !== saved.revision)
          return fail('provider_consent_required');
        let catalog: McpAppCatalogResult;
        try {
          catalog = await this.catalog(saved.id);
        } catch {
          return fail('catalog_unavailable');
        }
        const current = await this.connection(saved.id);
        if (!current || current.revision !== saved.revision || current.executor !== 'provider')
          return fail('changed');
        const names = current.providerTools ?? [];
        const tools = names.flatMap((name) => {
          const tool = catalog.tools.find((item) => item.name === name);
          return tool ? [tool] : [];
        });
        if (!names.length || tools.length !== names.length)
          return fail('provider_tools_unavailable');
        return {
          app: {
            ...this.snapshot(current, 'provider', catalog.tools, reasons),
            catalogRevision: catalog.catalogRevision,
            providerTools: tools,
          },
        };
      }
      if (
        saved.executor === 'auto' &&
        cached &&
        automaticMcpProviderEligible(
          options.vendor,
          {
            authMode: saved.authMode,
            hasToken: Boolean(saved.token),
            permission: saved.permission,
          },
          cached.tools,
        )
      )
        return {
          app: {
            ...this.snapshot(saved, 'provider', cached.tools, reasons),
            autoVendor: options.vendor,
            catalogRevision: cached.catalogRevision ?? catalogRevision(cached.tools),
            providerTools: cached.tools,
          },
        };
      return {
        app: {
          ...this.snapshot(saved, 'everchat', cached?.tools, reasons),
        },
      };
    });
    for (const result of results)
      if ('failure' in result && result.failure) unavailable.push(result.failure);
      else if ('app' in result && result.app) available.push(result.app);
    return { available, unavailable };
  }

  async credential(
    connection: ResolvedRemoteMcp,
    call: Pick<RemoteMcpCall, 'connection' | 'tool'>,
  ): Promise<RemoteMcpCredential> {
    const saved = await this.connection(connection.id);
    if (
      !saved ||
      saved.revision !== connection.revision ||
      saved.endpoint !== connection.endpoint ||
      connection.id !== call.connection ||
      !connection.tools.some(({ name }) => name === call.tool)
    )
      throw stale();
    if (connection.permission !== undefined) {
      const explicit =
        saved.executor === 'provider' &&
        saved.permission === connection.permission &&
        saved.providerConsentRevision === saved.revision &&
        (saved.providerTools ?? []).length === connection.tools.length &&
        connection.tools.every(({ name }) => saved.providerTools?.includes(name));
      const automatic =
        saved.executor === 'auto' &&
        saved.authMode === 'none' &&
        !saved.token &&
        saved.permission === connection.permission &&
        !mcpPolicyNeedsApproval(saved.permission, connection.tools) &&
        connection.tools.length >= 1 &&
        connection.tools.length <= MAX_MCP_PROVIDER_TOOLS;
      if (!explicit && !automatic) throw stale();
    }
    if (saved.authMode === 'oauth') {
      return {
        endpoint: saved.endpoint,
        token: await this.oauthAccessToken(saved),
        refreshable: true,
      };
    }
    return { endpoint: saved.endpoint, token: saved.token };
  }

  async refreshCredential(
    connection: ResolvedRemoteMcp,
    call: Pick<RemoteMcpCall, 'connection' | 'tool'>,
  ): Promise<RemoteMcpCredential> {
    const saved = await this.connection(connection.id);
    if (
      !saved ||
      saved.authMode !== 'oauth' ||
      saved.revision !== connection.revision ||
      saved.endpoint !== connection.endpoint ||
      connection.id !== call.connection ||
      !connection.tools.some(({ name }) => name === call.tool)
    )
      throw stale();
    return {
      endpoint: saved.endpoint,
      token: await this.oauthAccessToken(saved, true),
      refreshable: true,
    };
  }

  async refreshMcpCallCredential(
    snapshot: ResolvedMcpApp,
    call: { app: string; tool: string; arguments: Record<string, unknown> },
  ): Promise<RemoteMcpCredential> {
    if (snapshot.executor !== 'everchat' || call.app !== snapshot.id)
      throw new AppError(problem('TOOL_INVALID'), '该应用不支持 EverChat 渐进式调用。');
    const saved = await this.verifiedApp(snapshot);
    if (saved.authMode === 'oauth') {
      return {
        endpoint: saved.endpoint,
        token: await this.oauthAccessToken(saved, true),
        refreshable: true,
      };
    }
    return { endpoint: saved.endpoint, token: saved.token };
  }

  private async verifiedApp(snapshot: ResolvedMcpApp) {
    const raw = await this.connection(snapshot.id);
    if (!raw) throw appChanged();
    const saved = normalize(raw);
    if (saved.revision !== snapshot.revision || policyHash(saved) !== snapshot.policyHash)
      throw appChanged();
    if (saved.executor === 'auto') {
      if (snapshot.configuredExecutor !== 'auto') throw appChanged();
      if (snapshot.executor === 'provider') {
        // The pinned subset may outlive the cache TTL during a long task. It stays
        // bounded to the original tools; only credentials/policy/catalog identity changes invalidate it.
        const cached = await this.storage.get<CachedCatalog>(catalogKey(saved.id));
        if (
          !cached ||
          cached.revision !== saved.revision ||
          !snapshot.autoVendor ||
          !automaticMcpProviderEligible(
            snapshot.autoVendor,
            {
              authMode: saved.authMode,
              hasToken: Boolean(saved.token),
              permission: saved.permission,
            },
            cached.tools,
          ) ||
          !providerHostedMcpSupported(
            snapshot.autoVendor,
            saved.permission,
            snapshot.providerTools ?? [],
          ) ||
          snapshot.providerTools?.length !== cached.tools.length ||
          snapshot.providerTools?.some(
            (tool, index) =>
              tool.name !== cached.tools[index].name ||
              mcpToolDefinitionHash(tool) !== mcpToolDefinitionHash(cached.tools[index]),
          )
        )
          throw appChanged();
      } else if (snapshot.executor !== 'everchat') throw appChanged();
    } else {
      if (
        saved.executor !== snapshot.executor ||
        (snapshot.configuredExecutor !== undefined &&
          snapshot.configuredExecutor !== saved.executor)
      )
        throw appChanged();
    }
    return saved;
  }

  async discoverTools(
    snapshots: readonly ResolvedMcpApp[],
    input: McpDiscoverInput,
  ): Promise<McpDiscoverOutput> {
    const everchat = snapshots.filter((snapshot) => snapshot.executor === 'everchat');
    const target = input.app?.toLowerCase();
    const targeted = Boolean(input.app);
    const candidates = targeted
      ? everchat.filter(
          (snapshot) => snapshot.id === input.app || snapshot.name.toLowerCase() === target,
        )
      : everchat;
    if (targeted && !candidates.length)
      throw new AppError(problem('TOOL_INVALID'), '该应用在本轮不可用或未授权。');
    const sources = (
      await mapLimit(candidates, 4, async (snapshot) => {
        try {
          const saved = await this.verifiedApp(snapshot);
          const catalog = await this.catalog(saved.id);
          return {
            appId: snapshot.id,
            name: snapshot.name,
            description: snapshot.description,
            tools: catalog.tools,
          };
        } catch (error) {
          if (targeted) throw error;
          return null;
        }
      })
    ).filter((source): source is NonNullable<typeof source> => Boolean(source));
    const output = searchMcpTools(sources, input);
    if ('tool' in input && !output.tool)
      throw new AppError(problem('TOOL_INVALID'), '该应用没有已发现的对应工具。');
    return output;
  }

  private async approvedCredential(saved: Saved): Promise<RemoteMcpCredential> {
    if (saved.authMode === 'oauth') {
      return {
        endpoint: saved.endpoint,
        token: await this.oauthAccessToken(saved),
        refreshable: true,
      };
    }
    return { endpoint: saved.endpoint, token: saved.token };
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
      catalogRevision?: string;
      policyHash: string;
    },
  ) {
    if (snapshot.executor !== 'everchat' || call.app !== snapshot.id)
      throw new AppError(problem('TOOL_INVALID'), '该应用不支持 EverChat 渐进式调用。');
    const saved = await this.verifiedApp(snapshot);
    const catalog = await this.catalog(saved.id);
    const tool = catalog.tools.find((item) => item.name === call.tool);
    if (!tool) throw new AppError(problem('TOOL_INVALID'), '该应用没有已发现的对应工具。');
    const definitionHash = mcpToolDefinitionHash(tool);
    if (approval) {
      if (
        approval.appId !== saved.id ||
        approval.tool !== tool.name ||
        approval.definitionHash !== definitionHash ||
        approval.policyHash !== snapshot.policyHash
      )
        throw appChanged();
      return {
        status: 'approved' as const,
        tool: { name: tool.name, title: tool.title, readOnly: tool.readOnly },
        ...(await this.approvedCredential(saved)),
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
        ...(await this.approvedCredential(saved)),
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
      catalogRevision?: string;
      policyHash: string;
    },
  ) {
    const saved = await this.verifiedApp(snapshot);
    if (approval.appId !== saved.id || approval.policyHash !== snapshot.policyHash)
      throw appChanged();
    const catalog = await this.catalog(saved.id);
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

async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await run(items[index]);
      }
    }),
  );
  return results;
}
