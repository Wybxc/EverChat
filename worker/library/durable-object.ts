import { DurableObject } from 'cloudflare:workers';
import { McpRequests, type ChatTarget, type McpRecord } from '../mcp/store';
import { decodeRef, fail, McpError, type ChatArguments, type McpFailure } from '../mcp/contracts';
import { McpDiscussion } from '../mcp/discussion';
import { MCP_REQUESTS_SCHEMA } from '../mcp/schema';
import { McpKeys, MCP_KEYS_SCHEMA } from '../mcp/keys';
import { McpOAuthStore, type McpAuthorizationRequest } from '../mcp/oauth-store';
import { mcpRevoked, oauthPrincipalPrefix } from '../mcp/principal';
import { MCP_GRANTS_SCHEMA } from '../mcp/history';
import {
  McpAttachments,
  MCP_ATTACHMENTS_SCHEMA,
  derivedUuid,
  mcpAttachmentFailure,
  type ResolvedAttachments,
} from '../mcp/attachments';
import type {
  AttachmentsPrepareArguments,
  AttachmentsPutArguments,
  AttachmentsGetArguments,
} from '../mcp/attachment-contracts';
import { remapInputAttachments } from '../../shared/streaming/input-receipt';
import * as v from 'valibot';
import type { DocumentPart, DocumentRange } from '../../shared/attachments/documents';
import type { AttachmentInput } from '../../shared/attachments/files';
import type { ImagePart } from '../../shared/attachments/images';
import type { PDFExtraction } from '../../shared/attachments/pdf';
import { MAX_PDF_TEXT_BYTES, pdfExtractionSchema } from '../../shared/attachments/pdf';
import type { AccessIdentity } from '../../shared/auth/types';
import {
  ARCHIVE_FORMAT,
  ARCHIVE_VERSION,
  validateArchiveManifest,
} from '../../shared/backup/archive';
import type { BackupMessage } from '../../shared/backup/backup';
import {
  BACKUP_FORMAT,
  BACKUP_VERSION,
  MAX_BACKUP_BYTES,
  type BackupSettings,
} from '../../shared/backup/backup';
import type { ConversationActivity } from '../../shared/conversation/activity';
import {
  messageArtifacts,
  messageAttachments,
  messageFiles,
  messageImages,
} from '../../shared/conversation/content';
import type { ToolArtifact } from '../../shared/attachments/artifacts';
import { MAX_SQL_PAYLOAD_BYTES } from '../../shared/conversation/limits';
import type { TitleSource } from '../../shared/conversation/titles';
import type { ConversationInfo, ConversationSettings } from '../../shared/conversation/types';
import type { ErrorIssue } from '../../shared/errors/descriptor';
import { issueOf, problem } from '../../shared/errors/descriptor';
import type { ProbeCapability } from '../../shared/models/probe';
import type { ModelSelection, ReasoningEffort } from '../../shared/models/types';
import type { AnswerCompletion, NotificationDevice } from '../../shared/notifications/protocol';
import {
  DEFAULT_PROMPT_PRESET_ID,
  DEFAULT_PROMPT_PRESET_NAME,
  type PromptPreset,
  type PromptPresetInput,
} from '../../shared/presets/types';
import type {
  ProviderConfig,
  ProviderModelConfig,
  ProviderSettings,
  ProviderSettingsInput,
} from '../../shared/providers/types';
import type { SearchDocument } from '../../shared/search/query';
import type { Snapshot } from '../../shared/streaming/protocol';
import { readPdfUpload } from '../attachments/pdf-upload';
import { AttachmentStore } from '../attachments/store';
import { r2UploadSigner } from '../attachments/signing';
import { CopyJobs, type CopyResult } from '../backup/copies';
import { ArchiveImports, type ImportResult } from '../backup/imports';
import { ArchiveRestorer } from '../backup/restore';
import type { Env } from '../http/env';
import { HttpError, json, readJsonStream } from '../http/response';
import { RemoteMcpStore } from '../remote-mcp/store';
import type { ServerToolProbeKind } from '../../shared/tools/server-tools';
import { probeServerTool } from '../providers/server-tool-probe';
import type {
  RemoteMcpSelection,
  ResolvedRemoteMcp,
  RemoteMcpCall,
} from '../../shared/tools/remote-mcp';
import type {
  McpAppInput,
  McpDiscoverInput,
  ResolvedMcpApp,
  ConversationMcpPolicy,
} from '../../shared/tools/mcp-apps';
import type { McpApp } from '../../shared/tools/mcp-apps';
import { sendWebPush } from '../notifications/push';
import { NotificationRegistry } from '../notifications/registry';
import { initializeStorageSchema } from '../platform/storage-schema';
import { PromptPresetError, PromptPresets } from '../presets/store';
import { probeModelCapability } from '../providers/probe';
import { ProviderSettingsStore } from '../providers/store';
import { SearchChanged, SearchIndex, searchRetryDelay } from '../search/index';
import { UsageAccounting, modelIdentity } from '../usage/accounting';
import { USAGE_OUTBOX_SCHEMA } from '../usage/schema';
import { WebToolSettings } from '../web-tools/settings';
import { LIBRARY_ACTIVITY_SCHEMA, LibraryActivityIndex } from './activity';
import { initializeConversationMetadata } from './metadata';
import { LibraryTitles, TITLE_INDEX_SCHEMA } from './titles';
import { initializeLibraryState, LibraryState } from './state';
import { sameLibraryVersion, type LibraryWatermark } from '../../shared/library/protocol';

type Deletion = { id: string; deletedAt: number; completed: number } & Record<
  string,
  SqlStorageValue
>;
const conversationSelect = `SELECT conversations.*, COALESCE(metadata.pinned, 0) AS pinned, titleMeta.source AS titleSource, titleMeta.task AS titleTask
  FROM conversations LEFT JOIN conversation_metadata AS metadata ON metadata.id = conversations.id
  LEFT JOIN conversation_titles AS titleMeta ON titleMeta.id=conversations.id
  WHERE NOT EXISTS (SELECT 1 FROM conversation_deletions WHERE conversation_deletions.id = conversations.id)
  AND NOT EXISTS (SELECT 1 FROM conversation_copies WHERE conversation_copies.id = conversations.id AND conversation_copies.status != 'completed')
  AND NOT EXISTS (SELECT 1 FROM archive_imports WHERE archive_imports.id = conversations.id AND archive_imports.status != 'completed')`;
const decorate = (row: Record<string, SqlStorageValue>) =>
  ({
    ...row,
    pinned: Boolean(row.pinned),
    titleSource: row.titleSource ?? 'manual',
    titleTask: row.titleTask ? JSON.parse(String(row.titleTask)) : undefined,
  }) as unknown as ConversationInfo;

export class Library extends DurableObject<Env> {
  private readonly accounting: UsageAccounting;
  private readonly notifications: NotificationRegistry;
  private readonly restorer: ArchiveRestorer;
  private readonly providers: ProviderSettingsStore;
  private readonly searchIndex: SearchIndex;
  private readonly presets: PromptPresets;
  private readonly attachments: AttachmentStore;
  private readonly copies: CopyJobs;
  private readonly imports: ArchiveImports;
  private readonly webTools: WebToolSettings;
  private readonly activity: LibraryActivityIndex;
  private readonly titles: LibraryTitles;
  private readonly indexState: LibraryState;
  private indexPublishing = false;
  private publishedIndex?: LibraryWatermark;
  private readonly interruptedImportFiles = new Set<string>();
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.storage.transactionSync(() =>
      initializeStorageSchema(ctx.storage.sql.exec.bind(ctx.storage.sql)),
    );
    ctx.storage.sql.exec(USAGE_OUTBOX_SCHEMA);
    ctx.storage.sql.exec(MCP_REQUESTS_SCHEMA);
    ctx.storage.sql.exec(MCP_KEYS_SCHEMA);
    ctx.storage.sql.exec(MCP_GRANTS_SCHEMA);
    ctx.storage.sql.exec(MCP_ATTACHMENTS_SCHEMA);
    this.accounting = new UsageAccounting(ctx.storage.sql.exec.bind(ctx.storage.sql), env, () =>
      ctx.storage.sync(),
    );
    ctx.storage.transactionSync(() => this.accounting.recover(new Set()));
    this.webTools = new WebToolSettings(
      <T extends Record<string, SqlStorageValue>>(
        statement: string,
        ...bindings: SqlStorageValue[]
      ) => ctx.storage.sql.exec<T>(statement, ...bindings),
    );
    this.presets = new PromptPresets(ctx.storage);
    this.copies = new CopyJobs(ctx.storage);
    this.imports = new ArchiveImports(ctx.storage, env.ATTACHMENTS);
    ctx.storage.sql.exec(
      `CREATE TABLE IF NOT EXISTS conversations (id TEXT PRIMARY KEY, title TEXT NOT NULL, createdAt INTEGER NOT NULL, updatedAt INTEGER NOT NULL)`,
    );
    initializeConversationMetadata(ctx.storage);
    ctx.storage.sql.exec(
      'CREATE TABLE IF NOT EXISTS conversation_deletions (id TEXT PRIMARY KEY, deletedAt INTEGER NOT NULL, completed INTEGER NOT NULL DEFAULT 0)',
    );
    ctx.storage.sql.exec(LIBRARY_ACTIVITY_SCHEMA);
    ctx.storage.sql.exec(TITLE_INDEX_SCHEMA);
    this.titles = new LibraryTitles(ctx.storage.sql.exec.bind(ctx.storage.sql));
    this.activity = new LibraryActivityIndex(
      <T extends Record<string, SqlStorageValue>>(
        statement: string,
        ...bindings: SqlStorageValue[]
      ) => ctx.storage.sql.exec<T>(statement, ...bindings),
    );
    this.notifications = new NotificationRegistry(
      ctx,
      ctx.storage.sql.exec.bind(ctx.storage.sql),
      (device, completion) => this.sendNotificationPush(device, completion),
      (id) => Boolean(this.get(id)),
    );
    this.providers = new ProviderSettingsStore(ctx.storage, env, this.presets);
    ctx.storage.transactionSync(() =>
      initializeLibraryState(ctx.storage.sql.exec.bind(ctx.storage.sql)),
    );
    this.indexState = new LibraryState(ctx.storage.sql.exec.bind(ctx.storage.sql));
    this.searchIndex = new SearchIndex(ctx.storage);
    this.attachments = new AttachmentStore(ctx.storage, env.ATTACHMENTS, (id) =>
      Boolean(this.internalConversation(id)),
    );
    this.restorer = new ArchiveRestorer(
      ctx,
      env,
      this.imports,
      this.attachments,
      this.copies,
      this.providers,
      this,
      (id) => Boolean(this.internalConversation(id)),
      () => this.scheduleMaintenance(),
    );
    for (const row of ctx.storage.sql
      .exec<{ id: string }>(
        `SELECT files.id FROM archive_import_files AS files JOIN attachments ON attachments.id = files.id
      LEFT JOIN attachment_documents AS documents ON documents.id = files.id
      WHERE attachments.status IN ('uploading', 'failed') OR documents.status IN ('parsing', 'cleaning', 'failed')`,
      )
      .toArray())
      this.interruptedImportFiles.add(row.id);
    // Historical indexing is an offline operation. Only explicit copy/import
    // jobs may enqueue a full scan; ordinary writes use the conversation outbox.
    ctx.waitUntil(this.scheduleMaintenance());
  }
  private publishIndex() {
    if (this.indexPublishing || !this.ctx.getWebSockets().length) return;
    this.indexPublishing = true;
    this.ctx.waitUntil(
      (async () => {
        try {
          // The notification is advisory; publish only after durable transaction commit.
          await this.ctx.storage.sync();
          const watermark = this.indexState.current();
          if (!sameLibraryVersion(this.publishedIndex, watermark)) {
            this.notifications.broadcastLibrary(watermark);
            this.publishedIndex = watermark;
          }
        } finally {
          this.indexPublishing = false;
        }
      })(),
    );
  }
  private async scheduleMaintenance() {
    await this.ctx.storage.transaction(async () => {
      const sql = this.ctx.storage.sql;
      const pending = sql
        .exec<{ nextAt: number }>(
          'SELECT MIN(nextAt) AS nextAt FROM search_backfill WHERE done = 0 HAVING COUNT(*) > 0',
        )
        .toArray()[0];
      const cleanup = this.nextAttachmentCleanup();
      const oauth = this.mcpOAuth().nextCleanup();
      const copy = Math.min(this.copies.nextMaintenance(), this.nextImportMaintenance());
      const notifications = Math.min(
        this.notifications.nextAlarm(),
        this.accounting.nextAlarm() ?? Infinity,
      );
      if (
        !pending &&
        cleanup === undefined &&
        !Number.isFinite(oauth) &&
        !Number.isFinite(copy) &&
        !Number.isFinite(notifications)
      )
        return;
      const alarm = await this.ctx.storage.getAlarm();
      const next = Math.max(
        Date.now() + 1000,
        Math.min(pending?.nextAt ?? Infinity, cleanup ?? Infinity, oauth, copy, notifications),
      );
      if (alarm === null || alarm > next) await this.ctx.storage.setAlarm(next);
    });
  }
  private nextImportMaintenance() {
    const interrupted = this.imports
      .pending()
      .some(
        (job) =>
          job.status === 'uploading' &&
          this.imports.files(job.id).some((file) => this.interruptedImportFiles.has(file.id)),
      );
    return Math.min(this.imports.nextMaintenance(), interrupted ? Date.now() + 1000 : Infinity);
  }
  applySearchDocuments(id: string, documents: SearchDocument[]) {
    if (!this.get(id)) return;
    try {
      this.searchIndex.replace(id, documents);
      this.ctx.storage.sql.exec('DELETE FROM search_problems WHERE conversationId = ?', id);
    } catch (error) {
      this.ctx.storage.sql.exec(
        'INSERT INTO search_problems VALUES (?, ?) ON CONFLICT(conversationId) DO UPDATE SET error = excluded.error',
        id,
        '部分对话的索引尚未更新，请稍后重试。',
      );
      throw error;
    }
  }
  search(query: string, cursor?: string) {
    try {
      return this.searchIndex.search(query, cursor);
    } catch (error) {
      if (error instanceof SearchChanged)
        return { issue: issueOf(error), error: error.message, status: 409 };
      throw error;
    }
  }
  list(): ConversationInfo[] {
    return this.ctx.storage.sql
      .exec(`${conversationSelect} ORDER BY pinned DESC, updatedAt DESC, conversations.id`)
      .toArray()
      .map(decorate);
  }
  deletionPage(after: number) {
    const rows = this.ctx.storage.sql
      .exec<{ seq: number; id: string; deletedAt: number }>(
        'SELECT rowid AS seq, id, deletedAt FROM conversation_deletions WHERE rowid > ? ORDER BY rowid LIMIT 257',
        after,
      )
      .toArray();
    const page = rows.slice(0, 256);
    return {
      deletions: page.map(({ id, deletedAt }) => ({ id, deletedAt })),
      deletionCursor: page.at(-1)?.seq ?? after,
      hasMoreDeletions: rows.length > 256,
    };
  }
  indexSnapshot(after: number) {
    return {
      conversations: this.list(),
      activity: this.activity.snapshot(),
      ...this.deletionPage(after),
      watermark: this.indexState.current(),
    };
  }
  reportActivity(id: string, activity: ConversationActivity) {
    this.activity.accept(id, activity);
    this.publishIndex();
  }
  protected sendNotificationPush(device: NotificationDevice, completion: AnswerCompletion) {
    return sendWebPush(this.env, device, completion);
  }
  private remoteMcpStore?: RemoteMcpStore;
  private remoteMcp() {
    return (this.remoteMcpStore ??= new RemoteMcpStore(this.ctx.storage));
  }
  listRemoteMcp() {
    return this.remoteMcp().list();
  }
  async saveRemoteMcp(id: string, input: McpAppInput) {
    await this.remoteMcp().save(id, input);
    return this.remoteMcp().discover(id);
  }
  refreshRemoteMcp(id: string) {
    return this.remoteMcp().discover(id);
  }
  revokeRemoteMcpGrant(id: string, tool: string) {
    return this.remoteMcp().revokeToolGrant(id, tool);
  }
  removeRemoteMcp(id: string) {
    return this.remoteMcp().remove(id);
  }
  remoteMcpCatalog(id: string) {
    return this.remoteMcp().catalog(id, true);
  }
  resolveRemoteMcp(selections: RemoteMcpSelection[]) {
    return this.remoteMcp().resolve(selections);
  }
  resolveMcpApps(
    policy: ConversationMcpPolicy,
    mentioned: readonly string[] = [],
    options: Parameters<RemoteMcpStore['resolveApps']>[2] = {},
  ) {
    return this.remoteMcp().resolveApps(policy, mentioned, options);
  }
  discoverMcpTools(snapshots: readonly ResolvedMcpApp[], input: McpDiscoverInput) {
    return this.remoteMcp().discoverTools(snapshots, input);
  }
  prepareMcpCall(
    snapshot: ResolvedMcpApp,
    input: { app: string; tool: string; arguments: Record<string, unknown> },
    approval?: Parameters<ReturnType<Library['remoteMcp']>['prepareMcpCall']>[2],
  ) {
    return this.remoteMcp().prepareMcpCall(snapshot, input, approval);
  }
  grantMcpTool(
    snapshot: ResolvedMcpApp,
    approval: Parameters<ReturnType<Library['remoteMcp']>['grantTool']>[1],
  ) {
    return this.remoteMcp().grantTool(snapshot, approval);
  }
  remoteMcpCredential(
    connection: ResolvedRemoteMcp,
    call: Pick<RemoteMcpCall, 'connection' | 'tool'>,
  ) {
    return this.remoteMcp().credential(connection, call);
  }
  refreshRemoteMcpCredential(
    connection: ResolvedRemoteMcp,
    call: Pick<RemoteMcpCall, 'connection' | 'tool'>,
  ) {
    return this.remoteMcp().refreshCredential(connection, call);
  }
  refreshMcpCallCredential(
    snapshot: ResolvedMcpApp,
    call: { app: string; tool: string; arguments: Record<string, unknown> },
  ) {
    return this.remoteMcp().refreshMcpCallCredential(snapshot, call);
  }
  beginRemoteMcpOAuth(id: string, input: { owner: string; redirectUri: string }) {
    return this.remoteMcp().beginOAuth(id, input);
  }
  async completeRemoteMcpOAuth(input: Parameters<RemoteMcpStore['completeOAuth']>[0]) {
    const result = await this.remoteMcp().completeOAuth(input);
    if (result.ok) {
      try {
        await this.remoteMcp().discover(result.appId);
      } catch {
        /* tokens are already stored; discovery can be retried from Apps settings */
      }
    }
    return result;
  }
  disconnectRemoteMcpOAuth(id: string) {
    return this.remoteMcp().disconnectOAuth(id);
  }
  async probeProviderModel(id: string, model: string, capability: ProbeCapability) {
    const profile = await this.providerForModelList(id, model);
    if (!profile || !profile.models.some((item) => item.id === model))
      return json({ error: '找不到这个模型。', issue: problem('NOT_FOUND') }, 404);
    if (!profile.apiKey)
      return json({ error: '请先配置 API 密钥。', issue: problem('PROVIDER_KEY_REQUIRED') }, 400);
    const config: ProviderConfig = {
      ...profile,
      providerId: profile.id,
      providerName: profile.name,
      modelName: profile.models.find((item) => item.id === model)?.name,
      model,
      systemPrompt: '',
      maxOutputTokens: null,
    };
    const requestId = `probe:${crypto.randomUUID()}`;
    const result = await probeModelCapability(
      config,
      capability,
      AbortSignal.timeout(20_000),
      undefined,
      {
        start: async () => {
          await this.accounting.start(
            {
              id: requestId,
              taskId: requestId,
              conversationId: null,
              messageId: null,
              kind: 'probe',
            },
            modelIdentity(config),
          );
          await this.scheduleMaintenance();
          this.ctx.waitUntil(this.accounting.deliver().finally(() => this.scheduleMaintenance()));
        },
        finish: (status, usage, usageIsFinal, httpStatus) => {
          this.ctx.storage.transactionSync(() =>
            this.accounting.finish(requestId, { status, usage, usageIsFinal, httpStatus }),
          );
        },
      },
    );
    this.ctx.waitUntil(this.accounting.deliver().finally(() => this.scheduleMaintenance()));
    return json(result);
  }
  async probeProviderServerTool(providerId: string, model: string, tool: ServerToolProbeKind) {
    const config = this.providerConfig({ providerId, model });
    if (!config)
      return json({ issue: problem('MODEL_UNAVAILABLE'), error: '找不到可用模型。' }, 404);
    const requestId = `provider-tool-probe:${crypto.randomUUID()}`;
    try {
      const evidence = await probeServerTool(config, tool, async () => {
        await this.accounting.start(
          {
            id: requestId,
            taskId: requestId,
            conversationId: null,
            messageId: null,
            kind: 'probe',
          },
          modelIdentity(config),
        );
        await this.scheduleMaintenance();
      });
      const testedAt = Date.now();
      const confirmed = this.ctx.storage.transactionSync(() => {
        this.accounting.finish(requestId, {
          status: evidence.complete ? 'completed' : 'failed',
          usage: evidence.usage,
          usageIsFinal: evidence.usageIsFinal,
          usageSources: evidence.usageSources,
          serverToolUsage: evidence.serverToolUsage,
        });
        return evidence.confirmed && this.providers.confirmServerTool(config, tool, testedAt);
      });
      this.ctx.waitUntil(this.accounting.deliver().finally(() => this.scheduleMaintenance()));
      return json({ confirmed, ...(confirmed ? { tool, testedAt } : {}) });
    } catch (error) {
      return json(
        { issue: issueOf(error, 'TOOL_INVALID'), error: '无法测试当前供应商工具。' },
        400,
      );
    }
  }
  async saveNotificationDevice(owner: string, input: NotificationDevice) {
    try {
      const result = this.notifications.save(owner, input);
      await this.ctx.storage.sync();
      await this.scheduleMaintenance();
      return json(result);
    } catch (error) {
      if (error instanceof HttpError)
        return json({ issue: issueOf(error), error: error.message }, error.status);
      throw error;
    }
  }
  async answerCompleted(completion: AnswerCompletion) {
    this.ctx.storage.transactionSync(() => this.notifications.enqueue(completion));
    await this.ctx.storage.sync();
    await this.scheduleMaintenance();
  }
  async fetch(request: Request) {
    const url = new URL(request.url);
    if (request.method !== 'GET' || url.pathname !== '/api/notifications/sync')
      return json({ error: '找不到这个接口。', issue: problem('NOT_FOUND') }, 404);
    const owner = request.headers.get('X-Notification-Owner'),
      expires = Number(request.headers.get('X-Session-Expires'));
    if (!owner || !Number.isSafeInteger(expires) || expires <= Date.now() / 1000)
      return json(
        { error: '请重新登录。', issue: problem('AUTH_REQUIRED'), code: 'AUTH_REQUIRED' },
        401,
      );
    try {
      return this.notifications.connect(
        request,
        owner,
        expires,
        url.searchParams.get('instance') ?? '',
        (socket, revalidateAt) =>
          socket.send(
            JSON.stringify({
              type: 'ready',
              library: this.indexState.current(),
              revalidateAt,
            }),
          ),
      );
    } catch (error) {
      if (error instanceof HttpError)
        return json({ issue: issueOf(error), error: error.message }, error.status);
      throw error;
    }
  }
  webSocketMessage(socket: WebSocket, data: string | ArrayBuffer) {
    this.notifications.message(socket, data);
  }
  webSocketClose(socket: WebSocket, code: number, reason: string) {
    socket.close([1005, 1006, 1015].includes(code) ? 1000 : code, reason);
  }
  webSocketError(socket: WebSocket) {
    socket.close(1011, 'Connection error');
  }
  get(id: string): ConversationInfo | null {
    const row = this.ctx.storage.sql
      .exec(`${conversationSelect} AND conversations.id = ?`, id)
      .toArray()[0];
    return row ? decorate(row) : null;
  }
  private internalConversation(id: string) {
    return this.ctx.storage.sql
      .exec(
        'SELECT id FROM conversations WHERE id = ? AND NOT EXISTS (SELECT 1 FROM conversation_deletions WHERE conversation_deletions.id = conversations.id)',
        id,
      )
      .toArray()[0];
  }
  deletedAt(id: string): number | null {
    return (
      this.ctx.storage.sql
        .exec<Deletion>('SELECT * FROM conversation_deletions WHERE id = ?', id)
        .toArray()[0]?.deletedAt ?? null
    );
  }
  create(id: string, title: string, source: TitleSource = 'manual') {
    if (this.deletedAt(id))
      return { error: '这个对话已删除。', issue: problem('CONVERSATION_DELETED'), status: 410 };
    if (this.copies.get(id)?.status !== undefined && this.copies.get(id)?.status !== 'completed')
      return { error: '此对话正在复制或已停止。', issue: problem('INVALID_REQUEST'), status: 409 };
    if (this.imports.get(id)?.status !== undefined && this.imports.get(id)?.status !== 'completed')
      return { error: '此对话正在恢复或已停止。', issue: problem('INVALID_REQUEST'), status: 409 };
    const existing = this.get(id);
    if (existing) return existing;
    const now = Date.now();
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec(
        'INSERT OR IGNORE INTO conversations VALUES (?, ?, ?, ?)',
        id,
        title,
        now,
        now,
      );
      this.titles.create(id, source);
    });
    this.publishIndex();
    return this.get(id)!;
  }
  touch(id: string) {
    if (!this.deletedAt(id))
      this.ctx.storage.sql.exec(
        'UPDATE conversations SET updatedAt = ? WHERE id = ?',
        Date.now(),
        id,
      );
    this.publishIndex();
  }
  update(id: string, patch: { title?: string; pinned?: boolean }) {
    if (this.deletedAt(id))
      return { error: '这个对话已删除。', issue: problem('CONVERSATION_DELETED'), status: 410 };
    const current = this.get(id);
    if (!current) return { error: '找不到这个对话。', issue: problem('NOT_FOUND'), status: 404 };
    this.ctx.storage.transactionSync(() => {
      if (patch.title !== undefined) {
        this.titles.manual(id);
        this.ctx.storage.sql.exec(
          'UPDATE conversations SET title = ? WHERE id = ?',
          patch.title,
          id,
        );
      }
      if (patch.pinned !== undefined) {
        this.ctx.storage.sql.exec(
          `INSERT INTO conversation_metadata (id, pinned) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET pinned = excluded.pinned`,
          id,
          Number(patch.pinned ?? current.pinned),
        );
      }
      this.searchIndex.changed();
    });
    this.publishIndex();
    return this.get(id)!;
  }
  async beginDelete(id: string) {
    // A deletion tombstone also blocks an in-flight preview from being published later.
    // Abort deletion when revocation is unavailable; never acknowledge with a live public link.
    await this.env.SHARES?.getByName('personal').deleteConversation(id);
    const result = await this.ctx.storage.transaction(async () => {
      const existing = this.ctx.storage.sql
        .exec<Deletion>('SELECT * FROM conversation_deletions WHERE id = ?', id)
        .toArray()[0];
      if (existing?.completed) return existing;
      const deletion = existing ?? { id, deletedAt: Date.now(), completed: 0 };
      this.ctx.storage.sql.exec('DELETE FROM mcp_conversation_grants WHERE conversationId=?', id);
      this.ctx.storage.sql.exec(
        'DELETE FROM mcp_upload_files WHERE (principal,uploadId) IN (SELECT principal,uploadId FROM mcp_uploads WHERE conversationId=?)',
        id,
      );
      this.ctx.storage.sql.exec('DELETE FROM mcp_uploads WHERE conversationId=?', id);
      this.ctx.storage.sql.exec(
        "UPDATE mcp_requests SET payload=json_remove(payload,'$.prepared') WHERE conversationId=?",
        id,
      );
      if (!existing)
        this.ctx.storage.sql.exec(
          'INSERT INTO conversation_deletions VALUES (?, ?, 0)',
          id,
          deletion.deletedAt,
        );
      for (const copy of this.copies.pending())
        if (copy.sourceId === id || copy.id === id) {
          this.copies.fail(
            copy.id,
            new HttpError(410, '复制来源或目标对话已删除。', undefined, problem('INVALID_REQUEST')),
          );
          this.ctx.storage.sql.exec(
            'INSERT OR IGNORE INTO conversation_deletions VALUES (?, ?, 0)',
            copy.id,
            deletion.deletedAt,
          );
          this.attachments.removeConversation(copy.id);
          this.searchIndex.remove(copy.id);
        }
      this.searchIndex.remove(id);
      this.imports.fail(
        id,
        new HttpError(410, '恢复目标对话已删除。', undefined, problem('INVALID_REQUEST')),
      );
      this.attachments.removeConversation(id);
      await this.ctx.storage.setAlarm(Date.now() + 1000);
      return deletion;
    });
    this.publishIndex();
    return result;
  }
  completeDelete(id: string) {
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec('DELETE FROM conversations WHERE id = ?', id);
      this.ctx.storage.sql.exec('DELETE FROM conversation_metadata WHERE id = ?', id);
      this.ctx.storage.sql.exec('DELETE FROM conversation_activity WHERE id = ?', id);
      this.ctx.storage.sql.exec('DELETE FROM conversation_titles WHERE id = ?', id);
      this.ctx.storage.sql.exec('DELETE FROM title_reservations WHERE conversationId = ?', id);
      this.ctx.storage.sql.exec('UPDATE conversation_deletions SET completed = 1 WHERE id = ?', id);
    });
    this.publishIndex();
  }
  async alarm() {
    await this.accounting.deliver();
    await this.notifications.flush();
    for (const job of this.imports.pending())
      if (
        job.status === 'uploading' &&
        this.imports.files(job.id).some((file) => this.interruptedImportFiles.has(file.id))
      ) {
        this.imports.fail(
          job.id,
          new HttpError(
            409,
            '恢复文件写入因实例中断而停止，请重新导入。',
            undefined,
            problem('INVALID_REQUEST'),
          ),
        );
        await this.beginDelete(job.id);
      }
    for (const job of this.imports.pending())
      if (
        job.lease <= Date.now() ||
        (job.status !== 'uploading' && !this.imports.active.has(job.id))
      ) {
        this.imports.fail(
          job.id,
          new HttpError(
            job.lease <= Date.now() ? 408 : 409,
            job.lease <= Date.now()
              ? '恢复超过等待期限，请重新导入。'
              : '恢复因实例中断而停止，请重新导入。',
            undefined,
            problem('INVALID_REQUEST'),
          ),
        );
        await this.beginDelete(job.id);
      }
    for (const copy of this.copies.pending())
      if (!this.copies.active.has(copy.id) || copy.lease <= Date.now()) {
        this.copies.fail(
          copy.id,
          new HttpError(
            copy.lease <= Date.now() ? 408 : 409,
            copy.lease <= Date.now()
              ? '复制超过 10 分钟，请重新尝试。'
              : '复制因实例中断而停止，请重新尝试。',
            undefined,
            problem('INVALID_REQUEST'),
          ),
        );
        await this.beginDelete(copy.id);
      }
    await this.attachments.cleanup((conversationId, id) =>
      this.env.CONVERSATIONS.getByName(conversationId).usesAttachment(id),
    );
    await this.mcpAttachments().cleanup();
    this.mcpOAuth().cleanup();
    await this.imports.cleanup();
    const pending = this.ctx.storage.sql
      .exec<Deletion>('SELECT * FROM conversation_deletions WHERE completed = 0 LIMIT 16')
      .toArray();
    let failed = false;
    for (const deletion of pending) {
      try {
        await this.env.CONVERSATIONS.getByName(deletion.id).deleteConversation(deletion.deletedAt);
        this.completeDelete(deletion.id);
      } catch {
        failed = true;
        console.warn('EverChat deletion cleanup will retry');
      }
    }
    const job = this.ctx.storage.sql
      .exec<{ conversationId: string; after: number; attempts: number }>(
        'SELECT conversationId, after, attempts FROM search_backfill WHERE done = 0 AND nextAt <= ? ORDER BY nextAt, conversationId LIMIT 1',
        Date.now(),
      )
      .toArray()[0];
    if (job) {
      try {
        const page = await this.env.CONVERSATIONS.getByName(job.conversationId).searchDocumentPage(
          job.after,
        );
        // Deletion may interleave while reading another object.
        if (this.get(job.conversationId)) {
          this.applySearchDocuments(job.conversationId, page.documents);
          this.ctx.storage.sql.exec(
            'UPDATE search_backfill SET after = ?, done = ?, attempts = 0, nextAt = 0 WHERE conversationId = ?',
            page.after,
            Number(page.done),
            job.conversationId,
          );
        }
      } catch {
        this.ctx.storage.sql.exec(
          'UPDATE search_backfill SET attempts = attempts + 1, nextAt = ? WHERE conversationId = ?',
          Date.now() + searchRetryDelay(job.attempts + 1),
          job.conversationId,
        );
        console.warn('EverChat copy/import indexing will retry');
      }
    }
    await this.ctx.storage.transaction(async () => {
      const deletion = this.ctx.storage.sql
        .exec('SELECT id FROM conversation_deletions WHERE completed = 0 LIMIT 1')
        .toArray().length;
      const indexing = this.ctx.storage.sql
        .exec<{ nextAt: number }>(
          'SELECT MIN(nextAt) AS nextAt FROM search_backfill WHERE done = 0 HAVING COUNT(*) > 0',
        )
        .toArray()[0];
      const cleanup = this.nextAttachmentCleanup();
      const next = Math.min(
        deletion ? Date.now() + (failed ? 30_000 : 1000) : Infinity,
        indexing ? Math.max(Date.now() + 1000, indexing.nextAt) : Infinity,
        cleanup === undefined ? Infinity : Math.max(Date.now() + 1000, cleanup),
        Math.max(Date.now() + 1000, this.mcpOAuth().nextCleanup()),
        this.copies.nextMaintenance(),
        this.nextImportMaintenance(),
        this.notifications.nextAlarm(),
      );
      if (Number.isFinite(next)) await this.ctx.storage.setAlarm(next);
      else await this.ctx.storage.deleteAlarm();
    });
    this.publishIndex();
  }
  async duplicate(
    sourceId: string,
    id: string,
    messageId?: string,
    viewHeadId?: string,
  ): Promise<CopyResult> {
    try {
      const existing = this.copies.get(id);
      if (existing) {
        if (
          existing.sourceId !== sourceId ||
          existing.messageId !== (messageId ?? null) ||
          existing.viewHeadId !== (viewHeadId ?? null)
        )
          throw new HttpError(
            409,
            '此复制请求已用于其他来源。',
            undefined,
            problem('INVALID_REQUEST'),
          );
        if (existing.status === 'completed') {
          if (!this.get(id))
            throw new HttpError(410, '这个副本已删除。', undefined, problem('INVALID_REQUEST'));
          return { id, viewHeadId: existing.copiedHeadId };
        }
        if (existing.status === 'failed')
          throw new HttpError(
            existing.errorStatus ?? 409,
            existing.error ?? '复制已停止，请重新尝试。',
            undefined,
            problem('INVALID_REQUEST'),
          );
        const active = this.copies.active.get(id);
        if (active) return await active;
        this.copies.fail(
          id,
          new HttpError(
            409,
            '复制因实例中断而停止，请重新尝试。',
            undefined,
            problem('INVALID_REQUEST'),
          ),
        );
        await this.beginDelete(id);
        throw new HttpError(
          409,
          '复制因实例中断而停止，请重新尝试。',
          undefined,
          problem('INVALID_REQUEST'),
        );
      }
      const source = this.get(sourceId);
      if (!source)
        throw new HttpError(
          this.deletedAt(sourceId) ? 410 : 404,
          '找不到复制来源对话。',
          undefined,
          problem('NOT_FOUND'),
        );
      if (this.internalConversation(id) || this.deletedAt(id))
        throw new HttpError(
          409,
          '目标对话 ID 已被使用。',
          undefined,
          problem('CONVERSATION_ID_CONFLICT'),
        );
      this.ctx.storage.transactionSync(() => {
        this.copies.begin(id, sourceId, messageId, viewHeadId);
        const now = Date.now();
        this.ctx.storage.sql.exec(
          'INSERT INTO conversations VALUES (?, ?, ?, ?)',
          id,
          `${source.title} 副本`.slice(0, 80),
          now,
          now,
        );
      });
      const promise = this.performCopy(source, id, messageId, viewHeadId).finally(async () => {
        this.copies.active.delete(id);
        await this.scheduleMaintenance();
      });
      this.copies.active.set(id, promise);
      this.ctx.waitUntil(promise);
      return await promise;
    } catch (error) {
      return {
        issue: issueOf(error),
        error: error instanceof HttpError ? error.message : '复制暂时无法完成，请重新尝试。',
        status: error instanceof HttpError ? error.status : 503,
      };
    }
  }
  private async performCopy(
    source: ConversationInfo,
    id: string,
    messageId?: string,
    viewHeadId?: string,
  ): Promise<CopyResult> {
    const check = () => {
      this.copies.requireActive(id);
      if (!this.get(source.id) || !this.internalConversation(id))
        throw new HttpError(
          410,
          '复制来源或目标对话已删除。',
          undefined,
          problem('INVALID_REQUEST'),
        );
    };
    try {
      await this.ctx.storage.sync();
      await this.scheduleMaintenance();
      check();
      const response = await this.env.CONVERSATIONS.getByName(source.id).copySourceResponse(
        messageId,
      );
      check();
      if (!response.ok) {
        const failure = (await response.json()) as { error: string };
        throw new HttpError(response.status, failure.error, undefined, problem('INVALID_REQUEST'));
      }
      const saved = (await response.json()) as {
        messages: BackupMessage[];
        settings: ConversationSettings;
      };
      check();
      const requestedHead = messageId ?? viewHeadId;
      const headPosition = requestedHead
        ? saved.messages.findIndex((message) => message.id === requestedHead && !message.summary)
        : -1;
      if (requestedHead && headPosition < 0)
        throw new HttpError(404, '找不到待复制的显示分支。', undefined, problem('NOT_FOUND'));
      const images = saved.messages.flatMap(messageImages),
        files = saved.messages.flatMap(messageFiles),
        artifacts = saved.messages.flatMap(messageArtifacts);
      if (images.length || files.length || artifacts.length) {
        await this.attachments.pinAttachments(source.id, images, files, artifacts);
        check();
      }
      const required = new Set(
        saved.messages.flatMap(messageAttachments).map((file) => file.attachmentId),
      );
      const originals =
        this.env.ATTACHMENTS || this.attachments.hasSaved(source.id)
          ? this.attachments
              .list(source.id)
              .filter((file) => file.status === 'ready' && (!messageId || required.has(file.id)))
          : [];
      if ([...required].some((fileId) => !originals.some((file) => file.id === fileId)))
        throw new HttpError(409, '待复制附件不完整。', undefined, problem('INVALID_REQUEST'));
      const mapped = new Map<string, string>();
      for (const file of originals) {
        check();
        const cloneId = crypto.randomUUID();
        await this.attachments.clone(source.id, id, file.id, cloneId);
        check();
        mapped.set(file.id, cloneId);
      }
      const messages = saved.messages.map((message) => ({
        ...message,
        ...(message.inputEvidence
          ? { inputEvidence: remapInputAttachments(message.inputEvidence, mapped) }
          : {}),
        parts: message.parts.map((part) =>
          'attachmentId' in part ? { ...part, attachmentId: mapped.get(part.attachmentId)! } : part,
        ),
      }));
      const copiedImages = messages.flatMap(messageImages),
        copiedFiles = messages.flatMap(messageFiles),
        copiedArtifacts = messages.flatMap(messageArtifacts);
      await this.attachments.documents.restoreInputEvidence(
        id,
        messages.map((m) => m.inputEvidence),
      );
      check();
      if (copiedImages.length || copiedFiles.length || copiedArtifacts.length) {
        await this.attachments.pinAttachments(id, copiedImages, copiedFiles, copiedArtifacts);
        check();
      }
      const payload = JSON.stringify({
        id: source.id,
        title: source.title,
        createdAt: source.createdAt,
        updatedAt: source.updatedAt,
        messages,
        settings: saved.settings,
      });
      if (new TextEncoder().encode(payload).byteLength > MAX_BACKUP_BYTES)
        throw new HttpError(
          413,
          '复制资料超过单次 JSON 解析的内存保护大小。',
          undefined,
          problem('REQUEST_TOO_LARGE'),
        );
      const restored = await this.env.CONVERSATIONS.getByName(id).restoreResponse(
        id,
        new Response(payload).body!,
      );
      check();
      if (!restored.ok) {
        const failure = (await restored.json()) as { error: string };
        throw new HttpError(restored.status, failure.error, undefined, problem('INVALID_REQUEST'));
      }
      const copiedSnapshot = (await restored.json()) as Snapshot;
      const copiedHeadId =
        headPosition >= 0 ? (copiedSnapshot.messages[headPosition]?.id ?? null) : null;
      this.ctx.storage.transactionSync(() => {
        check();
        this.copies.complete(id, copiedHeadId);
        this.touch(id);
        this.ctx.storage.sql.exec(
          'INSERT OR IGNORE INTO search_backfill(conversationId) VALUES (?)',
          id,
        );
      });
      await this.ctx.storage.sync();
      return { id, viewHeadId: copiedHeadId };
    } catch (error) {
      const stopped = this.copies.get(id);
      const failure =
        stopped?.status === 'failed'
          ? new HttpError(
              stopped.errorStatus ?? 409,
              stopped.error ?? '复制已停止。',
              undefined,
              problem('INVALID_REQUEST'),
            )
          : error instanceof HttpError
            ? error
            : new HttpError(
                503,
                '复制暂时无法完成，请重新尝试。',
                undefined,
                problem('INVALID_REQUEST'),
              );
      this.copies.fail(id, failure);
      await this.beginDelete(id);
      return { issue: failure.issue, error: failure.message, status: failure.status };
    }
  }
  copyStopped(id: string) {
    return this.copies.get(id)?.status === 'failed';
  }
  async archiveManifestResponse(id: string, textOnly = false) {
    try {
      const conversation = this.get(id);
      if (!conversation)
        throw new HttpError(404, '找不到这个对话。', undefined, problem('NOT_FOUND'));
      const source = await this.env.CONVERSATIONS.getByName(id).copySourceResponse();
      if (!source.ok) return source;
      const saved = (await source.json()) as {
        messages: BackupMessage[];
        settings: ConversationSettings;
      };
      if (!this.get(id))
        throw new HttpError(410, '对话已删除。', undefined, problem('CONVERSATION_DELETED'));
      const files =
        this.env.ATTACHMENTS || this.attachments.hasSaved(id)
          ? this.attachments.archiveFiles(id)
          : [];
      const manifest = validateArchiveManifest({
        format: ARCHIVE_FORMAT,
        version: ARCHIVE_VERSION,
        backup: {
          format: BACKUP_FORMAT,
          version: BACKUP_VERSION,
          exportedAt: Date.now(),
          conversation: { ...conversation, messages: saved.messages, settings: saved.settings },
          settings: this.backupSettings(),
        },
        files,
      });
      if (textOnly && files.length)
        throw new HttpError(
          409,
          '此对话包含文件，请下载 ZIP 备份。',
          undefined,
          problem('INVALID_REQUEST'),
        );
      const response = json(textOnly ? manifest.backup : manifest);
      if (new TextEncoder().encode(JSON.stringify(manifest)).byteLength > MAX_BACKUP_BYTES)
        throw new HttpError(
          413,
          '备份清单超过单次 JSON 解析的内存保护大小。',
          undefined,
          problem('REQUEST_TOO_LARGE'),
        );
      return response;
    } catch (error) {
      return json(
        {
          issue: issueOf(error),
          error: error instanceof Error ? error.message : '备份清单无法读取。',
        },
        error instanceof HttpError ? error.status : 409,
      );
    }
  }
  async beginImport(id: string, body: ReadableStream<Uint8Array>): Promise<ImportResult> {
    try {
      return await this.restorer.beginImport(id, body);
    } finally {
      this.publishIndex();
    }
  }
  importStatus(id: string) {
    return this.restorer.importStatus(id);
  }
  importStopped(id: string) {
    return this.restorer.importStopped(id);
  }
  async uploadImportFile(
    id: string,
    sourceId: string,
    body: ReadableStream<Uint8Array>,
    extracted: boolean,
  ) {
    return this.restorer.uploadImportFile(id, sourceId, body, extracted);
  }
  async finishImport(id: string): Promise<ImportResult> {
    return this.restorer.finishImport(id);
  }
  async cancelImport(id: string) {
    return this.restorer.cancelImport(id);
  }
  titleTarget(id: string) {
    if (!this.get(id)) return null;
    const row = this.ctx.storage.sql
      .exec<{ version: number }>('SELECT version FROM conversation_titles WHERE id=?', id)
      .toArray()[0];
    return { version: row?.version ?? 1, config: this.providers.titleConfig() };
  }
  titleConfig(automatic = false) {
    return this.providers.titleConfig(automatic);
  }
  reserveTitle(id: string, taskId: string, automatic: boolean, expectedVersion = 0) {
    if (!this.get(id)) return { rejected: '对话已删除' };
    const result = this.ctx.storage.transactionSync(() =>
      this.titles.reserve(id, taskId, automatic, expectedVersion),
    );
    this.publishIndex();
    return result;
  }
  startTitle(id: string, taskId: string, version: number) {
    if (!this.get(id)) return false;
    const result = this.ctx.storage.transactionSync(() => this.titles.running(id, taskId, version));
    this.publishIndex();
    return result;
  }
  finishTitle(id: string, taskId: string, version: number, title: string | null, error?: string) {
    if (!this.get(id)) return false;
    const result = this.ctx.storage.transactionSync(() => {
      const changed = this.titles.finish(id, taskId, version, title, error);
      if (changed && title) this.searchIndex.changed();
      return changed;
    });
    this.publishIndex();
    return result;
  }
  providerConfig(selection?: ModelSelection, effort?: ReasoningEffort): ProviderConfig | null {
    return this.providers.providerConfig(selection, effort);
  }
  private mcpRequests() {
    return new McpRequests(
      this.ctx.storage,
      this.providers,
      () => this.promptPresets(),
      this.env,
      (id, title) => this.create(id, title, 'fallback'),
      (id) => Boolean(this.get(id)),
      () => this.webToolConfig(),
    );
  }
  private mcpKeys() {
    return new McpKeys(this.ctx.storage.sql.exec.bind(this.ctx.storage.sql));
  }
  private mcpOAuth() {
    return new McpOAuthStore(this.ctx.storage, this.env);
  }
  private mcpAttachments() {
    return new McpAttachments(
      this.ctx.storage,
      this.attachments,
      this.env.ATTACHMENTS,
      this.env.APP_ORIGIN ?? '',
      (id) => this.mcpPrincipalExists(id),
      (id) => Boolean(this.get(id)),
      (id) => this.create(id, '', 'fallback'),
      (principal, id) => this.mcpRequests().get(principal, id),
      () => this.attachmentUploadSigner(),
      (conversationId, id) => this.removeAttachment(conversationId, id),
    );
  }
  private nextAttachmentCleanup() {
    const next = Math.min(
      this.attachments.nextCleanup() ?? Infinity,
      this.mcpAttachments().nextCleanup() ?? Infinity,
    );
    return Number.isFinite(next) ? next : undefined;
  }
  private async mcpFileAction<T>(
    principal: string,
    action: () => Promise<T>,
    schedule = true,
  ): Promise<{ value: T } | { error: McpFailure }> {
    try {
      if (!this.mcpPrincipalExists(principal)) throw new McpError(mcpRevoked(principal));
      const value = await action();
      if (!this.mcpPrincipalExists(principal)) throw new McpError(mcpRevoked(principal));
      return { value };
    } catch (e) {
      return { error: mcpAttachmentFailure(e) };
    } finally {
      if (schedule) await this.scheduleMaintenance();
    }
  }
  mcpFilesPrepare(principal: string, input: AttachmentsPrepareArguments) {
    return this.mcpFileAction(principal, () => this.mcpAttachments().prepare(principal, input));
  }
  mcpFilesPut(principal: string, input: AttachmentsPutArguments) {
    return this.mcpFileAction(principal, () => this.mcpAttachments().put(principal, input));
  }
  mcpFilesGet(principal: string, input: AttachmentsGetArguments) {
    return this.mcpFileAction(
      principal,
      () => this.mcpAttachments().get(principal, input),
      input.view === 'uploads',
    );
  }
  mcpFilesDelete(principal: string, refs: string[]) {
    return this.mcpFileAction(principal, () => this.mcpAttachments().delete(principal, refs));
  }
  async mcpFileResponse(principal: string, ref: string, head: boolean) {
    const result = await this.mcpFileAction(
      principal,
      () => this.mcpAttachments().response(principal, ref, head),
      false,
    );
    return 'error' in result
      ? json(
          { error: result.error },
          result.error.httpStatus ?? (result.error.stage === 'authorization' ? 403 : 409),
        )
      : result.value;
  }
  mcpKeysList() {
    return this.mcpKeys().list();
  }
  mcpKeyCreate(name: string, readSystemPrompts = false) {
    return this.mcpKeys().create(name, readSystemPrompts);
  }
  mcpKeyRevoke(id: string) {
    this.mcpKeys().revoke(id);
    this.ctx.storage.sql.exec('DELETE FROM mcp_conversation_grants WHERE principal=?', id);
  }
  mcpKeyRename(id: string, name: string, readSystemPrompts?: boolean) {
    return this.mcpKeys().rename(id, name, readSystemPrompts);
  }
  mcpPrincipalPermissions(id: string) {
    if (id.startsWith(oauthPrincipalPrefix))
      return this.mcpPrincipalExists(id) ? { readSystemPrompts: false } : null;
    return this.mcpKeys().permissions(id);
  }
  mcpPrincipalExists(id: string) {
    return id.startsWith(oauthPrincipalPrefix)
      ? this.mcpOAuth().active(id.slice(oauthPrincipalPrefix.length))
      : this.mcpKeys().exists(id);
  }
  mcpAuthenticate(key: string) {
    return this.mcpKeys().authenticate(key);
  }
  mcpOAuthBegin(owner: AccessIdentity, request: McpAuthorizationRequest) {
    const pending = this.mcpOAuth().begin(owner, request);
    this.ctx.waitUntil(this.scheduleMaintenance());
    return pending;
  }
  mcpOAuthDecide(owner: AccessIdentity, id: string, proof: string, approve: boolean) {
    const decision = this.mcpOAuth().decide(owner, id, proof, approve);
    if (decision?.code) this.ctx.waitUntil(this.scheduleMaintenance());
    return decision;
  }
  mcpOAuthExchange(input: Parameters<McpOAuthStore['exchange']>[0]) {
    return this.mcpOAuth().exchange(input);
  }
  mcpOAuthRefresh(input: Parameters<McpOAuthStore['refresh']>[0]) {
    return this.mcpOAuth().refresh(input);
  }
  mcpOAuthAuthenticate(token: string) {
    return this.mcpOAuth().authenticate(token);
  }
  mcpOAuthList(owner: AccessIdentity) {
    return this.mcpOAuth().list(owner);
  }
  mcpOAuthRevoke(owner: AccessIdentity, id: string) {
    this.mcpOAuth().revoke(owner, id);
  }
  private mcpAction<T>(action: () => T): { value: T } | { error: McpFailure } {
    try {
      return { value: action() };
    } catch (error) {
      if (error instanceof McpError) return { error: error.detail };
      throw error;
    }
  }
  mcpCatalog(input: Parameters<ReturnType<Library['mcpRequests']>['catalog']>[0] = {}) {
    return this.mcpAction(() => this.mcpRequests().catalog(input));
  }
  private mcpContinuationTarget(principal: string, continuation: string): ChatTarget {
    const [conversationId, requestId, assistantId] = decodeRef('continue1', continuation, 3);
    const parent = this.mcpRequests().get(principal, requestId);
    if (
      !parent ||
      parent.conversationId !== conversationId ||
      parent.submission?.assistantId !== assistantId ||
      !this.get(conversationId)
    )
      fail(
        'PARENT_UNAVAILABLE',
        'This continuation is unavailable to the authenticated principal.',
        'authorization',
      );
    return { conversationId, parentId: assistantId, parent, continuation };
  }
  private async mcpConversationTarget(
    principal: string,
    conversationRef: string,
    branch?: 'latest_completed',
  ): Promise<ChatTarget> {
    const [conversationId] = decodeRef('conversation1', conversationRef, 1);
    if (!this.mcpConversationAllowed(principal, conversationId))
      fail(
        'CONVERSATION_UNAVAILABLE',
        'This conversation is not authorized for this API key.',
        'authorization',
      );
    const result = await this.env.CONVERSATIONS.getByName(conversationId).mcpContinueTarget(branch);
    if (!result)
      fail('CONVERSATION_UNAVAILABLE', 'This conversation was deleted.', 'authorization');
    if ('error' in result || !('value' in result))
      throw new McpError(
        result.error ?? {
          code: 'CONVERSATION_UNAVAILABLE',
          message: 'This conversation cannot be continued.',
          stage: 'retrieval',
          retryable: false,
        },
      );
    if (!this.mcpConversationAllowed(principal, conversationId))
      fail(
        'CONVERSATION_UNAVAILABLE',
        'This conversation is not authorized for this API key.',
        'authorization',
      );
    const parent = this.mcpRequests().findByAssistant(
      principal,
      conversationId,
      result.value.parentId,
    );
    return {
      conversationId,
      parentId: result.value.parentId,
      parent,
      continuation: null,
      ...(parent ? {} : { modelId: result.value.modelId, providerId: result.value.providerId }),
    };
  }
  private createMcpTarget(
    principal: string,
    prompt: string,
    conversationId: string = crypto.randomUUID(),
  ): ChatTarget {
    const created = this.create(conversationId, prompt.trim().slice(0, 80), 'fallback');
    if (created && typeof created === 'object' && 'error' in created)
      fail(
        'CONVERSATION_UNAVAILABLE',
        'Unable to create a conversation. Check workspace capacity.',
      );
    this.ctx.storage.sql.exec(
      'INSERT OR IGNORE INTO mcp_conversation_grants VALUES (?,?,?)',
      principal,
      conversationId,
      Date.now(),
    );
    return { conversationId, parentId: null, continuation: null };
  }
  async mcpPrepare(principal: string, input: ChatArguments) {
    return this.mcpFileAction(
      principal,
      async () => {
        const previous = this.mcpRequests().replay(principal, input);
        if (previous) return previous;
        let target: ChatTarget | undefined;
        if (input.continuation) target = this.mcpContinuationTarget(principal, input.continuation);
        else if (input.conversationRef)
          target = await this.mcpConversationTarget(principal, input.conversationRef, input.branch);
        let files: ResolvedAttachments | undefined;
        if (input.documents?.length) {
          if (!target)
            target = this.createMcpTarget(
              principal,
              input.prompt,
              derivedUuid(`inline-conversation:${input.requestId}`),
            );
          const inline = await this.mcpAttachments().putInline(principal, input, target);
          files = await this.mcpAttachments().resolve(
            principal,
            {
              requestId: input.requestId,
              continuation: input.continuation,
              uploadRef: inline!.uploadRef,
              attachments: inline!.selections,
            },
            target,
          );
        } else if (input.uploadRef || input.attachments?.length) {
          files = await this.mcpAttachments().resolve(principal, input, target);
          if (!target)
            target = {
              conversationId: files!.conversationId,
              parentId: files!.parentId,
              continuation: input.continuation ?? null,
            };
        }
        const discussionPrompt = await new McpDiscussion(
          (id) => this.mcpConversationAllowed(principal, id),
          async (id, messageId, citation, target) => {
            const result = await this.env.CONVERSATIONS.getByName(id).mcpDiscussionSource(
              messageId,
              citation,
              target,
            );
            if (!result)
              throw new McpError({
                code: 'DISCUSSION_SOURCE_UNAVAILABLE',
                message: 'Source conversation was deleted.',
                stage: 'retrieval',
                retryable: false,
              });
            if ('error' in result) throw new McpError(result.error);
            return result.value;
          },
          (ref) => this.mcpAttachments().discussionFile(principal, ref),
        ).prepare(input);
        const permissions = this.mcpPrincipalPermissions(principal);
        if (!permissions) throw new McpError(mcpRevoked(principal));
        return this.ctx.storage.transactionSync(() => {
          this.mcpAttachments().bind(principal, input);
          return this.mcpRequests().prepare(
            principal,
            input,
            files,
            discussionPrompt,
            permissions.readSystemPrompts,
            target,
          );
        });
      },
      Boolean(input.uploadRef || input.attachments?.length || input.documents?.length),
    );
  }
  mcpRequest(principal: string, requestId: string) {
    if (!this.mcpPrincipalExists(principal)) return null;
    const record = this.mcpRequests().get(principal, requestId);
    return record && this.get(record.conversationId) ? record : null;
  }
  mcpConversationAllowed(principal: string, conversationId: string) {
    return (
      this.mcpPrincipalExists(principal) &&
      Boolean(this.get(conversationId)) &&
      this.ctx.storage.sql
        .exec(
          'SELECT 1 FROM mcp_conversation_grants WHERE principal=? AND conversationId=?',
          principal,
          conversationId,
        )
        .toArray().length > 0
    );
  }
  mcpConversations(
    principal: string,
    options: {
      query?: string;
      limit?: number;
      after?: { updatedAt: number; id: string };
    } = {},
  ) {
    if (!this.mcpPrincipalExists(principal)) return [];
    const query = options.query?.trim().toLowerCase() ?? '';
    const limit = Math.min(Math.max(options.limit ?? 16, 1), 50);
    const conditions = [
      'g.principal=?',
      'NOT EXISTS (SELECT 1 FROM conversation_deletions WHERE id=c.id)',
    ];
    const params: SqlStorageValue[] = [principal];
    if (query) {
      conditions.push('instr(lower(c.title), ?) > 0');
      params.push(query);
    }
    if (options.after) {
      conditions.push('(c.updatedAt < ? OR (c.updatedAt = ? AND c.id < ?))');
      params.push(options.after.updatedAt, options.after.updatedAt, options.after.id);
    }
    params.push(limit + 1);
    return this.ctx.storage.sql
      .exec<{ id: string; title: string; createdAt: number; updatedAt: number }>(
        `SELECT c.id,c.title,c.createdAt,c.updatedAt FROM conversations AS c
         JOIN mcp_conversation_grants AS g ON g.conversationId=c.id
         WHERE ${conditions.join(' AND ')}
         ORDER BY c.updatedAt DESC, c.id DESC LIMIT ?`,
        ...params,
      )
      .toArray();
  }
  mcpFinish(
    principal: string,
    requestId: string,
    outcome: NonNullable<McpRecord['submission']> | McpFailure,
  ) {
    return this.mcpAction(() => this.mcpRequests().finish(principal, requestId, outcome));
  }
  providerSettings(): ProviderSettings {
    return this.providers.providerSettings();
  }
  webToolSettings() {
    return this.webTools.settings();
  }
  webToolConfig() {
    return this.webTools.config();
  }
  webToolKey() {
    return this.webTools.key();
  }
  saveWebToolSettings(value: unknown) {
    return this.ctx.storage.transactionSync(() => this.webTools.save(value));
  }
  async claimWebToolRequest(id: string, acceptedLimit: number) {
    const result = this.ctx.storage.transactionSync(() => this.webTools.claim(id, acceptedLimit));
    await this.ctx.storage.sync();
    return result;
  }
  providerSettingsResponse() {
    return this.providers.providerSettingsResponse();
  }
  async saveProviderSettingsResponse(body: ReadableStream<Uint8Array>) {
    return this.providers.saveProviderSettingsResponse(body);
  }
  sessionResponse(identity: AccessIdentity, logoutUrl: string) {
    return json({
      ...this.providers.sessionSettings(),
      authenticated: true,
      logoutUrl,
      identity,
    });
  }
  private async attachmentAction<T>(
    action: () => T | Promise<T>,
  ): Promise<{ value: T } | { error: string; issue?: ErrorIssue; status: number }> {
    try {
      return { value: await action() };
    } catch (error) {
      return {
        issue: issueOf(error),
        error: error instanceof HttpError ? error.message : '附件存储暂时不可用，请稍后重试。',
        status: error instanceof HttpError ? error.status : 503,
      };
    }
  }
  listAttachments(conversationId: string) {
    return this.attachmentAction(() => this.attachments.list(conversationId));
  }
  imageReferences(conversationId: string, ids: string[]) {
    return this.attachmentAction(async () => {
      for (const id of ids) await this.attachments.receive(conversationId, id);
      return this.attachments.images(conversationId, ids);
    });
  }
  pinAttachments(conversationId: string, images: ImagePart[], files: DocumentPart[]) {
    return this.attachmentAction(() =>
      this.attachments.pinAttachments(conversationId, images, files),
    );
  }
  documentReferences(
    conversationId: string,
    ids: string[],
    selections?: Record<string, DocumentRange[]>,
  ) {
    return this.attachmentAction(async () => {
      for (const id of ids) await this.attachments.receive(conversationId, id);
      return this.attachments.documents.references(conversationId, ids, selections);
    });
  }
  async parseDocumentBody(
    conversationId: string,
    id: string,
    body: ReadableStream<Uint8Array>,
    format: string,
  ) {
    const action = this.attachmentAction(async () => {
      await this.attachments.receive(conversationId, id);
      const raw =
        format === 'json'
          ? await readJsonStream(
              body,
              MAX_PDF_TEXT_BYTES + MAX_SQL_PAYLOAD_BYTES,
              'PDF 提取结果超过附件容量，请使用全文流上传。',
            )
          : await readPdfUpload(body);
      const parsed = v.safeParse(pdfExtractionSchema, raw);
      if (!parsed.success)
        throw new HttpError(400, 'PDF 提取结果无效。', undefined, problem('INVALID_REQUEST'));
      const input = parsed.output;
      return this.attachments.documents.parse(conversationId, id, input);
    });
    await this.scheduleMaintenance();
    try {
      const result = await action;
      return 'error' in result
        ? json({ error: result.error, issue: result.issue }, result.status)
        : json(result.value);
    } finally {
      await this.scheduleMaintenance();
    }
  }
  async selectDocument(conversationId: string, id: string, ranges: DocumentRange[]) {
    return this.attachmentAction(() =>
      this.attachments.documents.select(conversationId, id, ranges),
    );
  }
  async documentResponse(
    conversationId: string,
    id: string,
    ranges?: DocumentRange[],
    captureInput = false,
  ) {
    const result = await this.attachmentAction(() =>
      this.attachments.documents.response(conversationId, id, ranges, captureInput),
    );
    return 'error' in result
      ? json({ error: result.error, issue: result.issue }, result.status)
      : result.value;
  }
  documentInputPage(
    conversationId: string,
    id: string,
    snapshot: import('../../shared/attachments/documents').DocumentInputSnapshot,
    offset: number,
  ) {
    return this.attachments.documents.inputSnapshots.page(conversationId, id, snapshot, offset);
  }
  async parseDocument(conversationId: string, id: string, input?: PDFExtraction) {
    const action = this.attachmentAction(async () => {
      await this.attachments.receive(conversationId, id);
      return this.attachments.documents.parse(conversationId, id, input);
    });
    await this.scheduleMaintenance();
    try {
      return await action;
    } finally {
      await this.scheduleMaintenance();
    }
  }
  documentContentResponse(conversationId: string, id: string) {
    return this.attachments.documents.contentResponse(conversationId, id);
  }
  documentPreviewPage(conversationId: string, id: string, offset: number) {
    return this.attachments.documents.previewPage(conversationId, id, offset);
  }
  documentToolSource(conversationId: string, file: DocumentPart) {
    return this.attachments.documents.toolSource(conversationId, file);
  }
  documentText(conversationId: string, id: string) {
    return this.attachmentAction(() => this.attachments.documents.read(conversationId, id));
  }
  protected attachmentUploadSigner() {
    return r2UploadSigner(this.env);
  }
  async prepareAttachmentUploads(conversationId: string, inputs: AttachmentInput[]) {
    try {
      return await this.attachmentAction(() =>
        this.attachments.prepareUploads(conversationId, inputs, this.attachmentUploadSigner()),
      );
    } finally {
      await this.scheduleMaintenance();
    }
  }
  async receiveAttachment(conversationId: string, id: string) {
    try {
      return await this.attachmentAction(() => this.attachments.receive(conversationId, id));
    } finally {
      await this.scheduleMaintenance();
    }
  }
  async attachmentResponse(conversationId: string, id: string, head: boolean) {
    const result = await this.attachmentAction(() =>
      this.attachments.response(conversationId, id, head),
    );
    return 'error' in result
      ? json({ error: result.error, issue: result.issue }, result.status)
      : result.value;
  }
  async saveProviderArtifact(
    conversationId: string,
    name: string,
    mediaType: ToolArtifact['mediaType'],
    bytes: Uint8Array<ArrayBuffer>,
    preview: boolean,
  ) {
    try {
      return await this.attachmentAction(() =>
        this.attachments.saveToolArtifact(conversationId, name, mediaType, bytes, preview),
      );
    } finally {
      await this.scheduleMaintenance();
    }
  }
  async removeAttachment(conversationId: string, id: string) {
    const result = await this.attachmentAction(async () => {
      const usage = this.attachments.usage(id);
      if (usage && (await this.env.CONVERSATIONS.getByName(conversationId).usesAttachment(id)))
        throw new HttpError(
          409,
          '文件仍被消息或生成任务使用，请先删除相关消息。',
          undefined,
          problem('ATTACHMENT_IN_USE'),
        );
      this.attachments.remove(conversationId, id, usage);
    });
    await this.scheduleMaintenance();
    return result;
  }
  promptPresets() {
    return [
      {
        id: DEFAULT_PROMPT_PRESET_ID,
        name: DEFAULT_PROMPT_PRESET_NAME,
        systemPrompt: this.providers.defaultSystemPrompt(),
        updatedAt: 0,
      },
      ...this.presets.list(),
    ];
  }
  savePromptPreset(id: string, input: PromptPresetInput) {
    try {
      if (id === DEFAULT_PROMPT_PRESET_ID) {
        if (input.name !== DEFAULT_PROMPT_PRESET_NAME)
          return {
            error: '默认预设不能重命名。',
            issue: problem('DEFAULT_PRESET_IMMUTABLE'),
            status: 400,
          };
        const result = this.providers.saveProviderSettings({
          ...this.providers.providerSettingsData(),
          systemPrompt: input.systemPrompt,
        });
        if ('error' in result)
          return { error: result.error, issue: result.issue, status: result.status ?? 400 };
        return {
          id,
          name: DEFAULT_PROMPT_PRESET_NAME,
          systemPrompt: result.settings.systemPrompt,
          updatedAt: 0,
        };
      }
      return this.presets.save(id, input);
    } catch (error) {
      if (error instanceof PromptPresetError)
        return { issue: issueOf(error), error: error.message, status: error.status };
      throw error;
    }
  }
  deletePromptPreset(id: string) {
    if (id === DEFAULT_PROMPT_PRESET_ID)
      return {
        error: '默认预设不能删除。',
        issue: problem('DEFAULT_PRESET_IMMUTABLE'),
        status: 400,
      };
    return this.presets.remove(id);
  }
  backupSettings(): BackupSettings {
    return this.providers.backupSettings();
  }
  providerForModelList(id: string, model?: string): ProviderModelConfig | null {
    return this.providers.providerForModelList(id, model);
  }
  providerModelsResponse(id: string) {
    return this.providers.providerModelsResponse(id);
  }
  saveProviderSettings(
    input: ProviderSettingsInput,
    importedPresets?: PromptPreset[],
    options: { restoreModelMetadata?: boolean; preserveKeysAcrossConnections?: boolean } = {},
  ): { settings: ProviderSettings } | { error: string; issue?: ErrorIssue; status?: number } {
    return this.providers.saveProviderSettings(input, importedPresets, options);
  }
}
