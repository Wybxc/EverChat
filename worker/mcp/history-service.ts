import type { Env } from '../http/env';
import {
  decodeRef,
  encodeRef,
  fail,
  McpError,
  type ConversationListArguments,
  type ConversationReadArguments,
} from './contracts';
import { markdownRecords, type HistoryPosition, type HistorySnapshot } from './history';

export class McpHistoryService {
  private readonly library;
  constructor(
    private readonly env: Env,
    private readonly principal: string,
  ) {
    this.library = env.LIBRARY.getByName('personal');
  }
  private async allowed(ref: string) {
    const [id] = decodeRef('conversation1', ref, 1);
    if (!(await this.library.mcpConversationAllowed(this.principal, id)))
      fail(
        'CONVERSATION_UNAVAILABLE',
        'This conversation is not authorized for this API key.',
        'authorization',
      );
    return id;
  }
  async list(input: ConversationListArguments = { limit: 16 }) {
    const query = input.query?.trim() ?? '',
      limit = input.limit ?? 16;
    let after: { updatedAt: number; id: string } | undefined;
    if (input.cursor) {
      const [principal, expectedQuery, at, id] = decodeRef('conversations2', input.cursor, 4);
      const updatedAt = Number(at);
      if (
        principal !== this.principal ||
        expectedQuery !== query ||
        !Number.isSafeInteger(updatedAt) ||
        updatedAt < 0
      )
        fail(
          'INVALID_CURSOR',
          'Invalid conversation cursor.',
          'retrieval',
          false,
          'Keep the same query when following a conversations_list cursor, or start again without cursor.',
        );
      after = { updatedAt, id };
    }
    const rows = await this.library.mcpConversations(this.principal, { query, limit, after }),
      page = rows.slice(0, limit),
      last = page.at(-1);
    return {
      conversations: page.map((row) => ({ ...row, ref: encodeRef('conversation1', [row.id]) })),
      hasMore: rows.length > limit,
      nextCursor:
        rows.length > limit && last
          ? encodeRef('conversations2', [this.principal, query, String(last.updatedAt), last.id])
          : null,
    };
  }
  async read(input: ConversationReadArguments, exportMode = false) {
    const id = await this.allowed(input.conversationRef),
      conversation = this.env.CONVERSATIONS.getByName(id);
    if (
      input.fromRound !== undefined &&
      input.toRound !== undefined &&
      input.toRound < input.fromRound
    )
      fail('INVALID_ARGUMENT', 'toRound must not precede fromRound.');
    const base = {
      conversationRef: input.conversationRef,
      headId: input.headId ?? null,
      revision: null,
      epoch: null,
      partial: false,
      heads: [],
      records: [],
      hasMore: false,
      nextCursor: null,
    };
    if (input.view === 'branches') {
      let after = 0;
      if (input.cursor) {
        const [conversationId, value] = decodeRef('branches1', input.cursor, 2);
        after = Number(value);
        if (conversationId !== id || !Number.isSafeInteger(after) || after < 0)
          fail('INVALID_CURSOR', 'Invalid branch cursor.', 'retrieval');
      }
      const page = await conversation.mcpBranches(after);
      if (!page) fail('CONVERSATION_UNAVAILABLE', 'This conversation was deleted.', 'retrieval');
      await this.allowed(input.conversationRef);
      return {
        ...base,
        heads: page.heads.map(({ ordinal: _, ...head }) => head),
        hasMore: page.hasMore,
        nextCursor: page.hasMore
          ? encodeRef('branches1', [id, String(page.heads.at(-1)!.ordinal)])
          : null,
      };
    }
    let headId = input.headId;
    if (!headId) {
      if (!input.branch)
        fail(
          'INVALID_ARGUMENT',
          'Specify headId or branch: "latest_completed".',
          'admission',
          false,
          'Use view=branches to discover a headId, or pass branch: "latest_completed".',
        );
      const resolved = await conversation.mcpResolveHead(input.branch);
      if (!resolved)
        fail('CONVERSATION_UNAVAILABLE', 'This conversation was deleted.', 'retrieval');
      if ('error' in resolved && resolved.error) throw new McpError(resolved.error);
      if (!('value' in resolved))
        fail('HEAD_NOT_FOUND', 'This branch head is unavailable.', 'retrieval');
      headId = resolved.value.headId;
    }
    const options = {
      includeReasoning: input.includeReasoning,
      includeTools: input.includeTools,
      includeActive: input.includeActive,
      fromRound: input.fromRound,
      toRound: input.toRound,
    };
    const signature = JSON.stringify(options);
    const maxBytes = input.maxOutputChars ?? (exportMode ? 65_536 : 24 * 1024);
    const budget = {
      maxBytes,
      maxRecords: exportMode ? 32 : 8,
      maxTextChars: exportMode ? Math.min(8192, maxBytes) : 2048,
    };
    let snapshot: HistorySnapshot | undefined, position: HistoryPosition | undefined;
    if (input.cursor) {
      const [conversationId, cursorHeadId, expected, seq, epoch, part] = decodeRef(
        'history1',
        input.cursor,
        6,
      );
      if (conversationId !== id || cursorHeadId !== headId || expected !== signature)
        fail(
          'INVALID_CURSOR',
          'Use this cursor with the same branch and read options.',
          'retrieval',
          false,
          'Start the read again without a cursor using the intended headId or branch.',
        );
      try {
        const value = JSON.parse(part) as HistoryPosition;
        if (
          !Number.isSafeInteger(Number(seq)) ||
          Number(seq) < 0 ||
          !Number.isSafeInteger(value.index) ||
          value.index < 0 ||
          !Number.isSafeInteger(value.offset) ||
          value.offset < 0 ||
          (value.item !== undefined && (!Number.isSafeInteger(value.item) || value.item < 0)) ||
          !['metadata', 'content', 'reasoning', 'attachments', 'summary', 'tools'].includes(
            value.section,
          )
        )
          throw new Error();
        snapshot = { seq: Number(seq), epoch };
        position = value;
      } catch {
        fail('INVALID_CURSOR', 'Invalid branch position.', 'retrieval');
      }
    }
    const result = await conversation.mcpHistory(id, headId, {
      ...options,
      ...budget,
      snapshot,
      position,
    });
    if (!result) fail('CONVERSATION_UNAVAILABLE', 'This conversation was deleted.', 'retrieval');
    if (result.error) throw new McpError(result.error);
    await this.allowed(input.conversationRef);
    const page = result.value;
    return {
      ...base,
      headId,
      revision: page.snapshot.seq,
      epoch: page.snapshot.epoch,
      partial: page.partial,
      records: page.records,
      hasMore: page.position !== null,
      nextCursor: page.position
        ? encodeRef('history1', [
            id,
            headId,
            signature,
            String(page.snapshot.seq),
            page.snapshot.epoch,
            JSON.stringify(page.position),
          ])
        : null,
    };
  }
  async export(input: ConversationReadArguments) {
    if (input.view !== 'branch')
      fail('INVALID_ARGUMENT', 'Markdown export requires a branch head or branch selection.');
    const page = await this.read(input, true);
    const headId = page.headId!;
    return {
      conversationRef: page.conversationRef,
      headId,
      revision: page.revision!,
      epoch: page.epoch!,
      partial: page.partial,
      format: 'markdown' as const,
      text:
        (!input.cursor
          ? `# EverChat discussion\n\n${JSON.stringify({ conversationRef: page.conversationRef, headId, revision: page.revision, epoch: page.epoch, partial: page.partial })}\n`
          : '') + markdownRecords(page.records),
      hasMore: page.hasMore,
      nextCursor: page.nextCursor,
    };
  }
}
