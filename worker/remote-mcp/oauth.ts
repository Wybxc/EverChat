import {
  OAuthError,
  checkResourceAllowed,
  discoverOAuthServerInfo,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  resourceUrlFromServerUrl,
  startAuthorization,
  type AuthorizationServerMetadata,
  type FetchLike,
  type OAuthClientInformationMixed,
  type OAuthProtectedResourceMetadata,
  type OAuthTokens,
} from '@modelcontextprotocol/client';
import { remoteMcpEndpoint } from '../../shared/tools/remote-mcp';

export const OAUTH_CALLBACK_PATH = '/api/settings/remote-mcp/oauth/callback';
export const OAUTH_FLOW_TTL = 10 * 60_000;
export const OAUTH_FETCH_TIMEOUT = 15_000;
export const OAUTH_REFRESH_SKEW = 60_000;

export type StoredOAuthTokens = OAuthTokens & {
  expiresAt?: number;
  refreshAt?: number;
};

export interface OAuthDiscovery {
  authorizationServerUrl: string;
  metadata: AuthorizationServerMetadata;
  resourceMetadata?: OAuthProtectedResourceMetadata;
  resource?: string;
  scope?: string;
}

export interface OAuthFlow extends OAuthDiscovery {
  appId: string;
  owner: string;
  revision: string;
  redirectUri: string;
  state: string;
  codeVerifier: string;
  authorizationUrl: string;
  clientInformation: OAuthClientInformationMixed;
  createdAt: number;
  expiresAt: number;
}

export interface OAuthBundle extends OAuthDiscovery {
  version: 1;
  revision: string;
  issuer: string;
  clientInformation: OAuthClientInformationMixed;
  tokens?: StoredOAuthTokens;
  connectedAt: number;
  refreshedAt: number;
}

export const oauthKey = (id: string) => `remote-mcp-oauth-v1:${id}`;
export const oauthFlowKey = (id: string) => `remote-mcp-oauth-flow-v1:${id}`;

/** Every server-controlled endpoint must be public HTTPS; credentials never follow redirects. */
export function guardedOAuthFetch(base: FetchLike): FetchLike {
  return async (input, init) => {
    const url = String(input);
    if (!remoteMcpEndpoint(url)) throw new Error('远程认证服务地址不安全。');
    const timeout = AbortSignal.timeout(OAUTH_FETCH_TIMEOUT);
    const signal = init?.signal ? AbortSignal.any([timeout, init.signal]) : timeout;
    const response = await base(url, { ...init, redirect: 'manual', signal });
    if (response.status >= 300 && response.status < 400) {
      await response.body?.cancel().catch(() => {});
      throw new Error('远程认证服务不能重定向。');
    }
    return response;
  };
}

function secureEndpoint(value: string | undefined) {
  if (!value || !remoteMcpEndpoint(value)) throw new Error('远程认证服务元数据无效。');
  return value;
}

export async function discoverOAuth(endpoint: string, fetchFn: FetchLike): Promise<OAuthDiscovery> {
  const info = await discoverOAuthServerInfo(endpoint, { fetchFn });
  const metadata = info.authorizationServerMetadata;
  if (!metadata) throw new Error('远程服务未提供 OAuth 元数据。');
  const authorizationServerUrl = secureEndpoint(info.authorizationServerUrl);
  secureEndpoint(metadata.issuer);
  secureEndpoint(metadata.authorization_endpoint);
  secureEndpoint(metadata.token_endpoint);
  if (metadata.registration_endpoint) secureEndpoint(metadata.registration_endpoint);
  const revocation = 'revocation_endpoint' in metadata ? metadata.revocation_endpoint : undefined;
  if (revocation) secureEndpoint(revocation);
  if (!metadata.response_types_supported?.includes('code'))
    throw new Error('远程认证服务不支持授权码模式。');
  if (
    metadata.code_challenge_methods_supported &&
    !metadata.code_challenge_methods_supported.includes('S256')
  )
    throw new Error('远程认证服务不支持 PKCE S256。');
  let resource: string | undefined;
  const resourceMetadata = info.resourceMetadata;
  if (resourceMetadata) {
    if (
      !checkResourceAllowed({
        requestedResource: resourceUrlFromServerUrl(endpoint),
        configuredResource: resourceMetadata.resource,
      })
    )
      throw new Error('远程认证服务资源标识无效。');
    secureEndpoint(resourceMetadata.resource);
    resource = resourceMetadata.resource;
  }
  let scope = resourceMetadata?.scopes_supported?.join(' ').trim() || undefined;
  if (
    scope &&
    metadata.scopes_supported?.includes('offline_access') &&
    !scope.split(' ').includes('offline_access')
  )
    scope += ' offline_access';
  return {
    authorizationServerUrl,
    metadata,
    ...(resourceMetadata ? { resourceMetadata } : {}),
    ...(resource ? { resource } : {}),
    ...(scope ? { scope } : {}),
  };
}

export async function registerOAuthClient(
  discovery: OAuthDiscovery,
  redirectUri: string,
  fetchFn: FetchLike,
): Promise<OAuthClientInformationMixed> {
  if (!discovery.metadata.registration_endpoint)
    throw new Error('远程认证服务不支持动态客户端注册。');
  return registerClient(discovery.authorizationServerUrl, {
    metadata: discovery.metadata,
    clientMetadata: {
      client_name: 'EverChat',
      redirect_uris: [redirectUri],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    },
    ...(discovery.scope ? { scope: discovery.scope } : {}),
    fetchFn,
  });
}

export async function createOAuthFlow(input: {
  appId: string;
  owner: string;
  revision: string;
  redirectUri: string;
  state: string;
  discovery: OAuthDiscovery;
  clientInformation: OAuthClientInformationMixed;
}): Promise<OAuthFlow> {
  const started = await startAuthorization(input.discovery.authorizationServerUrl, {
    metadata: input.discovery.metadata,
    clientInformation: input.clientInformation,
    redirectUrl: input.redirectUri,
    ...(input.discovery.scope ? { scope: input.discovery.scope } : {}),
    state: input.state,
    ...(input.discovery.resource ? { resource: input.discovery.resource } : {}),
  });
  const now = Date.now();
  return {
    ...input.discovery,
    appId: input.appId,
    owner: input.owner,
    revision: input.revision,
    redirectUri: input.redirectUri,
    state: input.state,
    codeVerifier: started.codeVerifier,
    authorizationUrl: started.authorizationUrl.href,
    clientInformation: input.clientInformation,
    createdAt: now,
    expiresAt: now + OAUTH_FLOW_TTL,
  };
}

function assertBearer(tokens: OAuthTokens) {
  if (tokens.token_type.toLowerCase() !== 'bearer')
    throw new Error('当前 OAuth 服务返回了不支持的令牌类型。');
}

export function timestampTokens(tokens: OAuthTokens, now = Date.now()): StoredOAuthTokens {
  assertBearer(tokens);
  const lifetime =
    typeof tokens.expires_in === 'number' &&
    Number.isFinite(tokens.expires_in) &&
    tokens.expires_in > 0
      ? tokens.expires_in * 1000
      : undefined;
  return {
    ...tokens,
    ...(lifetime
      ? {
          expiresAt: now + lifetime,
          refreshAt: now + lifetime - Math.min(OAUTH_REFRESH_SKEW, lifetime / 2),
        }
      : {}),
  };
}

export async function exchangeOAuthCode(
  flow: OAuthFlow,
  code: string,
  iss: string | undefined,
  fetchFn: FetchLike,
): Promise<StoredOAuthTokens> {
  const tokens = await exchangeAuthorization(flow.authorizationServerUrl, {
    metadata: flow.metadata,
    clientInformation: flow.clientInformation,
    authorizationCode: code,
    ...(iss ? { iss } : {}),
    codeVerifier: flow.codeVerifier,
    redirectUri: flow.redirectUri,
    ...(flow.resource ? { resource: flow.resource } : {}),
    fetchFn,
  });
  return timestampTokens(tokens);
}

export async function refreshOAuthTokens(
  bundle: OAuthBundle,
  fetchFn: FetchLike,
): Promise<StoredOAuthTokens> {
  const refreshToken = bundle.tokens?.refresh_token;
  if (!refreshToken) throw new Error('OAuth 授权没有刷新令牌。');
  const tokens = await refreshAuthorization(bundle.authorizationServerUrl, {
    metadata: bundle.metadata,
    clientInformation: bundle.clientInformation,
    refreshToken,
    ...(bundle.resource ? { resource: bundle.resource } : {}),
    fetchFn,
  });
  return timestampTokens(tokens);
}

export function isOAuthError(error: unknown): error is OAuthError {
  return error instanceof OAuthError;
}

export function oauthErrorCode(error: unknown): string {
  if (isOAuthError(error)) return String(error.code);
  return error instanceof Error ? error.name : 'oauth_error';
}

export function invalidOAuthCredential(error: unknown): boolean {
  if (!isOAuthError(error)) return false;
  return ['invalid_grant', 'invalid_client', 'unauthorized_client'].includes(String(error.code));
}

function base64(value: string) {
  return btoa(String.fromCharCode(...new TextEncoder().encode(value)));
}

/** Best-effort RFC 7009 revocation. Local deletion is authoritative for EverChat access. */
export async function revokeOAuthBundle(bundle: OAuthBundle, fetchFn: FetchLike) {
  const endpoint =
    'revocation_endpoint' in bundle.metadata ? bundle.metadata.revocation_endpoint : undefined;
  const token = bundle.tokens?.refresh_token ?? bundle.tokens?.access_token;
  if (!endpoint || !token) return;
  const params = new URLSearchParams({
    token,
    token_type_hint: bundle.tokens?.refresh_token ? 'refresh_token' : 'access_token',
  });
  const headers = new Headers({ 'Content-Type': 'application/x-www-form-urlencoded' });
  const client = bundle.clientInformation;
  const method =
    'token_endpoint_auth_method' in client && typeof client.token_endpoint_auth_method === 'string'
      ? client.token_endpoint_auth_method
      : client.client_secret
        ? 'client_secret_basic'
        : 'none';
  if (client.client_secret && method === 'client_secret_basic') {
    headers.set('Authorization', `Basic ${base64(`${client.client_id}:${client.client_secret}`)}`);
  } else {
    params.set('client_id', client.client_id);
    if (client.client_secret) params.set('client_secret', client.client_secret);
  }
  try {
    await fetchFn(endpoint, { method: 'POST', headers, body: params });
  } catch {
    /* local credentials are still removed if the authorization server is unavailable */
  }
}
