import type { BackupMessage, ConversationBackup } from '../../shared/backup/backup';
import { MAX_SQL_PAYLOAD_BYTES } from '../../shared/conversation/limits';
import { DEFAULT_CONVERSATION_SETTINGS } from '../../shared/conversation/settings';
import type { ConversationSettings, Message } from '../../shared/conversation/types';
import type { ErrorIssue } from '../../shared/errors/descriptor';
import { problem } from '../../shared/errors/descriptor';
import { payloadBytes } from '../../shared/streaming/batches';
import type { InputEvidenceBackup } from '../../shared/streaming/input-receipt';

export function planConversationRestore(backup: ConversationBackup):
  | {
      messages: Message[];
      settings: ConversationSettings;
      batches: Message[][];
      ids: Map<string, string>;
      evidence: { messageId: string; input: InputEvidenceBackup }[];
    }
  | { error: string; issue?: ErrorIssue; status: number } {
  const ids = new Map(backup.messages.map((message) => [message.id, crypto.randomUUID()]));
  const copiedGeneration = (source: BackupMessage) => {
    const generation = source.generation;
    if (!generation?.context?.summaryId) return generation;
    const { summaryId, ...context } = generation.context;
    return {
      ...generation,
      context: { ...context, ...(ids.has(summaryId) ? { summaryId: ids.get(summaryId)! } : {}) },
    };
  };
  const messages: Message[] = backup.messages.map((source) => ({
    id: ids.get(source.id)!,
    role: source.role,
    parts: source.deletedAt ? [] : source.parts,
    deletedAt: source.deletedAt,
    status: source.status,
    createdAt: source.createdAt,
    runId: null,
    parentId: source.parentId ? (ids.get(source.parentId) ?? null) : null,
    revisionOf: source.revisionOf ? (ids.get(source.revisionOf) ?? null) : null,
    error: source.error,
    providerId: source.providerId,
    model: source.model,
    modelName: source.modelName,
    ...(!source.deletedAt && source.continuation
      ? {
          continuation: {
            ...source.continuation,
            detached: true as const,
            sourceId: ids.get(source.continuation.sourceId) ?? source.continuation.sourceId,
            stages: source.continuation.stages.map((stage) => ({
              ...stage,
              id: ids.get(stage.id) ?? stage.id,
            })),
          },
        }
      : {}),
    ...(!source.deletedAt && source.role === 'assistant' && source.generation
      ? { generation: copiedGeneration(source) }
      : {}),
    ...(source.summary
      ? {
          summary: {
            ...source.summary,
            throughId: ids.get(source.summary.throughId)!,
            sourceIds: source.summary.sourceIds.map((id) => ids.get(id)!),
          },
        }
      : {}),
    ...(!source.deletedAt && source.tools ? { tools: source.tools } : {}),
    ...(source.appRefs?.length ? { appRefs: source.appRefs } : {}),
  }));
  const batches: Message[][] = [],
    settings = backup.settings ?? DEFAULT_CONVERSATION_SETTINGS;
  // Restore runs inside the DO over a native stream; batches bound SQLite event
  // rows, not RPC payloads. Leave 100 kB below the platform's 2 MB row limit.
  const overhead = payloadBytes(JSON.stringify(settings)) + 64;
  let batch: Message[] = [],
    bytes = overhead;
  for (const message of messages) {
    const size = payloadBytes(JSON.stringify(message)) + 1;
    if (size + overhead > MAX_SQL_PAYLOAD_BYTES)
      return { error: '单条恢复消息过大。', issue: problem('BACKUP_LIMIT'), status: 413 };
    if (batch.length && bytes + size > MAX_SQL_PAYLOAD_BYTES) {
      batches.push(batch);
      batch = [];
      bytes = overhead;
    }
    batch.push(message);
    bytes += size;
  }
  if (batch.length || !batches.length) batches.push(batch);
  const evidence = backup.messages.flatMap((message) =>
    !message.deletedAt && message.inputEvidence
      ? [{ messageId: ids.get(message.id)!, input: message.inputEvidence }]
      : [],
  );
  return { messages, settings, batches, ids, evidence };
}
