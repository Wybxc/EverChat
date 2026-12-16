import * as v from 'valibot';
import {
  MAX_MESSAGE_TEXT_BYTES,
  MAX_SYSTEM_PROMPT_LENGTH,
  messageTextFits,
} from '../../shared/conversation/limits';
import { generationProgressSchema } from '../../shared/streaming/progress';
import {
  contextSummarySchema,
  inputReceiptSchema,
  inputReceiptItemSchema,
  inputExclusionSchema,
} from '../../shared/streaming/input-receipt';
import { USAGE_FIELDS, usageSourceSchema } from '../../shared/usage/evidence';
import type { StreamUsage } from '../../shared/streaming/provider-stream';
import { generationDiagnosticsSchema } from '../../shared/streaming/diagnostics';
import { attachmentInputSchema } from '../../shared/attachments/files';
import { selectedAttachmentSchema } from './attachment-contracts';
import { discussionSchema } from './discussion-contracts';

const uuid = v.pipe(v.string(), v.uuid());
const handle = v.pipe(v.string(), v.minLength(1), v.maxLength(2048));
export const CHAT_WAIT_DEFAULT_MS = 10_000;
export const CHAT_WAIT_MAX_MS = 20_000;
export const RUN_WAIT_DEFAULT_MS = 30_000;
export const RUN_WAIT_MAX_MS = 120_000;
export const MAX_OUTPUT_CHARS_DEFAULT = 16_384;
export const MAX_OUTPUT_CHARS_LIMIT = 65_536;
export const MAX_INLINE_DOCUMENT_BYTES = 256 * 1024;
export const MAX_INLINE_DOCUMENTS_BYTES = 1024 * 1024;
const wait = (max: number, fallback: number) =>
  v.optional(v.pipe(v.number(), v.integer(), v.minValue(0), v.maxValue(max)), fallback);
const maxOutputChars = v.optional(
  v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(MAX_OUTPUT_CHARS_LIMIT)),
  MAX_OUTPUT_CHARS_DEFAULT,
);
export const MCP_TOOL_NAMES = [
  'everchat_help',
  'everchat_models_list',
  'everchat_chat',
  'everchat_run_get',
  'everchat_run_cancel',
  'everchat_run_context_get',
  'everchat_run_usage_get',
  'everchat_conversations_list',
  'everchat_conversation_read',
  'everchat_conversation_export',
  'everchat_attachments_prepare',
  'everchat_attachments_put',
  'everchat_attachments_get',
  'everchat_attachments_delete',
] as const;
export type McpToolName = (typeof MCP_TOOL_NAMES)[number];
export const helpInputSchema = v.strictObject({
  tools: v.optional(v.pipe(v.array(v.picklist(MCP_TOOL_NAMES)), v.minLength(1))),
  includeSchemas: v.optional(v.boolean(), false),
});
export type HelpArguments = v.InferOutput<typeof helpInputSchema>;
export const helpResultSchema = v.strictObject({
  workflow: v.array(v.string()),
  notes: v.array(v.string()),
  docsUrl: v.string(),
  tools: v.array(
    v.strictObject({
      name: v.picklist(MCP_TOOL_NAMES),
      description: v.string(),
      inputSchema: v.optional(v.record(v.string(), v.unknown())),
      examples: v.array(
        v.strictObject({
          description: v.string(),
          arguments: v.record(v.string(), v.unknown()),
        }),
      ),
      notes: v.array(v.string()),
    }),
  ),
});
export type HelpResult = v.InferOutput<typeof helpResultSchema>;
const inlineDocumentSchema = v.strictObject({
  name: attachmentInputSchema.entries.name,
  text: v.pipe(
    v.string(),
    v.minLength(1),
    v.check(
      (text) => Buffer.byteLength(text, 'utf8') <= MAX_INLINE_DOCUMENT_BYTES,
      `Inline documents must be at most ${MAX_INLINE_DOCUMENT_BYTES} UTF-8 bytes each.`,
    ),
  ),
  mediaType: v.optional(
    v.pipe(
      attachmentInputSchema.entries.mediaType,
      v.check((value) => value.startsWith('text/'), 'Inline documents must be UTF-8 text.'),
    ),
    'text/plain',
  ),
  replaces: v.optional(handle),
  versionNote: v.optional(v.pipe(v.string(), v.maxLength(1000))),
});
export type InlineDocument = v.InferOutput<typeof inlineDocumentSchema>;
export const chatSchema = v.pipe(
  v.strictObject({
    requestId: uuid,
    prompt: v.optional(
      v.pipe(
        v.string(),
        v.maxLength(MAX_MESSAGE_TEXT_BYTES),
        v.check((text) => messageTextFits(text)),
      ),
      '',
    ),
    modelRef: v.optional(handle),
    continuation: v.optional(handle),
    conversationRef: v.optional(handle),
    branch: v.optional(v.picklist(['latest_completed'])),
    continueAnswer: v.optional(v.boolean()),
    uploadRef: v.optional(handle),
    attachments: v.optional(v.array(selectedAttachmentSchema)),
    documents: v.optional(v.pipe(v.array(inlineDocumentSchema), v.minLength(1))),
    discussion: v.optional(discussionSchema),
    presetId: v.optional(uuid),
    systemPrompt: v.optional(v.pipe(v.string(), v.maxLength(MAX_SYSTEM_PROMPT_LENGTH))),
    reasoningEffort: v.optional(
      v.picklist(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
    ),
    temperature: v.optional(v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(2))),
    topP: v.optional(v.pipe(v.number(), v.finite(), v.minValue(0), v.maxValue(1))),
    contextBudget: v.optional(
      v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(Number.MAX_SAFE_INTEGER)),
    ),
    maxOutputTokens: v.optional(
      v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(Number.MAX_SAFE_INTEGER)),
    ),
    recentMessages: v.optional(
      v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(Number.MAX_SAFE_INTEGER)),
    ),
    webSearch: v.optional(v.boolean()),
    waitMs: wait(CHAT_WAIT_MAX_MS, CHAT_WAIT_DEFAULT_MS),
    maxOutputChars,
  }),
  v.check(
    (input) =>
      Boolean(input.prompt.trim()) ||
      Boolean(input.attachments?.length) ||
      Boolean(input.documents?.length) ||
      Boolean(input.continueAnswer),
    'Provide a prompt, file or document.',
  ),
  v.check(
    (input) =>
      !input.continueAnswer ||
      (Boolean(input.continuation) &&
        !input.prompt.trim() &&
        !input.attachments?.length &&
        !input.documents?.length &&
        !input.uploadRef &&
        !input.discussion &&
        !input.conversationRef),
    'continueAnswer requires a continuation handle and cannot include a prompt, files or conversationRef.',
  ),
  v.check(
    (input) => !input.continuation || !input.conversationRef,
    'Use either continuation or conversationRef, not both.',
  ),
  v.check(
    (input) => !input.branch || Boolean(input.conversationRef),
    'branch requires conversationRef.',
  ),
  v.check(
    (input) => !input.conversationRef || !input.uploadRef,
    'conversationRef cannot be combined with uploadRef; upload files through attachments_put or documents.',
  ),
  v.check(
    (input) =>
      !input.documents?.length ||
      (!input.discussion &&
        !input.uploadRef &&
        !input.attachments?.length &&
        !input.continueAnswer),
    'documents cannot be combined with discussion, uploadRef, attachments or continueAnswer.',
  ),
  v.check(
    (input) =>
      (input.documents ?? []).reduce(
        (bytes, doc) => bytes + Buffer.byteLength(doc.text, 'utf8'),
        0,
      ) <= MAX_INLINE_DOCUMENTS_BYTES,
    `Inline documents must total at most ${MAX_INLINE_DOCUMENTS_BYTES} UTF-8 bytes.`,
  ),
  v.check(
    (input) =>
      !input.discussion ||
      (!input.continuation &&
        !input.conversationRef &&
        !input.uploadRef &&
        !input.attachments?.length &&
        !input.documents?.length),
    'discussion starts a fresh conversation and cannot be combined with continuation, conversationRef or uploaded material.',
  ),
);
export type ChatArguments = v.InferOutput<typeof chatSchema>;
export const getSchema = v.strictObject({
  runRef: handle,
  waitMs: wait(RUN_WAIT_MAX_MS, RUN_WAIT_DEFAULT_MS),
  maxOutputChars,
  outputCursor: v.optional(handle),
  includeReasoning: v.optional(v.boolean(), false),
  reasoningCursor: v.optional(handle),
});
export type GetArguments = v.InferOutput<typeof getSchema>;
const offset = v.pipe(v.number(), v.safeInteger(), v.minValue(0));
export const contextGetSchema = v.strictObject({
  runRef: handle,
  view: v.optional(v.picklist(['manifest', 'text', 'metadata', 'exclusions']), 'manifest'),
  step: v.optional(offset, 0),
  item: v.optional(offset),
  cursor: v.optional(handle),
});
export type ContextGetArguments = v.InferOutput<typeof contextGetSchema>;
export const usageGetSchema = v.strictObject({
  runRef: handle,
  cursor: v.optional(handle),
  view: v.optional(v.picklist(['attempts', 'costs']), 'attempts'),
});
export type UsageGetArguments = v.InferOutput<typeof usageGetSchema>;
export const conversationListSchema = v.strictObject({
  query: v.optional(v.pipe(v.string(), v.maxLength(200))),
  limit: v.optional(v.pipe(v.number(), v.integer(), v.minValue(1), v.maxValue(50)), 16),
  cursor: v.optional(handle),
});
export type ConversationListArguments = v.InferOutput<typeof conversationListSchema>;
export const conversationReadSchema = v.strictObject({
  conversationRef: handle,
  headId: v.optional(uuid),
  branch: v.optional(v.picklist(['latest_completed'])),
  view: v.optional(v.picklist(['branch', 'branches']), 'branch'),
  cursor: v.optional(handle),
  maxOutputChars: v.optional(
    v.pipe(v.number(), v.integer(), v.minValue(1024), v.maxValue(MAX_OUTPUT_CHARS_LIMIT)),
  ),
  includeReasoning: v.optional(v.boolean(), false),
  includeTools: v.optional(v.boolean(), false),
  includeActive: v.optional(v.boolean(), false),
  fromRound: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
  toRound: v.optional(v.pipe(v.number(), v.safeInteger(), v.minValue(1))),
});
export type ConversationReadArguments = v.InferOutput<typeof conversationReadSchema>;
const historyRecordSchema = v.variant('kind', [
  v.strictObject({
    kind: v.literal('message'),
    id: uuid,
    ref: v.string(),
    parentId: v.nullable(uuid),
    revisionOf: v.nullable(uuid),
    continuedFrom: v.optional(v.nullable(uuid)),
    role: v.string(),
    status: v.string(),
    deleted: v.boolean(),
    createdAt: v.number(),
    model: v.nullable(v.string()),
    modelName: v.nullable(v.string()),
    providerId: v.nullable(v.string()),
    round: v.number(),
    revision: v.number(),
    sourceRef: v.string(),
    summary: v.boolean(),
    inputReceiptSteps: v.number(),
  }),
  v.strictObject({
    kind: v.literal('text'),
    messageId: uuid,
    channel: v.picklist(['content', 'reasoning', 'tools']),
    offset: v.number(),
    text: v.string(),
    final: v.boolean(),
  }),
  v.strictObject({
    kind: v.literal('attachment'),
    messageId: uuid,
    index: v.number(),
    offset: v.number(),
    json: v.string(),
    final: v.boolean(),
  }),
  v.strictObject({
    kind: v.literal('summary'),
    messageId: uuid,
    offset: v.number(),
    sourceIds: v.array(uuid),
    throughId: uuid,
    final: v.boolean(),
  }),
]);
export const conversationListResultSchema = v.strictObject({
  conversations: v.array(
    v.strictObject({
      ref: v.string(),
      id: uuid,
      title: v.string(),
      createdAt: v.number(),
      updatedAt: v.number(),
    }),
  ),
  hasMore: v.boolean(),
  nextCursor: v.nullable(v.string()),
});
export const conversationReadResultSchema = v.strictObject({
  conversationRef: v.string(),
  headId: v.nullable(uuid),
  revision: v.nullable(v.number()),
  epoch: v.nullable(v.string()),
  partial: v.boolean(),
  heads: v.array(
    v.strictObject({ id: uuid, createdAt: v.number(), status: v.string(), role: v.string() }),
  ),
  records: v.array(historyRecordSchema),
  hasMore: v.boolean(),
  nextCursor: v.nullable(v.string()),
});
export const conversationExportResultSchema = v.strictObject({
  conversationRef: v.string(),
  headId: uuid,
  revision: v.number(),
  epoch: v.string(),
  partial: v.boolean(),
  format: v.literal('markdown'),
  text: v.string(),
  hasMore: v.boolean(),
  nextCursor: v.nullable(v.string()),
});
export const contextResultSchema = v.strictObject({
  context: contextSummarySchema,
  receipt: v.nullable(inputReceiptSchema),
  items: v.array(v.strictObject({ ordinal: offset, ...inputReceiptItemSchema.entries })),
  exclusions: v.array(v.strictObject({ ordinal: offset, ...inputExclusionSchema.entries })),
  text: v.nullable(
    v.strictObject({
      state: v.picklist(['available', 'content_unavailable', 'redacted', 'metadata_only']),
      text: v.string(),
    }),
  ),
  textUnit: v.nullable(v.picklist(['utf16', 'unicode_codepoints', 'utf8_bytes'])),
  providerResponse: v.nullable(v.unwrap(generationDiagnosticsSchema.entries.response)),
  hasMore: v.boolean(),
  nextCursor: v.nullable(v.string()),
});
export type ContextResult = v.InferOutput<typeof contextResultSchema>;
export const cancelSchema = v.strictObject({ runRef: handle });
export const emptySchema = v.strictObject({});
export const errorSchema = v.strictObject({
  code: v.string(),
  message: v.string(),
  stage: v.string(),
  retryable: v.boolean(),
  httpStatus: v.optional(v.number()),
  hint: v.optional(v.string()),
  branches: v.optional(
    v.array(
      v.strictObject({
        id: uuid,
        createdAt: v.number(),
        status: v.string(),
        role: v.string(),
      }),
    ),
  ),
});
export type McpFailure = v.InferOutput<typeof errorSchema>;
export class McpError extends Error {
  constructor(public readonly detail: McpFailure) {
    super(detail.message);
  }
}
export function fail(
  code: string,
  message: string,
  stage = 'admission',
  retryable = false,
  hint?: string,
): never {
  throw new McpError({ code, message, stage, retryable, ...(hint ? { hint } : {}) });
}
const modelSchema = v.strictObject({
  ref: v.string(),
  id: v.string(),
  name: v.string(),
  providerName: v.string(),
});
export type McpModel = v.InferOutput<typeof modelSchema>;
const pageSchema = v.strictObject({
  text: v.string(),
  hasMore: v.boolean(),
  nextCursor: v.optional(v.string()),
  resumeCursor: v.nullable(v.string()),
  contentFinal: v.boolean(),
});
const progressSummarySchema = v.strictObject({
  phase: generationProgressSchema.entries.phase,
  content: v.strictObject({ length: v.pipe(v.number(), v.safeInteger(), v.minValue(0)) }),
  reasoning: v.strictObject({ length: v.pipe(v.number(), v.safeInteger(), v.minValue(0)) }),
  stale: v.boolean(),
});
const completionSchema = v.strictObject({
  state: v.picklist(['complete', 'incomplete', 'unknown']),
  truncated: v.nullable(v.boolean()),
  reason: v.nullable(v.string()),
  rawFinishReason: v.nullable(v.string()),
  requiresNewGeneration: v.boolean(),
});
export type CompletionResult = v.InferOutput<typeof completionSchema>;
const nullableCount = v.nullable(v.pipe(v.number(), v.safeInteger(), v.minValue(0)));
const dimensionSchema = v.strictObject({
  value: nullableCount,
  source: usageSourceSchema,
  knownSubtotal: nullableCount,
  reportedSteps: nullableCount,
  expectedSteps: nullableCount,
  derivation: v.nullable(v.string()),
});
const mcpUsageSchema = v.strictObject({
  ...(Object.fromEntries(USAGE_FIELDS.map((field) => [field, nullableCount])) as Record<
    keyof StreamUsage,
    typeof nullableCount
  >),
  dimensions: v.strictObject(
    Object.fromEntries(USAGE_FIELDS.map((field) => [field, dimensionSchema])) as Record<
      keyof StreamUsage,
      typeof dimensionSchema
    >,
  ),
  isFinal: v.boolean(),
  finalized: v.boolean(),
  completeness: v.picklist(['complete', 'partial', 'unknown']),
  warnings: v.array(v.literal('inconsistent_usage')),
});
export const usageResultSchema = v.strictObject({
  scope: v.literal('answer_model_steps'),
  accounting: v.picklist(['unavailable', 'pending_accounting', 'ready']),
  expectedAttempts: nullableCount,
  observedAttempts: nullableCount,
  costs: v.array(
    v.strictObject({
      kind: v.picklist(['chat', 'web_search', 'read_webpage']),
      includedInAnswer: v.boolean(),
      currency: v.nullable(v.string()),
      amount: v.nullable(v.string()),
      knownSubtotal: v.nullable(v.string()),
      state: v.picklist(['priced', 'partial', 'unpriced']),
      attempts: v.number(),
      pricedAttempts: v.number(),
      finalized: v.boolean(),
    }),
  ),
  excludedCosts: v.array(
    v.strictObject({ kind: v.picklist(['title', 'summary']), reason: v.string() }),
  ),
  attempts: v.array(
    v.strictObject({
      id: v.string(),
      stepId: v.string(),
      startedAt: v.number(),
      endedAt: v.nullable(v.number()),
      model: v.string(),
      providerName: v.string(),
      protocol: v.string(),
      status: v.string(),
      usage: mcpUsageSchema,
      cost: v.strictObject({
        currency: v.nullable(v.string()),
        amount: v.nullable(v.string()),
        state: v.picklist(['priced', 'partial', 'unpriced', 'invalid']),
        source: v.nullable(v.string()),
        priceEffectiveAt: v.nullable(v.number()),
        priceId: v.nullable(v.string()),
      }),
    }),
  ),
  hasMore: v.boolean(),
  nextCursor: v.nullable(v.string()),
});
export type UsageResult = v.InferOutput<typeof usageResultSchema>;
const runStatusSchema = v.picklist([
  'accepted',
  'running',
  'completed',
  'interrupted',
  'failed',
  'cancelled',
]);
const usageSummarySchema = v.strictObject({
  inputTokens: nullableCount,
  outputTokens: nullableCount,
  totalTokens: nullableCount,
  completeness: v.picklist(['complete', 'partial', 'unknown']),
  finalized: v.boolean(),
});
export const runSchema = v.strictObject({
  status: runStatusSchema,
  runRef: v.string(),
  conversationId: uuid,
  conversationRef: v.string(),
  assistantMessageId: v.optional(uuid),
  continuedFrom: v.optional(uuid),
  continuation: v.optional(v.string()),
  model: modelSchema,
  output: pageSchema,
  reasoning: v.optional(pageSchema),
  completion: v.nullable(completionSchema),
  progress: v.nullable(progressSummarySchema),
  pollAfterMs: v.number(),
  usage: usageSummarySchema,
  error: v.optional(errorSchema),
  sources: v.optional(
    v.strictObject({
      prompt: v.optional(v.string()),
      answer: v.optional(v.string()),
    }),
  ),
  url: v.string(),
});
export type RunResult = v.InferOutput<typeof runSchema>;
export const cancelResultSchema = v.strictObject({
  status: runStatusSchema,
  runRef: v.string(),
  conversationId: uuid,
  conversationRef: v.string(),
  cancellation: v.picklist(['cancelled', 'already_terminal', 'requested']),
  hint: v.optional(v.string()),
});
export type CancelResult = v.InferOutput<typeof cancelResultSchema>;
export const modelsListSchema = v.strictObject({
  query: v.optional(v.pipe(v.string(), v.maxLength(200))),
  includeDetails: v.optional(v.boolean()),
});
export type ModelsListArguments = v.InferOutput<typeof modelsListSchema>;
export const modelsSchema = v.strictObject({
  models: v.array(
    v.strictObject({
      ...modelSchema.entries,
      reasoning: v.boolean(),
      reasoningEfforts: v.array(v.string()),
      contextWindow: v.nullable(v.number()),
      maxOutputTokens: v.nullable(v.number()),
      imageInput: v.nullable(v.boolean()),
    }),
  ),
  presets: v.array(v.strictObject({ id: uuid, name: v.string() })),
  defaultModelRef: v.optional(v.string()),
  attachments: v.optional(
    v.strictObject({
      storage: v.boolean(),
      directUpload: v.boolean(),
      mediaTypes: v.array(v.string()),
      maxFileBytes: v.number(),
      inlineRequestBytes: v.number(),
      inlineDocumentMaxBytes: v.number(),
      inlineDocumentsTotalBytes: v.number(),
      documentWorkingSetBytes: v.number(),
      pdfParserVersion: v.string(),
      documentInput: v.literal('extracted_text'),
      textInputModes: v.array(v.picklist(['auto', 'inline', 'on_demand'])),
      textTools: v.array(v.string()),
      textEncoding: v.literal('UTF-8'),
    }),
  ),
});
export type ModelsResult = v.InferOutput<typeof modelsSchema>;

// Versioned, bounded references are addresses, never authorization capabilities.
export function encodeRef(kind: string, value: string[]) {
  return `${kind}_${Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')}`;
}
export function decodeRef(kind: string, value: string, length: number): string[] {
  try {
    if (!value.startsWith(`${kind}_`) || value.length > 2048) throw new Error();
    const encoded = value.slice(kind.length + 1);
    if (!/^[A-Za-z0-9_-]+$/.test(encoded)) throw new Error();
    const parsed: unknown = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8'));
    if (
      !Array.isArray(parsed) ||
      parsed.length !== length ||
      !parsed.every((item) => typeof item === 'string')
    )
      throw new Error();
    return parsed;
  } catch {
    return fail('INVALID_REFERENCE', 'Invalid or unsupported reference.');
  }
}
