import * as v from 'valibot';
import { mcpAppInputSchema } from '../../shared/tools/mcp-apps';
import { AppError, problem } from '../../shared/errors/descriptor';
import { identityKey } from '../../shared/auth/types';
import { requireAuth, uuidSchema } from '../http/access';
import type { ApiRouter } from '../http/app';
import { HttpError, json, parseBody } from '../http/response';
import { OAUTH_CALLBACK_PATH } from './oauth';

const toolName = v.pipe(v.string(), v.regex(/^[a-zA-Z0-9_.-]{1,128}$/));

function oauthPage(ok: boolean, appId?: string, english = false) {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  const nonce = btoa(String.fromCharCode(...bytes));
  const message = ok
    ? english
      ? 'The app is connected. You can close this window and return to EverChat.'
      : '应用已连接，可以关闭此窗口并返回 EverChat。'
    : english
      ? 'OAuth connection was not completed. Close this window and try again in EverChat.'
      : 'OAuth 连接未完成，请关闭此窗口并返回 EverChat 重试。';
  const data = JSON.stringify({ type: 'everchat-oauth', ok, ...(appId ? { appId } : {}) })
    .replaceAll('<', '\\u003c')
    .replaceAll('\u2028', '\\u2028')
    .replaceAll('\u2029', '\\u2029');
  const html = `<!doctype html>
<html lang="${english ? 'en' : 'zh-CN'}"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>EverChat OAuth</title>
<style>body{font:16px/1.6 system-ui,sans-serif;display:grid;place-items:center;min-height:100svh;margin:0;padding:1rem;background:Canvas;color:CanvasText}main{max-width:28rem;text-align:center}</style>
<main><p>${message}</p></main>
<script nonce="${nonce}">(() => { const result = ${data}; try { if (window.opener) window.opener.postMessage(result, window.location.origin); } catch {} ${ok ? 'setTimeout(() => window.close(), 120);' : ''} })();</script>
</html>`;
  return new Response(html, {
    status: 200,
    headers: {
      'Content-Type': 'text/html; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Security-Policy': `default-src 'none'; style-src 'unsafe-inline'; script-src 'nonce-${nonce}'; base-uri 'none'; frame-ancestors 'none'`,
      'Referrer-Policy': 'no-referrer',
      'X-Content-Type-Options': 'nosniff',
      'X-Robots-Tag': 'noindex, nofollow',
    },
  });
}

export function registerRemoteMcpRoutes(app: ApiRouter) {
  app.get('/settings/remote-mcp', async (context) => {
    await requireAuth(context);
    return json(await context.env.LIBRARY.getByName('personal').listRemoteMcp());
  });
  app.get('/settings/remote-mcp/oauth/callback', async (context) => {
    const principal = await requireAuth(context);
    const english = (context.req.header('Accept-Language') ?? '').toLowerCase().startsWith('en');
    const state = context.req.query('state') ?? '';
    const code = context.req.query('code');
    const error = context.req.query('error');
    const iss = context.req.query('iss');
    if (!state || state.length > 512) return oauthPage(false, undefined, english);
    try {
      const result = await context.env.LIBRARY.getByName('personal').completeRemoteMcpOAuth({
        state,
        owner: identityKey(principal),
        ...(code && code.length <= 4096 ? { code } : {}),
        ...(error ? { error: error === 'access_denied' ? 'access_denied' : 'oauth_failed' } : {}),
        ...(iss && iss.length <= 2048 ? { iss } : {}),
      });
      return oauthPage(result.ok, result.appId, english);
    } catch {
      return oauthPage(false, undefined, english);
    }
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
  app.post('/settings/remote-mcp/:id/oauth/start', async (context) => {
    const principal = await requireAuth(context);
    const id = context.req.param('id');
    if (!v.is(uuidSchema, id))
      throw new HttpError(404, '找不到应用。', undefined, problem('NOT_FOUND'));
    const origin = context.env.APP_ORIGIN ?? new URL(context.req.url).origin;
    try {
      return json(
        await context.env.LIBRARY.getByName('personal').beginRemoteMcpOAuth(id, {
          owner: identityKey(principal),
          redirectUri: `${origin}${OAUTH_CALLBACK_PATH}`,
        }),
      );
    } catch (error) {
      throw new HttpError(
        error instanceof AppError && error.issue.code === 'PROVIDER_FAILED' ? 502 : 400,
        error instanceof Error ? error.message : '无法开始 OAuth 授权。',
        undefined,
        problem(
          error instanceof AppError && error.issue.code === 'PROVIDER_FAILED'
            ? 'PROVIDER_FAILED'
            : 'TOOL_INVALID',
        ),
      );
    }
  });
  app.delete('/settings/remote-mcp/:id/oauth', async (context) => {
    await requireAuth(context);
    const id = context.req.param('id');
    if (!v.is(uuidSchema, id))
      throw new HttpError(404, '找不到应用。', undefined, problem('NOT_FOUND'));
    try {
      return json(await context.env.LIBRARY.getByName('personal').disconnectRemoteMcpOAuth(id));
    } catch (error) {
      throw new HttpError(
        400,
        error instanceof Error ? error.message : '无法断开 OAuth 连接。',
        undefined,
        problem('TOOL_INVALID'),
      );
    }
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
