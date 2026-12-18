import * as v from 'valibot';
import { ACCESS_REVALIDATION_SECONDS } from '../../shared/library/protocol';
import { documentRangesSchema } from '../../shared/attachments/documents';
import {
  MAX_MESSAGE_TEXT_BYTES,
  MAX_SYSTEM_PROMPT_LENGTH,
  MESSAGE_TEXT_LIMIT_MESSAGE,
} from '../../shared/conversation/limits';
import { conversationSettingsSchema } from '../../shared/conversation/settings';
import type { SubmitInput } from '../../shared/conversation/types';
import { problem } from '../../shared/errors/descriptor';
import { conversationId, requireAuth, requireConversation, uuidSchema } from '../http/access';
import type { ApiRouter } from '../http/app';
import { HttpError, json, parseBody } from '../http/response';
import { remoteMcpApprovalSchema } from '../../shared/tools/remote-mcp';

const submitSchema = v.object({
  requestId: uuidSchema,
  appRefs: v.optional(
    v.pipe(
      v.array(uuidSchema),
      v.minLength(1),
      v.maxLength(4),
      v.check((ids) => new Set(ids).size === ids.length),
    ),
  ),
  content: v.optional(v.string()),
  fileInputModes: v.optional(v.record(uuidSchema, v.picklist(['auto', 'inline', 'on_demand']))),
  fileSelections: v.optional(v.record(uuidSchema, documentRangesSchema)),
  fileIds: v.optional(
    v.pipe(
      v.array(uuidSchema),
      v.check((ids) => new Set(ids).size === ids.length),
    ),
  ),
  imageIds: v.optional(
    v.pipe(
      v.array(uuidSchema),
      v.check((ids) => new Set(ids).size === ids.length),
    ),
  ),
  retryOf: v.optional(uuidSchema),
  continueOf: v.optional(uuidSchema),
  sourceTextSha256: v.optional(v.pipe(v.string(), v.regex(/^[a-f0-9]{64}$/))),
  revisionOf: v.optional(uuidSchema),
  parentId: v.optional(v.nullable(uuidSchema)),
  summaryThrough: v.optional(uuidSchema),
  selection: v.optional(
    v.object({
      providerId: uuidSchema,
      model: v.pipe(v.string(), v.minLength(1), v.maxLength(200)),
    }),
  ),
  reasoningEffort: v.optional(
    v.picklist(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']),
  ),
  settings: v.optional(conversationSettingsSchema),
  tools: v.optional(
    v.pipe(
      v.array(v.picklist(['web_search', 'read_webpage'])),
      v.minLength(1),
      v.maxLength(2),
      v.check((names) => new Set(names).size === names.length),
    ),
  ),
});

const cancelSchema = v.object({ runId: uuidSchema });

const assistantEditSchema = v.object({
  requestId: uuidSchema,
  content: v.pipe(v.string(), v.maxLength(MAX_MESSAGE_TEXT_BYTES)),
});

export function registerConversationRoutes(app: ApiRouter) {
  app.post('/conversations/:id/title', async (context) => {
    await requireAuth(context);
    const id = conversationId(context);
    await requireConversation(context, id);
    const { requestId } = await parseBody(context, v.object({ requestId: uuidSchema }));
    const result = await context.env.CONVERSATIONS.getByName(id).generateTitle(id, requestId);
    return json(result, 'error' in result ? result.status : 202);
  });
  app.put('/conversations/:id/settings', async (context) => {
    await requireAuth(context);
    const id = conversationId(context);
    await requireConversation(context, id);
    const settings = await parseBody(context, conversationSettingsSchema, {
      maxBytes: MAX_SYSTEM_PROMPT_LENGTH * 6 + 4096,
      tooLarge: '会话参数太长。',
    });
    const result = await context.env.CONVERSATIONS.getByName(id).saveSettings(id, settings);
    if ('error' in result) return json(result, result.status);
    return json(result);
  });

  app.get('/conversations/:id/storage', async (context) => {
    await requireAuth(context);
    const id = conversationId(context);
    await requireConversation(context, id);
    return json(await context.env.CONVERSATIONS.getByName(id).storageStats());
  });

  app.get('/conversations/:id/measurements', async (context) => {
    if (context.env.GENERATION_METRICS !== '1')
      throw new HttpError(404, '找不到这个接口。', undefined, problem('NOT_FOUND'));
    await requireAuth(context);
    const id = conversationId(context);
    await requireConversation(context, id);
    return json(await context.env.CONVERSATIONS.getByName(id).generationMeasurements());
  });

  app.get('/conversations/:id/sync', async (context) => {
    await requireAuth(context);
    const id = conversationId(context);
    await requireConversation(context, id);
    const principal = await requireAuth(context);
    const headers = new Headers(context.req.raw.headers);
    for (const name of [...headers.keys()])
      if (name.toLowerCase().startsWith('x-session-')) headers.delete(name);
    headers.set('X-Session-Expires', String(principal.expires));
    headers.set(
      'X-Session-Revalidate',
      String(
        Math.min(principal.expires, Math.floor(Date.now() / 1000) + ACCESS_REVALIDATION_SECONDS),
      ),
    );
    headers.delete('Cf-Access-Jwt-Assertion');
    headers.delete('Cookie');
    return context.env.CONVERSATIONS.getByName(id).fetch(new Request(context.req.raw, { headers }));
  });

  app.post('/conversations/:id/messages', async (context) => {
    await requireAuth(context);
    const id = conversationId(context);
    const library = await requireConversation(context, id);
    const input = (await parseBody(context, submitSchema, {
      maxBytes: MAX_MESSAGE_TEXT_BYTES + MAX_SYSTEM_PROMPT_LENGTH * 6 + 8192,
      tooLarge: '消息或会话参数太长。',
    })) as SubmitInput;
    if (
      input.continueOf &&
      (input.content !== undefined ||
        input.retryOf ||
        input.revisionOf ||
        input.summaryThrough ||
        input.parentId !== undefined ||
        input.imageIds !== undefined ||
        input.fileIds !== undefined ||
        input.fileSelections !== undefined)
    )
      throw new HttpError(
        400,
        '继续生成不能同时发送新消息或修改来源。',
        undefined,
        problem('INVALID_REQUEST'),
      );
    if (input.sourceTextSha256 && !input.continueOf)
      throw new HttpError(400, '来源哈希仅用于继续生成。', undefined, problem('INVALID_REQUEST'));
    if (
      input.fileSelections &&
      Object.keys(input.fileSelections).some((id) => !input.fileIds?.includes(id))
    )
      throw new HttpError(400, '文件选区缺少对应附件。', undefined, problem('INVALID_REQUEST'));
    if (
      input.summaryThrough &&
      (input.content !== undefined ||
        input.retryOf ||
        input.revisionOf ||
        input.parentId !== undefined ||
        input.settings ||
        input.reasoningEffort ||
        input.imageIds !== undefined ||
        input.fileIds !== undefined ||
        input.fileSelections !== undefined ||
        input.tools !== undefined)
    )
      throw new HttpError(
        400,
        '摘要请求不能同时指定聊天内容或会话参数。',
        undefined,
        problem('INVALID_REQUEST'),
      );
    if (
      input.retryOf &&
      (input.content !== undefined ||
        input.revisionOf !== undefined ||
        input.imageIds !== undefined ||
        input.fileIds !== undefined ||
        input.fileSelections !== undefined)
    )
      throw new HttpError(400, '消息参数无效。', undefined, problem('INVALID_REQUEST'));
    if (input.parentId !== undefined && (input.revisionOf || input.retryOf))
      throw new HttpError(
        400,
        '修订或重新生成不能同时指定父消息。',
        undefined,
        problem('INVALID_REQUEST'),
      );
    if (
      !input.summaryThrough &&
      !input.revisionOf &&
      !input.retryOf &&
      !input.continueOf &&
      input.parentId === undefined
    )
      throw new HttpError(400, '发送消息必须指定父消息。', undefined, problem('INVALID_REQUEST'));
    const baseConfig = await library.providerConfig(input.selection);
    if (!baseConfig) {
      const result = await context.env.CONVERSATIONS.getByName(id).submit(id, input, null);
      if ('error' in result) return json(result, result.status);
      await library.touch(id);
      return json(result, 202);
    }
    const config = input.reasoningEffort
      ? await library.providerConfig(input.selection, input.reasoningEffort)
      : baseConfig;
    if (!config)
      throw new HttpError(400, '所选模型不支持此思维强度。', undefined, problem('INVALID_REQUEST'));
    const result = await context.env.CONVERSATIONS.getByName(id).submit(
      id,
      input,
      config,
      await library.titleConfig(true),
      { preferNativeWebTools: true },
    );
    if ('error' in result) return json(result, result.status);
    await library.touch(id);
    return json(result, 202);
  });

  app.patch('/conversations/:id/messages/:messageId', async (context) => {
    await requireAuth(context);
    const id = conversationId(context),
      messageId = context.req.param('messageId');
    if (!v.safeParse(uuidSchema, messageId).success)
      throw new HttpError(404, '找不到这条消息。', undefined, problem('NOT_FOUND'));
    const library = await requireConversation(context, id);
    const input = await parseBody(context, assistantEditSchema, {
      maxBytes: MAX_MESSAGE_TEXT_BYTES + 4096,
      tooLarge: MESSAGE_TEXT_LIMIT_MESSAGE,
    });
    const result = await context.env.CONVERSATIONS.getByName(id).reviseAssistant(
      id,
      messageId,
      input.requestId,
      input.content,
    );
    if ('error' in result) return json(result, result.status);
    await library.touch(id);
    return json(result, 201);
  });

  app.delete('/conversations/:id/messages/:messageId', async (context) => {
    await requireAuth(context);
    const id = conversationId(context),
      messageId = context.req.param('messageId');
    if (!v.safeParse(uuidSchema, messageId).success)
      throw new HttpError(404, '找不到这条消息。', undefined, problem('NOT_FOUND'));
    await requireConversation(context, id);
    const result = await context.env.CONVERSATIONS.getByName(id).deleteMessage(id, messageId);
    if ('error' in result) return json(result, result.status);
    return json(result);
  });

  app.post('/conversations/:id/cancel', async (context) => {
    await requireAuth(context);
    const id = conversationId(context);
    await requireConversation(context, id);
    const { runId } = await parseBody(context, cancelSchema);
    // A late stop may be a no-op. Return the confirmed task instead of assuming completion.
    return json({
      ok: true,
      activity: await context.env.CONVERSATIONS.getByName(id).cancel(runId),
    });
  });
  app.post('/conversations/:id/messages/:messageId/tool-approval', async (context) => {
    await requireAuth(context);
    const id = conversationId(context),
      message = context.req.param('messageId');
    await requireConversation(context, id);
    if (!v.is(uuidSchema, message))
      throw new HttpError(404, '找不到这条消息。', undefined, problem('NOT_FOUND'));
    const { callId, decision } = await parseBody(
      context,
      v.strictObject({
        callId: v.pipe(v.string(), v.minLength(1), v.maxLength(256)),
        decision: remoteMcpApprovalSchema,
      }),
      { maxBytes: 2048, tooLarge: '确认请求过大。' },
    );
    try {
      const result = await context.env.CONVERSATIONS.getByName(id).decideRemoteTool(
        id,
        message,
        callId,
        decision.approve,
        decision.remember === true,
      );
      return json(result);
    } catch {
      throw new HttpError(
        409,
        '该远程 MCP 调用已完成、过期或不可确认。',
        undefined,
        problem('TOOL_INVALID'),
      );
    }
  });
}
