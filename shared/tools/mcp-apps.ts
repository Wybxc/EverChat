import * as v from 'valibot';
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
export const MCP_APP_EXECUTORS = ['everchat', 'provider'] as const;
export type McpAppAvailability = (typeof MCP_APP_AVAILABILITIES)[number];
export type McpAppPermission = (typeof MCP_APP_PERMISSIONS)[number];
export type McpAppExecutor = (typeof MCP_APP_EXECUTORS)[number];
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
  catalogRevision: string;
  policyHash: string;
  toolCount: number;
  name: string;
  description: string;
  endpoint: string;
  availability: McpAppAvailability;
  permission: McpAppPermission;
  executor: McpAppExecutor;
  /** Only Provider Hosted snapshots carry the fixed predeclared tool subset. */
  providerTools?: RemoteMcpTool[];
}
export const mcpDiscoverSchema = v.strictObject({
  app: v.optional(v.pipe(v.string(), v.trim(), v.minLength(1), v.maxLength(128))),
  query: v.optional(v.pipe(v.string(), v.trim(), v.maxLength(500))),
});
export type McpDiscoverInput = v.InferOutput<typeof mcpDiscoverSchema>;
export const mcpCallApprovalSchema = v.strictObject({
  appId: v.pipe(v.string(), v.uuid()),
  appName: v.string(),
  endpoint: v.string(),
  tool: toolName,
  title: v.string(),
  definitionHash: v.string(),
  catalogRevision: v.string(),
  policyHash: v.string(),
});
export type McpCallApproval = v.InferOutput<typeof mcpCallApprovalSchema>;
export const mcpCallSchema = v.strictObject({
  app: v.pipe(v.string(), v.minLength(1), v.maxLength(128)),
  tool: toolName,
  arguments: boundedArguments,
});
export type McpCallInput = v.InferOutput<typeof mcpCallSchema>;
export const mcpDiscoverOutputSchema = v.strictObject({
  apps: v.array(
    v.strictObject({
      app: v.string(),
      name: v.string(),
      description: v.string(),
      catalogRevision: v.string(),
      tools: v.array(
        v.strictObject({
          name: v.string(),
          title: v.string(),
          description: v.string(),
          readOnly: v.boolean(),
          inputSchema: v.unknown(),
        }),
      ),
    }),
  ),
  truncated: v.boolean(),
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

/** Effective availability only; conversation overrides never change permission or executor. */
export function selectEffectiveMcpApps(
  apps: readonly McpApp[],
  policy: ConversationMcpPolicy | undefined,
  mentioned: readonly string[] = [],
) {
  if (!policy?.enabled || policy.legacySelections?.length) return [];
  const mentions = new Set(mentioned);
  return apps.filter((app) => {
    if (app.availability === 'disabled' || app.discovery.status !== 'ready') return false;
    const override = policy.appOverrides[app.id];
    if (override === 'disabled') return false;
    if (app.availability === 'explicit' && override !== 'enabled' && !mentions.has(app.id))
      return false;
    return true;
  });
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

export function providerHostedMcpSupported(
  vendor: 'openai' | 'anthropic' | undefined,
  permission: McpAppPermission,
  tools: readonly Pick<RemoteMcpTool, 'readOnly'>[],
) {
  if (!vendor || !tools.length) return false;
  if (vendor === 'openai') return true;
  if (permission === 'allow-all') return true;
  return permission === 'read-only' && tools.every((tool) => tool.readOnly);
}

export interface McpCatalogSearchSource {
  appId: string;
  name: string;
  description: string;
  catalogRevision: string;
  tools: RemoteMcpTool[];
}

/** Bounded keyword discovery; no embeddings, routing model or remote call. */
export function searchMcpTools(
  apps: readonly McpCatalogSearchSource[],
  input: McpDiscoverInput,
): McpDiscoverOutput {
  const query = input.query?.trim().toLowerCase() ?? '';
  const terms = query.split(/\s+/).filter(Boolean);
  const selected = input.app
    ? apps.filter(
        (app) => app.appId === input.app || app.name.toLowerCase() === input.app!.toLowerCase(),
      )
    : apps;
  let truncated = false;
  const output: McpDiscoverOutput = { apps: [], truncated: false };
  const push = () => {
    if (encoder.encode(JSON.stringify(output)).length > MAX_MCP_DISCOVER_OUTPUT_BYTES) {
      truncated = true;
      return false;
    }
    return true;
  };
  for (const app of selected) {
    const ranked = app.tools
      .map((tool) => {
        const haystack =
          `${app.name} ${app.description} ${tool.name} ${tool.title} ${tool.description}`.toLowerCase();
        const score = terms.reduce((sum, term) => sum + (haystack.includes(term) ? 1 : 0), 0);
        return { tool, score };
      })
      .filter(({ score }) => !terms.length || score > 0)
      .sort((a, b) => b.score - a.score || a.tool.name.localeCompare(b.tool.name));
    const tools: McpDiscoverOutput['apps'][number]['tools'] = [];
    for (const { tool } of ranked) {
      if (output.apps.reduce((sum, item) => sum + item.tools.length, 0) >= MAX_MCP_DISCOVER_TOOLS) {
        truncated = true;
        break;
      }
      let inputSchema: unknown = tool.inputSchema;
      try {
        inputSchema = JSON.parse(tool.inputSchema);
      } catch {
        /* keep the original bounded string when a server returned non-JSON */
      }
      const next = {
        name: tool.name,
        title: tool.title,
        description: tool.description,
        readOnly: tool.readOnly,
        inputSchema,
      };
      const entry = output.apps.find((item) => item.app === app.appId);
      if (entry) {
        const before = entry.tools.length;
        entry.tools.push(next);
        if (!push()) {
          entry.tools.splice(before, 1);
          break;
        }
      } else {
        const candidate = {
          app: app.appId,
          name: app.name,
          description: app.description,
          catalogRevision: app.catalogRevision,
          tools: [next],
        };
        output.apps.push(candidate);
        if (!push()) {
          output.apps.pop();
          break;
        }
      }
    }
  }
  output.truncated = truncated;
  return output;
}
