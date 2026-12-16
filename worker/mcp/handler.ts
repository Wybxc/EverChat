import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { toStandardJsonSchema } from '@valibot/to-json-schema';
import type { GenericSchema } from 'valibot';
import type { Env } from '../http/env';
import { HttpError, json } from '../http/response';
import { authenticateMcp, mcpHttpError } from './auth';
import { mcpRevoked } from './principal';
import {
  cancelSchema,
  chatSchema,
  getSchema,
  helpInputSchema,
  helpResultSchema,
  McpError,
  modelsSchema,
  modelsListSchema,
  runSchema,
  contextGetSchema,
  contextResultSchema,
  usageGetSchema,
  usageResultSchema,
  conversationListSchema,
  conversationListResultSchema,
  conversationReadSchema,
  conversationReadResultSchema,
  conversationExportResultSchema,
  cancelResultSchema,
  type McpFailure,
} from './contracts';
import { MCP_INSTRUCTIONS, mcpHelp, mcpToolDescriptions } from './help';
import { McpChatService } from './service';
import {
  attachmentsPrepareSchema,
  attachmentsPutSchema,
  attachmentsGetSchema,
  attachmentsResultSchema,
  attachmentsDeleteSchema,
  attachmentsDeleteResultSchema,
} from './attachment-contracts';

function schema<T extends GenericSchema>(source: T) {
  const converted = toStandardJsonSchema(source),
    json = converted['~standard'].jsonSchema;
  const cache = new Map<string, Record<string, unknown>>();
  const cached = (kind: 'input' | 'output') => (options: Parameters<typeof json.input>[0]) => {
    const key = JSON.stringify([options.target, options.libraryOptions ?? null]);
    let value = cache.get(key);
    if (!value) {
      value = json[kind]({ ...options, libraryOptions: { errorMode: 'ignore' } });
      cache.set(key, value);
    }
    return value;
  };
  return {
    '~standard': {
      ...converted['~standard'],
      jsonSchema: {
        input: cached('input'),
        output: cached('output'),
      },
    },
  };
}
// Static tool schemas are converted once per module load, not once per request.
const toolSchemas = {
  helpInput: schema(helpInputSchema),
  helpResult: schema(helpResultSchema),
  modelsList: schema(modelsListSchema),
  models: schema(modelsSchema),
  chat: schema(chatSchema),
  run: schema(runSchema),
  get: schema(getSchema),
  contextInput: schema(contextGetSchema),
  contextResult: schema(contextResultSchema),
  usageInput: schema(usageGetSchema),
  usageResult: schema(usageResultSchema),
  conversationList: schema(conversationListSchema),
  conversationListResult: schema(conversationListResultSchema),
  conversationRead: schema(conversationReadSchema),
  conversationReadResult: schema(conversationReadResultSchema),
  conversationExportResult: schema(conversationExportResultSchema),
  cancelInput: schema(cancelSchema),
  cancelResult: schema(cancelResultSchema),
  attachmentsPrepare: schema(attachmentsPrepareSchema),
  attachmentsPut: schema(attachmentsPutSchema),
  attachmentsGet: schema(attachmentsGetSchema),
  attachmentsDelete: schema(attachmentsDeleteSchema),
  attachmentsResult: schema(attachmentsResultSchema),
  attachmentsDeleteResult: schema(attachmentsDeleteResultSchema),
};
type Operation = 'read' | 'submit' | 'upload' | 'cancel';
function operationFailure(operation: Operation): McpFailure {
  if (operation === 'submit')
    return {
      code: 'OUTCOME_UNKNOWN',
      message:
        'The operation could not be confirmed. For chat submissions, retry the original requestId and input; do not issue a new paid request.',
      stage: 'transport',
      retryable: true,
      hint: 'Retry everchat_chat with the same requestId and original arguments.',
    };
  if (operation === 'cancel')
    return {
      code: 'OUTCOME_UNKNOWN',
      message: 'Cancellation could not be confirmed.',
      stage: 'transport',
      retryable: true,
      hint: 'Retry everchat_run_cancel with the same runRef; cancellation is idempotent and never starts a new generation.',
    };
  if (operation === 'upload')
    return {
      code: 'ATTACHMENT_OUTCOME_UNKNOWN',
      message: 'The file operation could not be confirmed.',
      stage: 'attachments',
      retryable: true,
      hint: 'Retry the same attachment operation with the original uploadId and input; do not create new upload identities.',
    };
  return {
    code: 'READ_FAILED',
    message: 'The read-only operation could not be completed.',
    stage: 'transport',
    retryable: true,
    hint: 'Retry this read-only call. No model generation was started.',
  };
}

export async function serveMcp(request: Request, env: Env) {
  const origin = new URL(request.url).origin;
  if (request.headers.has('Origin') && request.headers.get('Origin') !== origin)
    return json({ error: 'Cross-origin MCP requests are not allowed.' }, 403);
  try {
    const principal = await authenticateMcp(request, env);
    const handler = createMcpHandler(
      () => {
        const service = new McpChatService(env, principal, request.signal);
        const server = new McpServer(
          { name: 'EverChat', version: '1.0.0' },
          { instructions: MCP_INSTRUCTIONS },
        );
        const result = async (operation: Operation, action: () => Promise<object>) => {
          try {
            const value = await action();
            if (!(await env.LIBRARY.getByName('personal').mcpPrincipalExists(principal.id)))
              throw new McpError(mcpRevoked(principal.id));
            return {
              content: [{ type: 'text' as const, text: JSON.stringify(value) }],
              structuredContent: value as Record<string, unknown>,
            };
          } catch (error) {
            const detail = error instanceof McpError ? error.detail : operationFailure(operation);
            return {
              isError: true,
              content: [{ type: 'text' as const, text: JSON.stringify(detail) }],
              structuredContent: { error: detail },
            };
          }
        };
        server.registerTool(
          'everchat_help',
          {
            description: mcpToolDescriptions.everchat_help,
            inputSchema: toolSchemas.helpInput,
            outputSchema: toolSchemas.helpResult,
            annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
          },
          ({ tools, includeSchemas }) =>
            result('read', async () => mcpHelp({ tools, includeSchemas })),
        );
        server.registerTool(
          'everchat_models_list',
          {
            description: mcpToolDescriptions.everchat_models_list,
            inputSchema: toolSchemas.modelsList,
            outputSchema: toolSchemas.models,
            annotations: { readOnlyHint: true, openWorldHint: false },
          },
          (input) => result('read', () => service.models(input)),
        );
        server.registerTool(
          'everchat_chat',
          {
            description: mcpToolDescriptions.everchat_chat,
            inputSchema: toolSchemas.chat,
            outputSchema: toolSchemas.run,
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: true,
              openWorldHint: true,
            },
          },
          (input) => result('submit', () => service.chat(input)),
        );
        server.registerTool(
          'everchat_run_get',
          {
            description: mcpToolDescriptions.everchat_run_get,
            inputSchema: toolSchemas.get,
            outputSchema: toolSchemas.run,
            annotations: { readOnlyHint: true, openWorldHint: false },
          },
          (input) => result('read', () => service.get(input)),
        );
        server.registerTool(
          'everchat_run_context_get',
          {
            description: mcpToolDescriptions.everchat_run_context_get,
            inputSchema: toolSchemas.contextInput,
            outputSchema: toolSchemas.contextResult,
            annotations: { readOnlyHint: true, openWorldHint: false },
          },
          (input) => result('read', () => service.context(input)),
        );
        server.registerTool(
          'everchat_run_usage_get',
          {
            description: mcpToolDescriptions.everchat_run_usage_get,
            inputSchema: toolSchemas.usageInput,
            outputSchema: toolSchemas.usageResult,
            annotations: { readOnlyHint: true, openWorldHint: false },
          },
          (input) => result('read', () => service.usage(input)),
        );
        server.registerTool(
          'everchat_conversations_list',
          {
            description: mcpToolDescriptions.everchat_conversations_list,
            inputSchema: toolSchemas.conversationList,
            outputSchema: toolSchemas.conversationListResult,
            annotations: { readOnlyHint: true, openWorldHint: false },
          },
          (input) => result('read', () => service.history.list(input)),
        );
        server.registerTool(
          'everchat_conversation_read',
          {
            description: mcpToolDescriptions.everchat_conversation_read,
            inputSchema: toolSchemas.conversationRead,
            outputSchema: toolSchemas.conversationReadResult,
            annotations: { readOnlyHint: true, openWorldHint: false },
          },
          (input) => result('read', () => service.history.read(input)),
        );
        server.registerTool(
          'everchat_conversation_export',
          {
            description: mcpToolDescriptions.everchat_conversation_export,
            inputSchema: toolSchemas.conversationRead,
            outputSchema: toolSchemas.conversationExportResult,
            annotations: { readOnlyHint: true, openWorldHint: false },
          },
          (input) => result('read', () => service.history.export(input)),
        );
        server.registerTool(
          'everchat_run_cancel',
          {
            description: mcpToolDescriptions.everchat_run_cancel,
            inputSchema: toolSchemas.cancelInput,
            outputSchema: toolSchemas.cancelResult,
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: true,
              openWorldHint: false,
            },
          },
          ({ runRef }) => result('cancel', () => service.cancel(runRef)),
        );
        server.registerTool(
          'everchat_attachments_prepare',
          {
            description: mcpToolDescriptions.everchat_attachments_prepare,
            inputSchema: toolSchemas.attachmentsPrepare,
            outputSchema: toolSchemas.attachmentsResult,
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: true,
              openWorldHint: false,
            },
          },
          (input) => result('upload', () => service.filesPrepare(input)),
        );
        server.registerTool(
          'everchat_attachments_put',
          {
            description: mcpToolDescriptions.everchat_attachments_put,
            inputSchema: toolSchemas.attachmentsPut,
            outputSchema: toolSchemas.attachmentsResult,
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: true,
              openWorldHint: false,
            },
          },
          (input) => result('upload', () => service.filesPut(input)),
        );
        server.registerTool(
          'everchat_attachments_get',
          {
            description: mcpToolDescriptions.everchat_attachments_get,
            inputSchema: toolSchemas.attachmentsGet,
            outputSchema: toolSchemas.attachmentsResult,
            annotations: {
              readOnlyHint: false,
              destructiveHint: false,
              idempotentHint: true,
              openWorldHint: false,
            },
          },
          (input) => result('read', () => service.filesGet(input)),
        );
        server.registerTool(
          'everchat_attachments_delete',
          {
            description: mcpToolDescriptions.everchat_attachments_delete,
            inputSchema: toolSchemas.attachmentsDelete,
            outputSchema: toolSchemas.attachmentsDeleteResult,
            annotations: {
              readOnlyHint: false,
              destructiveHint: true,
              idempotentHint: true,
              openWorldHint: false,
            },
          },
          ({ attachmentRefs }) => result('upload', () => service.filesDelete(attachmentRefs)),
        );
        return server;
      },
      { maxRequestBodySize: 2 * 1024 * 1024 },
    );
    const response = await handler.fetch(request);
    const headers = new Headers(response.headers);
    headers.set('Cache-Control', 'private, no-store');
    headers.set('X-Content-Type-Options', 'nosniff');
    return new Response(response.body, { status: response.status, headers });
  } catch (error) {
    if (error instanceof HttpError) return mcpHttpError(request, env, error);
    return json({ error: 'MCP is temporarily unavailable.' }, 503);
  }
}
