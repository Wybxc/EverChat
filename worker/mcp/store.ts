import { createHash } from 'node:crypto';
import { conversationSettingsDefaults } from '../../shared/conversation/settings';
import type {
  ConversationSettings,
  Submission,
  SubmitInput,
} from '../../shared/conversation/types';
import { chatModels } from '../../shared/models/selection';
import type { ModelSelection } from '../../shared/models/types';
import type { PromptPreset } from '../../shared/presets/types';
import type { ProviderConfig } from '../../shared/providers/types';
import type { Env } from '../http/env';
import type { ProviderSettingsStore } from '../providers/store';
import type { ResolvedAttachments } from './attachments';
import { canAttemptCapability } from '../../shared/models/metadata';
import { ATTACHMENT_MEDIA_TYPES, MAX_ATTACHMENT_BYTES } from '../../shared/attachments/files';
import { MAX_DOCUMENT_BYTES } from '../../shared/attachments/documents';
import { PDF_PARSER_VERSION } from '../../shared/attachments/pdf';
import {
  decodeRef,
  encodeRef,
  fail,
  type ChatArguments,
  type McpFailure,
  type McpModel,
  type ModelsListArguments,
  type ModelsResult,
} from './contracts';
import { MAX_INLINE_DOCUMENT_BYTES, MAX_INLINE_DOCUMENTS_BYTES } from './contracts';

export interface ChatTarget {
  conversationId: string;
  parentId: string | null;
  parent?: McpRecord;
  continuation: string | null;
  modelId?: string | null;
  providerId?: string | null;
}

export interface McpRecord {
  conversationId: string;
  requestId: string;
  model: McpModel;
  settings: ConversationSettings;
  prepared?: { input: SubmitInput; config: ProviderConfig; automaticTitle: ProviderConfig | null };
  submission?: Pick<Submission, 'runId' | 'userId' | 'assistantId'>;
  failure?: McpFailure;
}

// One compact business index; no MCP sessions, token events or duplicated answer bodies.
export class McpRequests {
  constructor(
    private readonly storage: DurableObjectStorage,
    private readonly providers: ProviderSettingsStore,
    private readonly presets: () => PromptPreset[],
    private readonly env: Env,
    private readonly create: (
      id: string,
      title: string,
    ) => { error: string; status: number } | unknown,
    private readonly exists: (id: string) => boolean,
    private readonly webTools: () => ProviderConfig['webTools'],
  ) {}
  catalog(input: ModelsListArguments = {}): ModelsResult {
    let allowed: string[] | undefined;
    if (this.env.MCP_ALLOWED_MODELS) {
      try {
        const value: unknown = JSON.parse(this.env.MCP_ALLOWED_MODELS);
        if (!Array.isArray(value) || !value.every((item) => typeof item === 'string'))
          throw new Error();
        allowed = value;
      } catch {
        fail('CONFIGURATION_ERROR', 'Invalid MCP model allowlist.', 'configuration');
      }
    }
    const query = input.query?.trim().toLowerCase() ?? '';
    const models = chatModels(this.providers.providerSettingsData())
      .map((model) => {
        const canImage = canAttemptCapability(model.metadata, 'imageInput');
        const supported =
          model.metadata.sources.imageInput === 'fallback' ? null : model.metadata.imageInput;
        return {
          ref: encodeRef('model1', [model.providerId, model.model]),
          id: model.model,
          name: model.name,
          providerName: model.providerName,
          reasoning: model.reasoningSupported,
          reasoningEfforts: model.reasoningEfforts,
          contextWindow: model.metadata.contextWindow || null,
          maxOutputTokens: model.metadata.maxOutputTokens || null,
          imageInput: supported ?? (canImage ? true : null),
        };
      })
      .filter((model) => !allowed || allowed.includes(model.ref))
      .filter(
        (model) =>
          !query ||
          [model.ref, model.id, model.name, model.providerName].some((value) =>
            value.toLowerCase().includes(query),
          ),
      );
    const defaultModelRef = this.env.MCP_DEFAULT_MODEL;
    return {
      models,
      presets: this.presets().map(({ id, name }) => ({ id, name })),
      ...(defaultModelRef && models.some(({ ref }) => ref === defaultModelRef)
        ? { defaultModelRef }
        : {}),
      ...(input.includeDetails
        ? {
            attachments: {
              storage: Boolean(this.env.ATTACHMENTS),
              directUpload: Boolean(
                this.env.ATTACHMENTS &&
                this.env.R2_ACCOUNT_ID &&
                this.env.R2_BUCKET_NAME &&
                this.env.R2_ACCESS_KEY_ID &&
                this.env.R2_SECRET_ACCESS_KEY,
              ),
              mediaTypes: [...ATTACHMENT_MEDIA_TYPES],
              maxFileBytes: MAX_ATTACHMENT_BYTES,
              inlineRequestBytes: 2 * 1024 * 1024,
              inlineDocumentMaxBytes: MAX_INLINE_DOCUMENT_BYTES,
              inlineDocumentsTotalBytes: MAX_INLINE_DOCUMENTS_BYTES,
              documentWorkingSetBytes: MAX_DOCUMENT_BYTES,
              pdfParserVersion: PDF_PARSER_VERSION,
              documentInput: 'extracted_text' as const,
              textInputModes: ['auto', 'inline', 'on_demand'] as const,
              textTools: ['attachment_info', 'attachment_read', 'attachment_search'],
              textEncoding: 'UTF-8' as const,
            },
          }
        : {}),
    };
  }
  get(principal: string, requestId: string): McpRecord | undefined {
    const row = this.storage.sql
      .exec<{ payload: string }>(
        'SELECT payload FROM mcp_requests WHERE principal=? AND requestId=?',
        principal,
        requestId,
      )
      .toArray()[0];
    return row ? JSON.parse(row.payload) : undefined;
  }
  findByAssistant(principal: string, conversationId: string, assistantId: string) {
    const rows = this.storage.sql
      .exec<{ payload: string }>(
        'SELECT payload FROM mcp_requests WHERE principal=? AND conversationId=?',
        principal,
        conversationId,
      )
      .toArray();
    for (const row of rows) {
      const record = JSON.parse(row.payload) as McpRecord;
      if (record.submission?.assistantId === assistantId) return record;
    }
    return undefined;
  }
  private fingerprint(input: ChatArguments) {
    const original = Object.fromEntries(
      Object.entries(input)
        .filter(([key]) => key !== 'waitMs' && key !== 'maxOutputChars')
        .sort(([a], [b]) => a.localeCompare(b)),
    );
    return createHash('sha256').update(JSON.stringify(original)).digest('hex');
  }
  replay(principal: string, input: ChatArguments) {
    const previous = this.storage.sql
      .exec<{ fingerprint: string; payload: string }>(
        'SELECT fingerprint,payload FROM mcp_requests WHERE principal=? AND requestId=?',
        principal,
        input.requestId,
      )
      .toArray()[0];
    if (!previous) return null;
    if (previous.fingerprint !== this.fingerprint(input))
      fail(
        'IDEMPOTENCY_CONFLICT',
        'This requestId was already used with different input.',
        'admission',
        false,
        'Retry with the original input, or use a fresh requestId for a new generation.',
      );
    return JSON.parse(previous.payload) as McpRecord;
  }
  prepare(
    principal: string,
    input: ChatArguments,
    attachments?: ResolvedAttachments,
    discussionPrompt?: string,
    readSystemPrompts = false,
    target?: ChatTarget,
  ): McpRecord {
    const fingerprint = this.fingerprint(input);
    return this.storage.transactionSync(() => {
      const previous = this.storage.sql
        .exec<{ fingerprint: string; payload: string }>(
          'SELECT fingerprint,payload FROM mcp_requests WHERE principal=? AND requestId=?',
          principal,
          input.requestId,
        )
        .toArray()[0];
      if (previous) {
        if (previous.fingerprint !== fingerprint)
          fail(
            'IDEMPOTENCY_CONFLICT',
            'This requestId was already used with different input.',
            'admission',
            false,
            'Retry with the original input, or use a fresh requestId for a new generation.',
          );
        return JSON.parse(previous.payload) as McpRecord;
      }
      if (input.presetId && input.systemPrompt !== undefined)
        fail('INVALID_ARGUMENT', 'presetId and systemPrompt are mutually exclusive.');
      if (
        !input.prompt.trim() &&
        !input.attachments?.length &&
        !input.documents?.length &&
        !input.continueAnswer
      )
        fail('INVALID_ARGUMENT', 'Provide a prompt, file or document.');
      if (input.discussion && !discussionPrompt)
        fail(
          'DISCUSSION_SOURCE_UNAVAILABLE',
          'Discussion sources must be validated before preparing a generation.',
        );
      let parent: McpRecord | undefined = target?.parent;
      if (!target && input.continuation) {
        const [conversationId, requestId, assistantId] = decodeRef(
          'continue1',
          input.continuation,
          3,
        );
        parent = this.get(principal, requestId);
        if (
          !parent ||
          parent.conversationId !== conversationId ||
          parent.submission?.assistantId !== assistantId ||
          !this.exists(conversationId)
        )
          fail(
            'PARENT_UNAVAILABLE',
            'This continuation is unavailable to the authenticated principal.',
          );
      }
      const catalog = this.catalog();
      let ref = input.modelRef ?? parent?.model.ref;
      if (!ref && target?.modelId) {
        const matches = catalog.models.filter((item) => {
          const [providerId, modelId] = decodeRef('model1', item.ref, 2);
          return (
            modelId === target.modelId && (!target.providerId || providerId === target.providerId)
          );
        });
        if (matches.length === 1) ref = matches[0].ref;
      }
      ref ??= catalog.defaultModelRef;
      const model = catalog.models.find((item) => item.ref === ref);
      if (!model)
        fail(
          'MODEL_UNAVAILABLE',
          'Choose an enabled modelRef from everchat_models_list.',
          'admission',
          false,
          'Call everchat_models_list and use an exact models[].ref as modelRef.',
        );
      const [providerId, modelId] = decodeRef('model1', model.ref, 2);
      const selection: ModelSelection = { providerId, model: modelId };
      const config = this.providers.providerConfig(selection, input.reasoningEffort);
      if (!config)
        fail(
          'MODEL_UNAVAILABLE',
          'The selected model is unavailable.',
          'admission',
          false,
          'Call everchat_models_list and choose another enabled modelRef.',
        );
      config.receiptSystemPrompt = readSystemPrompts;
      if (input.reasoningEffort && !model.reasoningEfforts.includes(input.reasoningEffort))
        fail(
          'UNSUPPORTED_PARAMETER',
          'This model does not support the requested reasoning effort.',
        );
      const settings = conversationSettingsDefaults(parent?.settings);
      if (input.presetId) {
        const preset = this.presets().find(({ id }) => id === input.presetId);
        if (!preset) fail('PRESET_UNAVAILABLE', 'The selected preset is unavailable.');
        settings.systemPrompt = preset.systemPrompt;
      }
      if (input.systemPrompt !== undefined) settings.systemPrompt = input.systemPrompt;
      for (const key of ['temperature', 'topP', 'contextBudget', 'recentMessages'] as const)
        if (input[key] !== undefined) settings[key] = input[key];
      if (input.maxOutputTokens !== undefined) {
        settings.maxOutputTokens = input.maxOutputTokens;
        settings.useGlobalMaxOutputTokens = false;
      }
      const tools =
        input.webSearch === undefined
          ? settings.tools
          : input.webSearch
            ? (['web_search', 'read_webpage'] as const)
            : [];
      settings.tools = [...tools];
      if (tools.length) config.webTools = this.webTools();
      const parentId = target ? target.parentId : (parent?.submission?.assistantId ?? null);
      const conversationId =
        target?.conversationId ??
        parent?.conversationId ??
        attachments?.conversationId ??
        crypto.randomUUID();
      if (
        attachments &&
        (attachments.conversationId !== conversationId || attachments.parentId !== parentId)
      )
        fail('UPLOAD_TARGET_MISMATCH', 'Files do not belong to this exact continuation.');
      if (!target && !parent && !attachments) {
        const created = this.create(conversationId, input.prompt.trim().slice(0, 80));
        if (created && typeof created === 'object' && 'error' in created)
          fail(
            'CONVERSATION_UNAVAILABLE',
            'Unable to create a conversation. Check workspace capacity.',
          );
        this.storage.sql.exec(
          'INSERT INTO mcp_conversation_grants VALUES (?,?,?)',
          principal,
          conversationId,
          Date.now(),
        );
      }
      const record: McpRecord = {
        conversationId,
        requestId: input.requestId,
        model: { ref: model.ref, id: model.id, name: model.name, providerName: model.providerName },
        settings,
        prepared: {
          input: {
            requestId: input.requestId,
            ...(input.continueAnswer
              ? { continueOf: parentId! }
              : {
                  content: discussionPrompt ?? input.prompt,
                  parentId,
                }),
            selection,
            settings,
            ...(attachments ? { materialBindings: attachments.materialBindings } : {}),
            ...(attachments?.images.length
              ? { imageIds: attachments.images.map((i) => i.attachmentId) }
              : {}),
            ...(attachments?.files.length
              ? {
                  fileInputModes: Object.fromEntries(
                    attachments.files.map((f) => [f.attachmentId, f.inputMode ?? 'auto']),
                  ),
                  fileIds: attachments.files.map((f) => f.attachmentId),
                  fileSelections: Object.fromEntries(
                    attachments.files
                      .filter((f) => f.selection)
                      .map((f) => [f.attachmentId, f.selection!.ranges]),
                  ),
                }
              : {}),
            ...(tools.length ? { tools: [...tools] } : {}),
            ...(input.reasoningEffort ? { reasoningEffort: input.reasoningEffort } : {}),
          },
          config,
          automaticTitle: this.providers.titleConfig(true),
        },
      };
      this.storage.sql.exec(
        'INSERT INTO mcp_requests VALUES (?,?,?,?,?)',
        principal,
        input.requestId,
        fingerprint,
        conversationId,
        JSON.stringify(record),
      );
      return record;
    });
  }
  finish(
    principal: string,
    requestId: string,
    outcome: NonNullable<McpRecord['submission']> | McpFailure,
  ): McpRecord {
    return this.storage.transactionSync(() => {
      const record = this.get(principal, requestId);
      if (!record) fail('RUN_NOT_FOUND', 'This run is unavailable.');
      if (record.submission || record.failure) return record;
      if (!('runId' in outcome) && outcome.retryable) return { ...record, failure: outcome };
      delete record.prepared;
      if ('runId' in outcome) record.submission = outcome;
      else record.failure = outcome as McpFailure;
      this.storage.sql.exec(
        'UPDATE mcp_requests SET payload=? WHERE principal=? AND requestId=?',
        JSON.stringify(record),
        principal,
        requestId,
      );
      return record;
    });
  }
}
