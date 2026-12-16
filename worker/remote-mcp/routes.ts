import * as v from 'valibot';
import { mcpAppInputSchema } from '../../shared/tools/mcp-apps';
import { problem } from '../../shared/errors/descriptor';
import { requireAuth, uuidSchema } from '../http/access';
import type { ApiRouter } from '../http/app';
import { HttpError, json, parseBody } from '../http/response';

const toolName = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9_.-]{1,128}$/));

export function registerRemoteMcpRoutes(app: ApiRouter) {
  app.get('/settings/remote-mcp', async (context) => {
    await requireAuth(context);
    return json(await context.env.LIBRARY.getByName('personal').listRemoteMcp());
  });
  app.put('/settings/remote-mcp/:id', async (context) => {
    await requireAuth(context);
    const id = context.req.param('id');
    if (!v.is(uuidSchema, id))
      throw new HttpError(400, '应用 ID 无效。', undefined, problem('INVALID_REQUEST'));
    const input = await parseBody(context, mcpAppInputSchema, {
      maxBytes: 16_384,
      tooLarge: '应用参数过长。',
    });
    try {
      return json(await context.env.LIBRARY.getByName('personal').saveRemoteMcp(id, input));
    } catch (error) {
      if (error && typeof error === 'object' && 'issue' in error)
        throw new HttpError(
          400,
          error instanceof Error ? error.message : '应用保存失败。',
          undefined,
          (error as { issue: import('../../shared/errors/descriptor').ErrorIssue }).issue,
        );
      throw error;
    }
  });
  app.delete('/settings/remote-mcp/:id', async (context) => {
    await requireAuth(context);
    const id = context.req.param('id');
    if (!v.is(uuidSchema, id))
      throw new HttpError(404, '找不到应用。', undefined, problem('NOT_FOUND'));
    await context.env.LIBRARY.getByName('personal').removeRemoteMcp(id);
    return json({ ok: true });
  });
  app.post('/settings/remote-mcp/:id/refresh', async (context) => {
    await requireAuth(context);
    const id = context.req.param('id');
    if (!v.is(uuidSchema, id))
      throw new HttpError(404, '找不到应用。', undefined, problem('NOT_FOUND'));
    return json(await context.env.LIBRARY.getByName('personal').refreshRemoteMcp(id));
  });
  app.get('/settings/remote-mcp/:id/tools', async (context) => {
    await requireAuth(context);
    const id = context.req.param('id');
    if (!v.is(uuidSchema, id))
      throw new HttpError(404, '找不到应用。', undefined, problem('NOT_FOUND'));
    try {
      return json(await context.env.LIBRARY.getByName('personal').remoteMcpCatalog(id));
    } catch {
      throw new HttpError(
        502,
        '无法读取远程 MCP 工具，请检查地址和凭据。',
        undefined,
        problem('PROVIDER_FAILED'),
      );
    }
  });
  app.delete('/settings/remote-mcp/:id/grants/:tool', async (context) => {
    await requireAuth(context);
    const id = context.req.param('id');
    const tool = context.req.param('tool');
    if (!v.is(uuidSchema, id) || !v.is(toolName, tool))
      throw new HttpError(404, '找不到应用授权。', undefined, problem('NOT_FOUND'));
    return json(await context.env.LIBRARY.getByName('personal').revokeRemoteMcpGrant(id, tool));
  });
}
