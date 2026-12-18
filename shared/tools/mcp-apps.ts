import * as v from 'valibot';
import { AppError, problem } from '../errors/descriptor';
import { remoteMcpEndpoint, type RemoteMcpSelection, type RemoteMcpTool } from './remote-mcp';

const encoder = new TextEncoder();
const appName = v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(80));
const appDescription = v.pipe(v.string(), v.trim(), v.maxLength(300));
const endpoint = v.pipe(
  v.string(),
  v.trim(),
  v.minLength(1),
  v.maxLength(1200),
  v.check(remoteMcpEndpoint),
);
const token = v.pipe(v.string(), v.minLength(1), v.maxLength(4096), v.regex(/^[\x21-\x7e]+$/));
const toolName = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9_.-]{1,128}$/));
const record = v.record(v.string(), v.unknown());
const boundedArguments = v.pipe(
  record,
  v.check((value) => encoder.encode(JSON.stringify(value)).length <= 8192),
);
export const MCP_APP_AVAILABILITIES = ['auto', 'explicit', 'disabled'] as const;
export const MCP_APP_PERMISSIONS = ['ask', 'read-only', 'allow-all'] as const;
export const MCP_APP_EXECUTORS = ['auto', 'everchat', 'provider'] as const;
export const MCP_APP_AUTH_MODES = ['none', 'bearer', 'oauth'] as const;
export type McpAppAvailability = (typeof MCP_APP_AVAILABILITIES)[number];
export type McpAppPermission = (typeof MCP_APP_PERMISSIONS)[number];
/** Wire/storage name kept for compatibility; semantically this is a default approval policy. */
export type McpApprovalPolicy = McpAppPermission;
export type McpAppExecutor = (typeof MCP_APP_EXECUTORS)[number];
export type McpResolvedExecutor = Exclude<McpAppExecutor, 'auto'>;
export type McpAppAuthMode = (typeof MCP_APP_AUTH_MODES)[number];
export const MCP_APP_OAUTH_STATUSES = ['disconnected', 'connected', 'reconnect_required'] as const;
export type McpAppOAuthStatus = (typeof MCP_APP_OAUTH_STATUSES)[number];
export type McpHostedVendor = 'openai' | 'anthropic';
export const MCP_DISCOVER_TOOL = 'mcp_discover';
export const MCP_CALL_TOOL = 'mcp_call';
export const MAX_MCP_DISCOVER_TOOLS = 8;
export const MAX_MCP_DISCOVER_OUTPUT_BYTES = 16 * 1024;
export const MAX_MCP_DISCOVER_CALLS = 6;
export const MAX_MCP_PROVIDER_TOOLS = 8;
export const MAX_MCP_APP_DESCRIPTION_LENGTH = 300;
export const MCP_APP_DISCOVERY_TTL = 10 * 60_000;

export const mcpDiscoveryStateSchema = v.strictObject({
  status: v.picklist(['pending', 'ready', 'failed']),
  error: v.optional(v.string()),
  refreshedAt: v.number(),
});
export type McpDiscoveryState = v.InferOutput<typeof mcpDiscoveryStateSchema>;
export const mcpOAuthStateSchema = v.strictObject({
  status: v.picklist(MCP_APP_OAUTH_STATUSES),
  connectedAt: v.optional(v.number()),
  refreshedAt: v.optional(v.number()),
  error: v.optional(v.string()),
});
export type McpOAuthState = v.InferOutput<typeof mcpOAuthStateSchema>;
const grantSchema = v.strictObject({
  definitionHash: v.string(),
  revision: v.string(),
});
export type McpToolGrant = v.InferOutput<typeof grantSchema>;
export const mcpAppSchema = v.strictObject({
  id: v.pipe(v.string(), v.uuid()),
  revision: v.string(),
  name: v.string(),
  description: v.string(),
  endpoint: v.string(),
  hasToken: v.boolean(),
  authMode: v.picklist(MCP_APP_AUTH_MODES),
  oauth: v.optional(mcpOAuthStateSchema),
  availability: v.picklist(MCP_APP_AVAILABILITIES),
  permission: v.picklist(MCP_APP_PERMISSIONS),
  executor: v.picklist(MCP_APP_EXECUTORS),
  providerConsentRevision: v.optional(v.string()),
  grantedTools: v.optional(v.record(v.string(), grantSchema)),
  providerTools: v.optional(v.array(toolName)),
  toolCount: v.optional(v.number()),
  discovery: mcpDiscoveryStateSchema,
});
export type McpApp = v.InferOutput<typeof mcpAppSchema>;
export const mcpAppInputSchema = v.strictObject({
  name: appName,
  description: v.optional(appDescription),
  endpoint,
  authMode: v.optional(v.picklist(MCP_APP_AUTH_MODES)),
  token: v.optional(v.nullable(token)),
  availability: v.optional(v.picklist(MCP_APP_AVAILABILITIES)),
  permission: v.optional(v.picklist(MCP_APP_PERMISSIONS)),
  executor: v.optional(v.picklist(MCP_APP_EXECUTORS)),
  providerConsent: v.optional(v.boolean()),
  tools: v.optional(
    v.pipe(
      v.array(toolName),
      v.maxLength(MAX_MCP_PROVIDER_TOOLS),
      v.check((items) => new Set(items).size === items.length),
    ),
  ),
});
export type McpAppInput = v.InferOutput<typeof mcpAppInputSchema>;
export const mcpCatalogSchema = v.strictObject({
  appId: v.string(),
  revision: v.string(),
  catalogRevision: v.string(),
  refreshedAt: v.number(),
  tools: v.array(
    v.strictObject({
      name: toolName,
      title: v.string(),
      description: v.string(),
      readOnly: v.boolean(),
      inputSchema: v.string(),
    }),
  ),
});
export type McpCatalog = v.InferOutput<typeof mcpCatalogSchema>;
export interface McpAppCatalogResult {
  app: McpApp;
  revision: string;
  catalogRevision: string;
  refreshedAt: number;
  tools: RemoteMcpTool[];
}
export interface McpAppToolSummary {
  name: string;
  title: string;
  description: string;
  readOnly: boolean;
}
export interface ResolvedMcpApp {
  id: string;
  revision: string;
  catalogRevision?: string;
  policyHash: string;
  toolCount?: number;
  name: string;
  description: string;
  endpoint: string;
  availability: McpAppAvailability;
  permission: McpAppPermission;
  executor: McpResolvedExecutor;
  /** Stored preference; `auto` is resolved to the effective executor in `executor`. */
  configuredExecutor?: McpAppExecutor;
  /** Why the user's policy selected this app for the turn. */
  selectionReasons?: McpSelectionReason[];
  /** Present only when automatic selection chose Provider Hosted. */
  autoVendor?: McpHostedVendor;
  /** Only Provider Hosted snapshots carry the fixed predeclared tool subset. */
  providerTools?: RemoteMcpTool[];
}
export type McpAppUnavailableReason =
  | 'not_found'
  | 'disabled'
  | 'oauth_required'
  | 'provider_consent_required'
  | 'provider_tools_unavailable'
  | 'catalog_unavailable'
  | 'changed';
export interface McpAppResolutionFailure {
  id: string;
  name: string;
  reasons: McpSelectionReason[];
  reason: McpAppUnavailableReason;
}
export interface McpAppResolution {
  available: ResolvedMcpApp[];
  unavailable: McpAppResolutionFailure[];
}
export const mcpDiscoverSchema = v.union([
  v.strictObject({
    app: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128))),
    query: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(500))),
    cursor: v.optional(v.pipe(v.string(), v.regex(/^[A-Za-z0-9_-]{1,512}$/))),
  }),
  v.strictObject({
    app: v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128)),
    tool: toolName,
  }),
]);
export type McpDiscoverInput = v.InferOutput<typeof mcpDiscoverSchema>;
export const mcpCallApprovalSchema = v.strictObject({
  appId: v.pipe(v.string(), v.uuid()),
  appName: v.string(),
  endpoint: v.string(),
  tool: toolName,
  title: v.string(),
  definitionHash: v.string(),
  /** Informational cache revision only; target tool authorization uses definitionHash. */
  catalogRevision: v.optional(v.string()),
  policyHash: v.string(),
});
export type McpCallApproval = v.InferOutput<typeof mcpCallApprovalSchema>;
export const mcpCallSchema = v.strictObject({
  app: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  tool: toolName,
  arguments: boundedArguments,
});
export type McpCallInput = v.InferOutput<typeof mcpCallSchema>;
export const mcpToolSummarySchema = v.strictObject({
  name: v.string(),
  title: v.string(),
  description: v.string(),
  readOnly: v.boolean(),
});
export type McpToolSummary = v.InferOutput<typeof mcpToolSummarySchema>;
export const mcpDiscoveredToolSchema = v.strictObject({
  appId: v.string(),
  appName: v.string(),
  name: v.string(),
  title: v.string(),
  description: v.string(),
  readOnly: v.boolean(),
  inputSchema: v.unknown(),
});
export const mcpDiscoverOutputSchema = v.strictObject({
  apps: v.array(
    v.strictObject({
      app: v.string(),
      name: v.string(),
      description: v.string(),
      tools: v.array(mcpToolSummarySchema),
    }),
  ),
  /** Present only for the exact `{ app, tool }` query: the full input schema. */
  tool: v.optional(mcpDiscoveredToolSchema),
  truncated: v.boolean(),
  nextCursor: v.optional(v.string()),
});
export type McpDiscoverOutput = v.InferOutput<typeof mcpDiscoverOutputSchema>;

export interface ConversationMcpPolicy {
  enabled: boolean;
  appOverrides: Record<string, 'enabled' | 'disabled'>;
  legacySelections?: RemoteMcpSelection[];
}
export const mcpPolicySchema = v.strictObject({
  enabled: v.boolean(),
  appOverrides: v.record(v.string(), v.picklist(['enabled', 'disabled'])),
  legacySelections: v.optional(
    v.pipe(
      v.array(
        v.strictObject({
          id: v.pipe(v.string(), v.uuid()),
          revision: v.pipe(v.string(), v.uuid()),
          executor: v.optional(v.picklist(['everchat', 'provider'])),
          tools: v.pipe(
            v.array(toolName),
            v.minLength(1),
            v.maxLength(8),
            v.check((items) => new Set(items).size === items.length),
          ),
        }),
      ),
      v.maxLength(2),
      v.check((items) => new Set(items.map(({ id }) => id)).size === items.length),
    ),
  ),
});

export type McpSelectionReason = 'automatic' | 'conversation-override' | 'message-mention';
export interface SelectedMcpApp<T> {
  app: T;
  reasons: McpSelectionReason[];
}
/**
 * Selection is pure: it decides which apps the user asked to expose, without
 * probing discovery status, credentials or model capabilities. Resolution and
 * authorization happen later.
 */
export function selectMcpApps<T extends Pick<McpApp, 'id' | 'availability'>>(
  apps: readonly T[],
  policy: ConversationMcpPolicy | undefined,
  mentioned: readonly string[] = [],
): SelectedMcpApp<T>[] {
  if (!policy?.enabled || policy.legacySelections?.length) return [];
  const mentions = new Set(mentioned);
  const selected: SelectedMcpApp<T>[] = [];
  for (const app of apps) {
    if (app.availability === 'disabled') continue;
    const override = policy.appOverrides[app.id];
    if (override === 'disabled') continue;
    const reasons: McpSelectionReason[] = [];
    if (override === 'enabled') reasons.push('conversation-override');
    else if (app.availability === 'auto') reasons.push('automatic');
    if (mentions.has(app.id)) reasons.push('message-mention');
    if (reasons.length) selected.push({ app, reasons });
  }
  return selected;
}

/** UI-facing projection: only apps with a ready cached catalog can be mentioned or toggled. */
export function selectEffectiveMcpApps(
  apps: readonly McpApp[],
  policy: ConversationMcpPolicy | undefined,
  mentioned: readonly string[] = [],
) {
  return selectMcpApps(
    apps.filter((app) => app.discovery.status === 'ready'),
    policy,
    mentioned,
  ).map(({ app }) => app);
}

export function mcpToolRequiresApproval(
  app: Pick<McpApp, 'permission'>,
  tool: Pick<RemoteMcpTool, 'readOnly'>,
  granted = false,
) {
  if (granted) return false;
  if (app.permission === 'allow-all') return false;
  if (app.permission === 'read-only' && tool.readOnly) return false;
  return true;
}

export interface McpExecutorCapabilities {
  approvalGranularity: 'invocation' | 'none';
  dynamicDiscovery: boolean;
  requiresCredentialDelegation: boolean;
}
/** Explicit model of what each execution boundary can enforce. */
export function mcpExecutorCapabilities(
  executor: McpResolvedExecutor,
  vendor?: McpHostedVendor,
): McpExecutorCapabilities | undefined {
  if (executor === 'everchat')
    return {
      approvalGranularity: 'invocation',
      dynamicDiscovery: true,
      requiresCredentialDelegation: false,
    };
  if (!vendor) return undefined;
  return {
    approvalGranularity: vendor === 'openai' ? 'invocation' : 'none',
    dynamicDiscovery: false,
    requiresCredentialDelegation: true,
  };
}

export function mcpPolicyNeedsApproval(
  permission: McpAppPermission,
  tools: readonly Pick<RemoteMcpTool, 'readOnly'>[],
) {
  if (permission === 'allow-all') return false;
  return permission === 'ask' || tools.some((tool) => !tool.readOnly);
}

export function providerHostedMcpSupported(
  vendor: McpHostedVendor | undefined,
  permission: McpAppPermission,
  tools: readonly Pick<RemoteMcpTool, 'readOnly'>[],
) {
  if (!vendor || !tools.length) return false;
  const capabilities = mcpExecutorCapabilities('provider', vendor);
  if (!capabilities) return false;
  if (mcpPolicyNeedsApproval(permission, tools))
    return capabilities.approvalGranularity === 'invocation';
  return (
    permission === 'allow-all' ||
    (permission === 'read-only' && tools.every((tool) => tool.readOnly))
  );
}

/**
 * Automatic offload to Provider Hosted is deliberately conservative: only an
 * official provider adapter is trusted, no credential may be delegated, the
 * tool catalog must fit the fixed hosted subset, and no per-call approval may
 * be required. Everything else stays on EverChat's runtime-policed path.
 */
export function automaticMcpProviderEligible(
  vendor: McpHostedVendor | undefined,
  app: { authMode: McpAppAuthMode; hasToken: boolean; permission: McpAppPermission },
  tools: readonly Pick<RemoteMcpTool, 'readOnly'>[],
): boolean {
  if (!vendor || app.authMode !== 'none' || app.hasToken) return false;
  if (tools.length < 1 || tools.length > MAX_MCP_PROVIDER_TOOLS) return false;
  if (mcpPolicyNeedsApproval(app.permission, tools)) return false;
  return providerHostedMcpSupported(vendor, app.permission, tools);
}

export interface McpCatalogSearchSource {
  appId: string;
  name: string;
  description: string;
  tools: RemoteMcpTool[];
}

/** Legacy selections are converted at read time into this unified tool scope. */
export type McpToolScope = { kind: 'all' } | { kind: 'selected'; tools: string[] };
export const mcpToolScope = (tools?: readonly string[]): McpToolScope =>
  tools?.length ? { kind: 'selected', tools: [...tools] } : { kind: 'all' };

function fingerprint(value: string) {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index++) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193);
  }
  return (hash >>> 0).toString(16).padStart(8, '0');
}

function encodeCursor(app: string | undefined, query: string, offset: number) {
  return btoa(JSON.stringify({ v: 1, f: fingerprint(`${app ?? ''}\u0000${query}`), o: offset }))
    .replaceAll('+', '-')
    .replaceAll('/', '_')
    .replaceAll('=', '');
}

function decodeCursor(cursor: string, app: string | undefined, query: string) {
  try {
    const normalized = cursor.replaceAll('-', '+').replaceAll('_', '/');
    const value = JSON.parse(
      atob(normalized.padEnd(normalized.length + ((4 - (normalized.length % 4)) % 4), '=')),
    ) as {
      v?: unknown;
      f?: unknown;
      o?: unknown;
    };
    if (
      value.v !== 1 ||
      value.f !== fingerprint(`${app ?? ''}\u0000${query}`) ||
      !Number.isSafeInteger(value.o) ||
      (value.o as number) < 0
    )
      throw new Error();
    return value.o as number;
  } catch {
    throw new AppError(problem('TOOL_INVALID'), 'MCP 工具发现游标无效，请重新发起搜索。');
  }
}

function parsedSchema(tool: RemoteMcpTool): unknown {
  try {
    return JSON.parse(tool.inputSchema);
  } catch {
    return tool.inputSchema;
  }
}

/**
 * Two-level, globally ranked keyword discovery. Search returns bounded tool
 * summaries with a cursor; an exact `{ app, tool }` query returns its schema.
 * No embeddings, routing model or remote call happens here.
 */
export function searchMcpTools(
  apps: readonly McpCatalogSearchSource[],
  input: McpDiscoverInput,
): McpDiscoverOutput {
  if ('tool' in input) {
    const source =
      apps.find((app) => app.appId === input.app) ??
      apps.find((app) => app.name.toLowerCase() === input.app.toLowerCase());
    const found = source?.tools.find((tool) => tool.name === input.tool);
    return {
      apps: [],
      ...(found && source
        ? {
            tool: {
              appId: source.appId,
              appName: source.name,
              name: found.name,
              title: found.title,
              description: found.description,
              readOnly: found.readOnly,
              inputSchema: parsedSchema(found),
            },
          }
        : {}),
      truncated: false,
    };
  }
  const appFilter = input.app?.toLowerCase();
  const selected = input.app
    ? apps.filter((app) => app.appId === input.app || app.name.toLowerCase() === appFilter)
    : apps;
  const query = input.query?.trim().toLowerCase() ?? '';
  const terms = query.split(/\s+/).filter(Boolean);
  const candidates = selected
    .flatMap((app) =>
      app.tools.map((tool) => {
        const haystack =
          `${app.name} ${app.description} ${tool.name} ${tool.title} ${tool.description}`.toLowerCase();
        const score = terms.reduce((sum, term) => sum + (haystack.includes(term) ? 1 : 0), 0);
        return { app, tool, score };
      }),
    )
    .filter(({ score }) => !terms.length || score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        a.app.name.localeCompare(b.app.name) ||
        a.app.appId.localeCompare(b.app.appId) ||
        a.tool.name.localeCompare(b.tool.name),
    );
  const offset = input.cursor ? decodeCursor(input.cursor, input.app, query) : 0;
  const output: McpDiscoverOutput = { apps: [], truncated: false };
  const fits = (candidate: McpDiscoverOutput) =>
    encoder.encode(JSON.stringify(candidate)).length <= MAX_MCP_DISCOVER_OUTPUT_BYTES;
  let index = offset;
  let count = 0;
  let skipped = false;
  while (index < candidates.length) {
    if (count >= MAX_MCP_DISCOVER_TOOLS) break;
    const { app, tool } = candidates[index++];
    const summary = {
      name: tool.name,
      title: tool.title,
      description: tool.description,
      readOnly: tool.readOnly,
    };
    const candidate: McpDiscoverOutput = structuredClone(output);
    const group = candidate.apps.find((item) => item.app === app.appId);
    if (group) group.tools.push(summary);
    else
      candidate.apps.push({
        app: app.appId,
        name: app.name,
        description: app.description,
        tools: [summary],
      });
    if (fits(candidate)) {
      output.apps = candidate.apps;
      count++;
    } else skipped = true;
  }
  if (index < candidates.length) output.nextCursor = encodeCursor(input.app, query, index);
  output.truncated = Boolean(output.nextCursor) || skipped;
  return output;
}
