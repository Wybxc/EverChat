import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RemoteMcpTool } from '../../../shared/tools/remote-mcp';
import {
  mcpToolRequiresApproval,
  providerHostedMcpSupported,
  searchMcpTools,
  selectEffectiveMcpApps,
  type McpApp,
  type ConversationMcpPolicy,
} from '../../../shared/tools/mcp-apps';
import { RemoteMcpStore } from '../../../worker/remote-mcp/store';
import { toolDefinitions } from '../../../shared/tools/definitions';

const tools: RemoteMcpTool[] = [
  {
    name: 'read_note',
    title: 'Read note',
    description: 'Read a note by id',
    readOnly: true,
    inputSchema: '{"type":"object","properties":{"id":{"type":"string"}}}',
  },
  {
    name: 'write_note',
    title: 'Write note',
    description: 'Update a note',
    readOnly: false,
    inputSchema: '{"type":"object","properties":{"id":{"type":"string"},"text":{"type":"string"}}}',
  },
];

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
  return { data, storage, store: new RemoteMcpStore(storage) };
}

function seedApp(
  data: Map<string, unknown>,
  app: Partial<McpApp> & Pick<McpApp, 'id' | 'name'>,
  appTools: RemoteMcpTool[] = tools,
) {
  const revision = app.revision ?? crypto.randomUUID();
  const record = {
    id: app.id,
    revision,
    name: app.name,
    description: app.description ?? '',
    endpoint: app.endpoint ?? `https://${app.name.toLowerCase()}.example.org/mcp`,
    token: 'secret-token',
    availability: app.availability ?? 'auto',
    permission: app.permission ?? 'ask',
    executor: app.executor ?? 'everchat',
    ...(app.providerConsentRevision !== undefined
      ? { providerConsentRevision: app.providerConsentRevision }
      : {}),
    ...(app.providerTools ? { providerTools: app.providerTools } : {}),
    ...(app.grantedTools ? { grantedTools: app.grantedTools } : {}),
    discovery: app.discovery ?? { status: 'ready', refreshedAt: 1 },
  };
  const existing = (data.get('remote-mcp-connections-v1') as unknown[] | undefined) ?? [];
  data.set('remote-mcp-connections-v1', [...existing, record]);
  data.set(`remote-mcp-catalog-v1:${app.id}`, {
    revision,
    savedAt: Date.now(),
    tools: appTools,
  });
  return { record, revision };
}

const policy = (overrides: Partial<ConversationMcpPolicy> = {}): ConversationMcpPolicy => ({
  enabled: true,
  appOverrides: {},
  ...overrides,
});

test('MCP app effective availability respects global disabled, explicit mentions, overrides and legacy mode', () => {
  const make = (
    id: string,
    name: string,
    availability: McpApp['availability'],
    discovery: McpApp['discovery'] = { status: 'ready', refreshedAt: 1 },
  ): McpApp => ({
    id,
    revision: crypto.randomUUID(),
    name,
    description: '',
    endpoint: 'https://example.org/mcp',
    hasToken: true,
    authMode: 'bearer',
    availability,
    permission: 'ask',
    executor: 'everchat',
    discovery,
  });
  const auto = make(crypto.randomUUID(), 'Auto', 'auto'),
    explicit = make(crypto.randomUUID(), 'Explicit', 'explicit'),
    disabled = make(crypto.randomUUID(), 'Disabled', 'disabled'),
    pending = make(crypto.randomUUID(), 'Pending', 'auto', {
      status: 'pending',
      refreshedAt: 0,
    });
  const apps = [auto, explicit, disabled, pending];
  assert.deepEqual(
    selectEffectiveMcpApps(apps, policy()).map(({ id }) => id),
    [auto.id],
  );
  assert.deepEqual(
    selectEffectiveMcpApps(apps, policy(), [explicit.id]).map(({ id }) => id),
    [auto.id, explicit.id],
  );
  assert.deepEqual(
    selectEffectiveMcpApps(
      apps,
      policy({ appOverrides: { [explicit.id]: 'enabled', [auto.id]: 'disabled' } }),
    ).map(({ id }) => id),
    [explicit.id],
  );
  assert.deepEqual(
    selectEffectiveMcpApps(apps, policy({ appOverrides: { [disabled.id]: 'enabled' } })).map(
      ({ id }) => id,
    ),
    [auto.id],
  );
  assert.deepEqual(selectEffectiveMcpApps(apps, { ...policy(), enabled: false }), []);
  assert.deepEqual(
    selectEffectiveMcpApps(apps, {
      ...policy(),
      legacySelections: [
        {
          id: auto.id,
          revision: auto.revision,
          tools: ['read_note'],
        },
      ],
    }),
    [],
  );
});

test('MCP app permission policy and provider hosted constraints are explicit', () => {
  const read = { readOnly: true },
    write = { readOnly: false };
  assert.equal(mcpToolRequiresApproval({ permission: 'ask' }, read), true);
  assert.equal(mcpToolRequiresApproval({ permission: 'read-only' }, read), false);
  assert.equal(mcpToolRequiresApproval({ permission: 'read-only' }, write), true);
  assert.equal(mcpToolRequiresApproval({ permission: 'allow-all' }, write), false);
  assert.equal(mcpToolRequiresApproval({ permission: 'ask' }, read, true), false);
  assert.equal(providerHostedMcpSupported('openai', 'ask', [write]), true);
  assert.equal(providerHostedMcpSupported('openai', 'allow-all', [write]), true);
  assert.equal(providerHostedMcpSupported('anthropic', 'read-only', [read]), true);
  assert.equal(providerHostedMcpSupported('anthropic', 'read-only', [write]), false);
  assert.equal(providerHostedMcpSupported('anthropic', 'ask', [read]), false);
  assert.equal(providerHostedMcpSupported('anthropic', 'allow-all', [write]), true);
  assert.equal(providerHostedMcpSupported(undefined, 'allow-all', [write]), false);
});

test('MCP discover search is keyword-only and bounded by result count and output bytes', () => {
  const appId = crypto.randomUUID(),
    dummy = 'b'.repeat(64);
  void dummy;
  const result = searchMcpTools(
    [{ appId, name: 'Notes', description: 'Read and write notes', tools }],
    { app: 'Notes', query: 'update' },
  );
  assert.equal(result.truncated, false);
  assert.deepEqual(
    result.apps[0].tools.map(({ name }) => name),
    ['write_note'],
  );
  assert.equal('inputSchema' in result.apps[0].tools[0], false);
  const exact = searchMcpTools(
    [{ appId, name: 'Notes', description: 'Read and write notes', tools }],
    { app: appId, tool: 'write_note' },
  );
  assert.deepEqual(exact.tool?.inputSchema, {
    type: 'object',
    properties: { id: { type: 'string' }, text: { type: 'string' } },
  });
  const many = Array.from({ length: 20 }, (_, index) => ({
    name: `tool_${index}`,
    title: `Tool ${index}`,
    description: 'x'.repeat(400),
    readOnly: index % 2 === 0,
    inputSchema: JSON.stringify({ type: 'object', description: 'y'.repeat(2000) }),
  }));
  const bounded = searchMcpTools([{ appId, name: 'Many', description: '', tools: many }], {});
  assert.ok(bounded.apps.reduce((sum, app) => sum + app.tools.length, 0) <= 8);
  assert.equal(bounded.truncated, true);
  assert.ok(new TextEncoder().encode(JSON.stringify(bounded)).length <= 16 * 1024);
});

test('RemoteMcpStore resolves effective apps, snapshots and provider-hosted subsets', async () => {
  const { data, store } = fixture();
  const auto = seedApp(data, { id: crypto.randomUUID(), name: 'Auto', availability: 'auto' });
  const explicit = seedApp(data, {
    id: crypto.randomUUID(),
    name: 'Explicit',
    availability: 'explicit',
    permission: 'read-only',
  });
  const disabled = seedApp(data, {
    id: crypto.randomUUID(),
    name: 'Disabled',
    availability: 'disabled',
  });
  const provider = seedApp(data, {
    id: crypto.randomUUID(),
    name: 'Hosted',
    availability: 'explicit',
    executor: 'provider',
    permission: 'allow-all',
    providerTools: ['write_note'],
  });
  provider.record.providerConsentRevision = provider.revision;
  const unconsented = seedApp(data, {
    id: crypto.randomUUID(),
    name: 'Unconsented',
    availability: 'auto',
    executor: 'provider',
    permission: 'allow-all',
    providerTools: ['write_note'],
  });
  void disabled;
  void unconsented;
  const base = (await store.resolveApps(policy())).available;
  assert.deepEqual(
    base.map(({ name }) => name),
    ['Auto'],
  );
  const mentioned = (await store.resolveApps(policy(), [explicit.record.id, provider.record.id]))
    .available;
  assert.deepEqual(mentioned.map(({ name }) => name).sort(), ['Auto', 'Explicit', 'Hosted']);
  const hosted = mentioned.find(({ name }) => name === 'Hosted')!;
  assert.equal(hosted.executor, 'provider');
  assert.deepEqual(
    hosted.providerTools?.map(({ name }) => name),
    ['write_note'],
  );
  const overridden = (
    await store.resolveApps(policy({ appOverrides: { [explicit.record.id]: 'enabled' } }))
  ).available;
  assert.ok(overridden.some(({ name }) => name === 'Explicit'));
  const legacy = await store.resolveApps(
    policy({
      legacySelections: [{ id: auto.record.id, revision: auto.revision, tools: ['read_note'] }],
    }),
  );
  assert.deepEqual(legacy, { available: [], unavailable: [] });
});

test('RemoteMcpStore enforces permission, runtime approval, grants and schema/policy changes', async () => {
  const { data, storage, store } = fixture();
  const app = seedApp(data, {
    id: crypto.randomUUID(),
    name: 'Notes',
    availability: 'auto',
    permission: 'ask',
  });
  const [snapshot] = (await store.resolveApps(policy())).available;
  // EverChat execution resolves lazily: no catalog network access or full pin at submit.
  assert.equal(snapshot.catalogRevision, undefined);
  assert.equal(snapshot.toolCount, 2);
  const readCall = { app: app.record.id, tool: 'read_note', arguments: { id: '1' } };
  const first = await store.prepareMcpCall(snapshot, readCall);
  assert.equal(first.status, 'approval_required');
  if (first.status !== 'approval_required') throw new Error();
  const approved = await store.prepareMcpCall(snapshot, readCall, first.approval);
  assert.equal(approved.status, 'approved');
  assert.equal(approved.status === 'approved' && approved.token, 'secret-token');
  const granted = await store.grantTool(snapshot, first.approval);
  assert.ok(granted.grantedTools?.read_note);
  const afterGrant = await store.prepareMcpCall(snapshot, readCall);
  assert.equal(afterGrant.status, 'approved');
  const discovered = await store.discoverTools([snapshot], { app: app.record.id, query: 'note' });
  assert.equal(discovered.apps[0].tools.length, 2);
  assert.deepEqual(
    (await store.discoverTools([snapshot], { query: 'write' })).apps[0].tools.map(
      ({ name }) => name,
    ),
    ['write_note'],
  );
  const updated = await store.save(app.record.id, {
    name: 'Notes',
    endpoint: app.record.endpoint,
    availability: 'auto',
    permission: 'read-only',
    executor: 'everchat',
  });
  assert.equal(updated.grantedTools, undefined);
  await assert.rejects(() => store.prepareMcpCall(snapshot, readCall), /已变化/);
  const [next] = (await store.resolveApps(policy())).available;
  assert.equal(next.permission, 'read-only');
  assert.equal((await store.prepareMcpCall(next, readCall)).status, 'approved');
  const writeResult = await store.prepareMcpCall(next, {
    app: app.record.id,
    tool: 'write_note',
    arguments: { id: '1', text: 'x' },
  });
  assert.equal(writeResult.status, 'approval_required');
  await assert.rejects(
    () =>
      store.prepareMcpCall(next, readCall, {
        appId: app.record.id,
        appName: 'Notes',
        endpoint: app.record.endpoint,
        tool: 'write_note',
        title: 'Write note',
        definitionHash:
          writeResult.status === 'approval_required' ? writeResult.approval.definitionHash : 'x',
        catalogRevision: next.catalogRevision,
        policyHash: next.policyHash,
      }),
    /已变化/,
  );
  // An unrelated catalog edit does not invalidate approval of a specific tool.
  const writeCall = { app: app.record.id, tool: 'write_note', arguments: { id: '1', text: 'x' } };
  const writeApproval = writeResult.approval;
  const cached = data.get(`remote-mcp-catalog-v1:${app.record.id}`) as {
    revision: string;
    savedAt: number;
    tools: RemoteMcpTool[];
  };
  data.set(`remote-mcp-catalog-v1:${app.record.id}`, {
    ...cached,
    savedAt: Date.now(),
    tools: tools.map((tool) =>
      tool.name === 'read_note' ? { ...tool, description: 'Unrelated definition change' } : tool,
    ),
  });
  assert.equal((await store.prepareMcpCall(next, writeCall, writeApproval)).status, 'approved');
  assert.equal((await store.discoverTools([next], { app: app.record.id })).apps[0].tools.length, 2);
  // Changing the approved tool itself invalidates that approval and its schema query updates.
  data.set(`remote-mcp-catalog-v1:${app.record.id}`, {
    ...cached,
    savedAt: Date.now(),
    tools: tools.map((tool) =>
      tool.name === 'write_note' ? { ...tool, description: 'Changed definition' } : tool,
    ),
  });
  await assert.rejects(() => store.prepareMcpCall(next, writeCall, writeApproval), /已变化/);
  const refreshed = await store.discoverTools([next], { app: app.record.id, tool: 'write_note' });
  assert.match(refreshed.tool?.description ?? '', /Changed definition/);
  void storage;
});

test('RemoteMcpStore save requires provider consent and invalidates grants on policy changes', async () => {
  const { data, store } = fixture();
  const app = seedApp(data, {
    id: crypto.randomUUID(),
    name: 'Ask',
    availability: 'auto',
    permission: 'ask',
  });
  const [snapshot] = (await store.resolveApps(policy())).available;
  const call = { app: app.record.id, tool: 'read_note', arguments: {} };
  const prep = await store.prepareMcpCall(snapshot, call);
  if (prep.status !== 'approval_required') throw new Error();
  await store.grantTool(snapshot, prep.approval);
  const updated = await store.save(app.record.id, {
    name: 'Ask',
    endpoint: app.record.endpoint,
    availability: 'auto',
    permission: 'allow-all',
    executor: 'everchat',
  });
  assert.equal(updated.grantedTools, undefined);
  await assert.rejects(
    () =>
      store.save(crypto.randomUUID(), {
        name: 'Hosted',
        endpoint: 'https://hosted.example.org/mcp',
        availability: 'auto',
        permission: 'ask',
        executor: 'provider',
        tools: ['read_note'],
        providerConsent: false,
      }),
    /明确同意/,
  );
});

test('MCP app tool definitions expose only bounded registry metadata and generic discovery tools', () => {
  const id = crypto.randomUUID();
  const defs = toolDefinitions(['mcp_discover', 'mcp_call'], {
    provider: 'openai-chat',
    baseUrl: 'https://api.openai.com/v1',
    mcpApps: [
      {
        id,
        revision: crypto.randomUUID(),
        catalogRevision: 'c'.repeat(64),
        policyHash: 'd'.repeat(64),
        toolCount: 12,
        name: 'Notes',
        description: 'Read and update project notes',
        endpoint: 'https://private-notes.example.org/mcp',
        availability: 'auto',
        permission: 'ask',
        executor: 'everchat',
      },
    ],
  });
  assert.deepEqual(
    defs.map(({ name }) => name),
    ['mcp_discover', 'mcp_call'],
  );
  const discover = defs.find(({ name }) => name === 'mcp_discover')!;
  assert.match(discover.description ?? '', new RegExp(id));
  assert.match(discover.description ?? '', /Notes/);
  assert.match(discover.description ?? '', /12/);
  assert.doesNotMatch(discover.description ?? '', /private-notes|secret|https:\/\//);
  assert.equal(defs.find(({ name }) => name === 'mcp_call')?.inputSchema.type, 'object');
});

test('hosted MCP maps app permission to provider approval mode', async () => {
  const { addHostedMcp } = await import('../../../worker/providers/hosted-mcp');
  const base = {
    provider: 'openai-responses' as const,
    baseUrl: 'https://api.openai.com/v1',
    model: 'gpt-6.1-sol',
    systemPrompt: '',
    maxOutputTokens: null,
  };
  const connection = (permission: 'ask' | 'read-only' | 'allow-all', readOnly = true) => ({
    id: crypto.randomUUID(),
    revision: crypto.randomUUID(),
    name: 'Notes',
    endpoint: 'https://notes.example.org/mcp',
    executor: 'provider' as const,
    permission,
    tools: [{ ...tools[readOnly ? 0 : 1] }],
  });
  const request = (permission: 'ask' | 'read-only' | 'allow-all', readOnly = true) => {
    const remote = connection(permission, readOnly);
    const init = addHostedMcp(
      { ...base, remoteMcp: [remote] },
      { method: 'POST', body: JSON.stringify({ tools: [] }) },
      [{ id: remote.id, token: 'secret' }],
    );
    return JSON.parse(String(init.body)).tools[0];
  };
  assert.equal(request('ask').require_approval, 'always');
  assert.equal(request('read-only').require_approval, 'never');
  assert.equal(request('read-only', false).require_approval, 'always');
  assert.equal(request('allow-all', false).require_approval, 'never');
});

test('message app refs persist as structured user-message metadata', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const { initializeConversation } = await import('../../../worker/conversation/schema');
  const { ConversationMessages } = await import('../../../worker/conversation/messages');
  const { GenerationCheckpoints } = await import('../../../worker/streaming/checkpoints');
  const { messageParts } = await import('../../../shared/conversation/content');
  const db = new DatabaseSync(':memory:');
  try {
    const query = (<T extends Record<string, SqlStorageValue>>(
      sql: string,
      ...args: SqlStorageValue[]
    ) => {
      const rows = db.prepare(sql).all(...(args as (string | number | null)[])) as T[];
      return {
        toArray: () => rows,
        one: () => {
          assert.equal(rows.length, 1);
          return rows[0];
        },
        *[Symbol.iterator]() {
          yield* rows;
        },
      };
    }) as import('../../../worker/generation/metrics').SqlQuery;
    initializeConversation({ exec: query } as unknown as SqlStorage, false);
    const journal = new GenerationCheckpoints(query);
    const messages = new ConversationMessages(
      query,
      journal,
      () => null,
      () => {},
    );
    const id = crypto.randomUUID(),
      appId = crypto.randomUUID();
    messages.insert({
      id,
      role: 'user',
      parts: messageParts('Review this'),
      status: 'completed',
      createdAt: Date.now(),
      runId: null,
      parentId: null,
      revisionOf: null,
      error: null,
      appRefs: [appId],
    });
    assert.deepEqual(messages.message(id)?.appRefs, [appId]);
    query('DELETE FROM message_app_refs WHERE messageId=?', id);
    assert.equal(messages.message(id)?.appRefs, undefined);
  } finally {
    db.close();
  }
});

test('MCP discovery ranks candidates globally, paginates, and keeps schemas out of summaries', () => {
  const make = (prefix: string, count: number, description: string, schema = '{}') =>
    Array.from({ length: count }, (_, index) => ({
      name: `${prefix}_${index}`,
      title: `${prefix} ${index}`,
      description,
      readOnly: true,
      inputSchema: schema,
    }));
  const first = {
    appId: crypto.randomUUID(),
    name: 'GitHub',
    description: 'Code hosting',
    tools: make('github', 10, 'alpha'),
  };
  const second = {
    appId: crypto.randomUUID(),
    name: 'Notion',
    description: 'Knowledge base',
    tools: [
      ...make('notion', 3, 'alpha beta gamma'),
      {
        ...make(
          'huge',
          1,
          'alpha beta gamma',
          `{"type":"object","description":"${'x'.repeat(50000)}"}`,
        )[0],
        name: 'huge_schema',
      },
    ],
  };
  const page = searchMcpTools([first, second], { query: 'alpha beta gamma' });
  assert.equal(page.truncated, true);
  assert.ok(page.nextCursor);
  assert.equal(page.apps[0].name, 'Notion');
  assert.equal(page.apps[0].tools.filter(({ name }) => name.startsWith('notion_')).length, 3);
  assert.ok(page.apps[0].tools.some(({ name }) => name === 'huge_schema'));
  const firstPageNames = page.apps.flatMap(({ tools }) => tools.map(({ name }) => name));
  assert.equal(firstPageNames.length, 8);
  assert.ok(
    firstPageNames.every((name) => !name.includes('github_') || Number(name.split('_')[1]) < 5),
  );
  assert.ok(new TextEncoder().encode(JSON.stringify(page)).length <= 16 * 1024);

  const names: string[] = [];
  let cursor: string | undefined;
  let pages = 0;
  do {
    const current = searchMcpTools([first, second], {
      query: 'alpha beta gamma',
      ...(cursor ? { cursor } : {}),
    });
    names.push(...current.apps.flatMap(({ tools }) => tools.map(({ name }) => name)));
    cursor = current.nextCursor;
    pages++;
  } while (cursor && pages < 10);
  assert.equal(pages, 2);
  assert.equal(names.length, 14);
  assert.equal(new Set(names).size, 14);
  assert.throws(
    () => searchMcpTools([first, second], { query: 'alpha beta gamma', cursor: 'AAAA' }),
    /游标/,
  );

  const exact = searchMcpTools([first, second], { app: 'Notion', tool: 'huge_schema' });
  assert.equal(exact.apps.length, 0);
  assert.equal(exact.truncated, false);
  assert.ok((exact.tool?.inputSchema as { description?: string })?.description?.length === 50000);
});

test('selection is pure and resolution reports why an explicitly selected app is unavailable', async () => {
  const { data, store } = fixture();
  const implicit = seedApp(data, {
    id: crypto.randomUUID(),
    name: 'Implicit',
    availability: 'auto',
  });
  const explicit = seedApp(data, {
    id: crypto.randomUUID(),
    name: 'Explicit',
    availability: 'explicit',
  });
  const disabled = seedApp(data, {
    id: crypto.randomUUID(),
    name: 'Disabled',
    availability: 'disabled',
  });
  // Expire every cache: EverChat resolution still must not fetch any remote catalog.
  for (const app of [implicit, explicit, disabled]) {
    const key = `remote-mcp-catalog-v1:${app.record.id}`;
    data.set(key, { ...(data.get(key) as object), savedAt: 0 });
  }
  const original = globalThis.fetch;
  const unexpected = async () => {
    throw new Error('resolution must stay network-free for EverChat apps');
  };
  globalThis.fetch = unexpected as typeof fetch;
  try {
    const normal = await store.resolveApps(policy());
    assert.deepEqual(
      normal.available.map(({ name }) => name),
      ['Implicit'],
    );
    assert.deepEqual(normal.available[0].selectionReasons, ['automatic']);
    assert.equal(normal.available[0].catalogRevision, undefined);
    const enabled = await store.resolveApps(
      policy({ appOverrides: { [explicit.record.id]: 'enabled' } }),
    );
    assert.deepEqual(enabled.available.map(({ name }) => name).sort(), ['Explicit', 'Implicit']);
    assert.deepEqual(enabled.available.find(({ name }) => name === 'Explicit')?.selectionReasons, [
      'conversation-override',
    ]);
    const unknown = crypto.randomUUID();
    const missing = await store.resolveApps(policy(), [disabled.record.id, unknown]);
    assert.equal(
      missing.unavailable.find(({ id }) => id === disabled.record.id)?.reason,
      'disabled',
    );
    assert.equal(missing.unavailable.find(({ id }) => id === unknown)?.reason, 'not_found');
    assert.deepEqual(missing.unavailable.find(({ id }) => id === unknown)?.reasons, [
      'message-mention',
    ]);
    const mentioned = await store.resolveApps(policy(), [explicit.record.id]);
    assert.deepEqual(
      mentioned.available.find(({ id }) => id === explicit.record.id)?.selectionReasons,
      ['message-mention'],
    );
  } finally {
    globalThis.fetch = original;
  }
});

test('automatic executor chooses Provider Hosted only for conservative eligible apps', async () => {
  const { data, store } = fixture();
  const auto = seedApp(data, {
    id: crypto.randomUUID(),
    name: 'Public',
    availability: 'auto',
    permission: 'allow-all',
    executor: 'auto',
  });
  const record = data.get('remote-mcp-connections-v1') as Array<Record<string, unknown>>;
  const saved = record.find((item) => item.id === auto.record.id)!;
  saved.authMode = 'none';
  delete saved.token;
  saved.executor = 'auto';
  const resolve = async (vendor?: 'openai' | 'anthropic') =>
    (await store.resolveApps(policy(), [], vendor ? { vendor } : {})).available[0];
  const hosted = await resolve('openai');
  assert.equal(hosted.executor, 'provider');
  assert.equal(hosted.configuredExecutor, 'auto');
  assert.equal(hosted.autoVendor, 'openai');
  assert.equal(hosted.providerTools?.length, 2);
  assert.equal((await resolve('anthropic')).executor, 'provider');
  assert.equal((await resolve()).executor, 'everchat');

  const connection = {
    id: hosted.id,
    revision: hosted.revision,
    name: hosted.name,
    endpoint: hosted.endpoint,
    tools: hosted.providerTools!,
    executor: 'provider' as const,
    permission: hosted.permission,
  };
  const credential = await store.credential(connection, {
    connection: hosted.id,
    tool: 'read_note',
  });
  assert.equal(credential.token, undefined);

  // A credential requires delegation consent, so automatic never selects Provider Hosted.
  saved.token = 'secret';
  saved.authMode = 'bearer';
  assert.equal((await resolve('openai')).executor, 'everchat');
  delete saved.token;
  saved.authMode = 'none';
  saved.permission = 'ask';
  assert.equal((await resolve('openai')).executor, 'everchat');
  saved.permission = 'read-only';
  assert.equal((await resolve('openai')).executor, 'everchat');

  // Defaults for newly saved apps prefer automatic, while existing legacy records remain explicit.
  const fresh = await store.save(crypto.randomUUID(), {
    name: 'Fresh',
    endpoint: 'https://fresh.example.org/mcp',
    authMode: 'none',
  });
  assert.equal(fresh.executor, 'auto');
  assert.equal(fresh.authMode, 'none');
});
