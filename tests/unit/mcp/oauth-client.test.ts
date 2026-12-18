import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RemoteMcpTool } from '../../../shared/tools/remote-mcp';
import { RemoteMcpStore } from '../../../worker/remote-mcp/store';

const owner = '["https://access.example.org","user-1"]';
const endpoint = 'https://mcp.example.org/mcp';
const callback = 'https://chat.example.org/api/settings/remote-mcp/oauth/callback';
const tool: RemoteMcpTool = {
  name: 'read_note',
  title: 'Read note',
  description: 'Read a note',
  readOnly: true,
  inputSchema: '{"type":"object","properties":{"id":{"type":"string"}}}',
};

function fixture() {
  const data = new Map<string, unknown>();
  const tx = {
    get: async <T>(key: string) => data.get(key) as T | undefined,
    put: async (key: string, value: unknown) => void data.set(key, structuredClone(value)),
    delete: async (key: string) => void data.delete(key),
  };
  const storage = {
    ...tx,
    transaction: async <T>(fn: (transaction: typeof tx) => Promise<T>) => fn(tx),
  } as unknown as DurableObjectStorage;
  return { data, storage };
}

test('OAuth outbound flow discovers, registers, exchanges, refreshes and revokes without exposing tokens', async (t) => {
  const { data, storage } = fixture();
  const requests: string[] = [];
  let refreshCount = 0;
  let revoked = '';
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const raw = input instanceof Request ? input.url : String(input);
    const url = new URL(raw);
    const method = init?.method ?? 'GET';
    requests.push(`${method} ${url.origin}${url.pathname}`);
    const headers = new Headers(init?.headers);
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
      return Response.json({
        resource: endpoint,
        authorization_servers: ['https://auth.example.org'],
        scopes_supported: ['notes:read'],
        bearer_methods_supported: ['header'],
      });
    }
    if (url.hostname === 'auth.example.org' && url.pathname.startsWith('/.well-known/')) {
      return Response.json({
        issuer: 'https://auth.example.org',
        authorization_endpoint: 'https://auth.example.org/authorize',
        token_endpoint: 'https://auth.example.org/token',
        registration_endpoint: 'https://auth.example.org/register',
        revocation_endpoint: 'https://auth.example.org/revoke',
        response_types_supported: ['code'],
        grant_types_supported: ['authorization_code', 'refresh_token'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['none'],
        revocation_endpoint_auth_methods_supported: ['none'],
        scopes_supported: ['notes:read', 'offline_access'],
      });
    }
    if (url.hostname === 'auth.example.org' && url.pathname === '/register') {
      const body = JSON.parse(String(init?.body));
      assert.deepEqual(body.redirect_uris, [callback]);
      assert.equal(body.token_endpoint_auth_method, 'none');
      return Response.json({
        ...body,
        client_id: 'everchat-client',
        client_id_issued_at: Math.floor(Date.now() / 1000),
      });
    }
    if (url.hostname === 'auth.example.org' && url.pathname === '/token') {
      const params = new URLSearchParams(String(init?.body));
      if (params.get('grant_type') === 'authorization_code') {
        assert.equal(params.get('code'), 'code-1');
        assert.equal(params.get('redirect_uri'), callback);
        assert.equal(params.get('client_id'), 'everchat-client');
        assert.ok((params.get('code_verifier') ?? '').length >= 43);
        assert.equal(params.get('resource'), endpoint);
        return Response.json({
          access_token: 'access-token-1',
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: 'refresh-token-1',
          scope: 'notes:read offline_access',
        });
      }
      if (params.get('grant_type') === 'refresh_token') {
        assert.equal(params.get('refresh_token'), 'refresh-token-1');
        refreshCount++;
        return Response.json({
          access_token: 'access-token-2',
          token_type: 'Bearer',
          expires_in: 3600,
          refresh_token: 'refresh-token-2',
        });
      }
      return Response.json({ error: 'invalid_grant' }, { status: 400 });
    }
    if (url.hostname === 'auth.example.org' && url.pathname === '/revoke') {
      revoked = new URLSearchParams(String(init?.body)).get('token') ?? '';
      return new Response(null, { status: 200 });
    }
    assert.equal(url.href, endpoint);
    if (method !== 'POST') return new Response(null, { status: 405 });
    const request = JSON.parse(String(init?.body));
    if (request.id === undefined) return new Response(null, { status: 202 });
    if (request.method === 'initialize') {
      return Response.json({
        jsonrpc: '2.0',
        id: request.id,
        result: {
          protocolVersion: '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: 'Fixture', version: '1' },
        },
      });
    }
    if (request.method === 'tools/list') {
      const authorization = headers.get('Authorization');
      if (authorization !== 'Bearer access-token-2') return new Response(null, { status: 401 });
      return Response.json({
        jsonrpc: '2.0',
        id: request.id,
        result: { tools: [{ ...tool, inputSchema: JSON.parse(tool.inputSchema) }] },
      });
    }
    throw new Error(`Unexpected request ${request.method}`);
  }) as typeof fetch;
  t.mock.method(globalThis, 'fetch', fakeFetch);
  const store = new RemoteMcpStore(storage, fakeFetch);
  const appId = crypto.randomUUID();
  const created = await store.save(appId, {
    name: 'Notes',
    endpoint,
    authMode: 'oauth',
    availability: 'auto',
    permission: 'allow-all',
    executor: 'everchat',
  });
  assert.equal(created.authMode, 'oauth');
  assert.equal(created.oauth?.status, 'disconnected');
  assert.equal(created.discovery.status, 'pending');
  assert.equal(requests.length, 0);

  const started = await store.beginOAuth(appId, { owner, redirectUri: callback });
  const authorization = new URL(started.authorizationUrl);
  assert.equal(authorization.origin, 'https://auth.example.org');
  assert.equal(authorization.pathname, '/authorize');
  assert.equal(authorization.searchParams.get('response_type'), 'code');
  assert.equal(authorization.searchParams.get('client_id'), 'everchat-client');
  assert.equal(authorization.searchParams.get('code_challenge_method'), 'S256');
  assert.equal(authorization.searchParams.get('redirect_uri'), callback);
  assert.equal(authorization.searchParams.get('resource'), endpoint);
  assert.match(authorization.searchParams.get('code_challenge') ?? '', /^[A-Za-z0-9_-]{43}$/);
  assert.match(authorization.searchParams.get('scope') ?? '', /notes:read/);
  assert.match(authorization.searchParams.get('scope') ?? '', /offline_access/);
  const state = authorization.searchParams.get('state') ?? '';
  assert.match(state, new RegExp(`^${appId}\\.[A-Za-z0-9_-]{43}$`));

  // State is bound to the initiating owner and cannot be replayed.
  assert.deepEqual(await store.completeOAuth({ state, owner: 'another-user', code: 'code-1' }), {
    ok: false,
    code: 'invalid_state',
  });
  const completed = await store.completeOAuth({ state, owner, code: 'code-1' });
  assert.deepEqual(completed, { ok: true, appId });
  assert.deepEqual(await store.completeOAuth({ state, owner, code: 'code-1' }), {
    ok: false,
    code: 'invalid_state',
  });
  const [connected] = await store.list();
  assert.equal(connected.oauth?.status, 'connected');
  assert.ok(connected.oauth?.connectedAt);
  assert.notEqual(connected.revision, created.revision);
  assert.equal(connected.authMode, 'oauth');
  const serialized = JSON.stringify(connected);
  for (const secret of ['access-token', 'refresh-token', 'code-verifier', state]) {
    assert.doesNotMatch(serialized, new RegExp(secret));
  }
  assert.equal(serialized.includes('everchat-client'), false);

  // OAuth connection changes invalidate the prior revision; a fresh snapshot is issued.
  const { available } = await store.resolveApps({ enabled: true, appOverrides: {} });
  assert.equal(available.length, 1);
  assert.equal(available[0].executor, 'everchat');
  assert.equal(available[0].catalogRevision, undefined);

  // Expire the access token's proactive refresh window; discovery refreshes it first.
  const bundleKey = `remote-mcp-oauth-v1:${appId}`;
  const bundle = data.get(bundleKey) as {
    tokens: { access_token: string; refresh_token: string; refreshAt: number };
  };
  bundle.tokens.refreshAt = Date.now() - 1;
  data.set(bundleKey, structuredClone(bundle));
  const prepared = await store.prepareMcpCall(available[0], {
    app: appId,
    tool: 'read_note',
    arguments: { id: '1' },
  });
  assert.equal(prepared.status, 'approved');
  assert.equal(prepared.status === 'approved' && prepared.token, 'access-token-2');
  assert.equal(prepared.status === 'approved' && prepared.refreshable, true);
  assert.equal(refreshCount, 1);
  const refreshed = data.get(bundleKey) as { tokens: { refresh_token: string } };
  assert.equal(refreshed.tokens.refresh_token, 'refresh-token-2');
  assert.equal((await store.list())[0].oauth?.status, 'connected');

  const disconnected = await store.disconnectOAuth(appId);
  assert.equal(disconnected.oauth?.status, 'disconnected');
  assert.equal(revoked, 'refresh-token-2');
  assert.equal(data.has(bundleKey), false);
  assert.equal(data.has(`remote-mcp-catalog-v1:${appId}`), false);
  const after = await store.resolveApps({ enabled: true, appOverrides: {} });
  assert.deepEqual(after.available, []);
  assert.equal(after.unavailable[0].reason, 'oauth_required');
});

test('OAuth token endpoint errors mark the connection for reconnect without leaking details', async (t) => {
  const { data, storage } = fixture();
  let refreshStatus = 400;
  const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname.startsWith('/.well-known/oauth-protected-resource'))
      return Response.json({
        resource: endpoint,
        authorization_servers: ['https://auth.example.org'],
        scopes_supported: ['notes:read'],
      });
    if (url.hostname === 'auth.example.org' && url.pathname.startsWith('/.well-known/'))
      return Response.json({
        issuer: 'https://auth.example.org',
        authorization_endpoint: 'https://auth.example.org/authorize',
        token_endpoint: 'https://auth.example.org/token',
        registration_endpoint: 'https://auth.example.org/register',
        response_types_supported: ['code'],
        code_challenge_methods_supported: ['S256'],
      });
    if (url.pathname === '/register')
      return Response.json({ ...JSON.parse(String(init?.body)), client_id: 'client' });
    if (url.pathname === '/token') {
      if (new URLSearchParams(String(init?.body)).get('grant_type') === 'authorization_code')
        return Response.json({
          access_token: 'old-access',
          token_type: 'Bearer',
          expires_in: 1,
          refresh_token: 'old-refresh',
        });
      return Response.json(
        { error: 'invalid_grant', error_description: 'old-refresh secret echoed' },
        { status: refreshStatus },
      );
    }
    return new Response(null, { status: 500 });
  }) as typeof fetch;
  const store = new RemoteMcpStore(storage, fakeFetch);
  const appId = crypto.randomUUID();
  await store.save(appId, { name: 'OAuth', endpoint, authMode: 'oauth', permission: 'allow-all' });
  const { authorizationUrl } = await store.beginOAuth(appId, { owner, redirectUri: callback });
  const state = new URL(authorizationUrl).searchParams.get('state')!;
  assert.equal((await store.completeOAuth({ state, owner, code: 'ok' })).ok, true);
  const bundleKey = `remote-mcp-oauth-v1:${appId}`;
  const bundle = data.get(bundleKey) as { tokens: { refreshAt: number } };
  bundle.tokens.refreshAt = Date.now() - 1;
  data.set(bundleKey, structuredClone(bundle));
  const { available } = await store.resolveApps({ enabled: true, appOverrides: {} });
  await assert.rejects(
    () => store.prepareMcpCall(available[0], { app: appId, tool: 'read_note', arguments: {} }),
    /OAuth 授权已失效|重新连接/,
  );
  const [after] = await store.list();
  assert.equal(after.oauth?.status, 'reconnect_required');
  assert.equal(after.oauth?.error, 'invalid_grant');
  assert.doesNotMatch(JSON.stringify(after), /old-refresh|old-access|secret echoed/);
  refreshStatus = 200;
});
