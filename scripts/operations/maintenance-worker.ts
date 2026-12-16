import { DurableObject, WorkerEntrypoint } from 'cloudflare:workers';
import { createHash } from 'node:crypto';
import { authenticateAccess } from '../../worker/http/auth';
import type { Env } from '../../worker/http/env';
import { HttpError } from '../../worker/http/response';
import {
  MIGRATION_TABLES,
  decodeValue,
  encodeValue,
  quoteIdentifier,
  type Statement,
  type StoreKind,
  type WireValue,
} from './storage-protocol';
// Retain the existing Workflow binding/export during this temporary deployment.
export { WebToolWorkflow } from '../../worker/web-tools/workflow';

export class Conversation extends DurableObject {
  // No application constructor, schema initialization or migration is run here.
  async alarm() {
    await this.ctx.storage.setAlarm(Date.now() + 60_000);
  }
  async fetch(request: Request) {
    const input = (await request.json()) as {
      action: string;
      tables?: string[];
      table?: string;
      offset?: number;
      after?: WireValue[];
      job?: string;
      page?: number;
      statements?: Statement[];
    };
    const sql = this.ctx.storage.sql;
    let result: unknown;
    if (input.action === 'catalog') {
      // The control-plane inventory can omit objects referenced by the app.
      // Read canonical names without starting the business Library constructor.
      const sources = [
        ['conversations', 'id'],
        ['conversation_deletions', 'id'],
        ['conversation_copies', 'id'],
        ['conversation_copies', 'sourceId'],
        ['archive_imports', 'id'],
      ];
      const tables = new Set(
        sql
          .exec<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'")
          .toArray()
          .map(({ name }) => name),
      );
      const selects = sources
        .filter(([table]) => tables.has(table))
        .map(
          ([table, column]) =>
            `SELECT ${quoteIdentifier(column)} AS id FROM ${quoteIdentifier(table)}`,
        );
      result = selects.length
        ? sql
            .exec<{ id: string }>(
              `SELECT id FROM (${selects.join(' UNION ')}) WHERE id IS NOT NULL ORDER BY id LIMIT 256 OFFSET ?`,
              input.offset ?? 0,
            )
            .toArray()
            .map(({ id }) => id)
        : [];
    } else if (input.action === 'attachment-text') {
      const id = (input as { attachmentId?: string }).attachmentId;
      result =
        sql
          .exec(
            "SELECT d.key,d.sha256,d.bytes,a.key AS sourceKey FROM attachment_documents d JOIN attachments a ON a.id=d.id WHERE d.id=? AND d.status='ready' AND a.status='ready' AND a.removed=0",
            id ?? '',
          )
          .toArray()[0] ?? null;
    } else if (input.action === 'schema') {
      result = sql
        .exec<{ name: string; sql: string }>(
          "SELECT name, sql FROM sqlite_master WHERE type='table' AND sql IS NOT NULL ORDER BY name",
        )
        .toArray()
        .filter(({ name }) => input.tables?.includes(name));
    } else if (input.action === 'indexes') {
      result = sql
        .exec<{ name: string; sql: string; table: string }>(
          "SELECT name, sql, tbl_name AS 'table' FROM sqlite_master WHERE type IN ('index','trigger') AND sql IS NOT NULL ORDER BY name",
        )
        .toArray()
        .filter((row) => input.tables?.includes(row.table));
    } else if (input.action === 'rows') {
      if (!input.tables?.includes(input.table!)) throw new Error('Table outside migration scope');
      if (input.table === 'search_fts') return Response.json({ rows: [], next: null });
      const table = quoteIdentifier(input.table!);
      const keyNames = sql
        .exec<{ name: string; pk: number }>(`PRAGMA table_info(${table})`)
        .toArray()
        .filter(({ pk }) => pk)
        .sort((a, b) => a.pk - b.pk)
        .map(({ name }) => name);
      const keys = keyNames.map(quoteIdentifier);
      if (!keys.length) throw new Error('Migration table has no primary key');
      const args: (string | number | ArrayBuffer | Uint8Array | null)[] = [];
      let where = '';
      if (input.after !== undefined) {
        if (!Array.isArray(input.after) || input.after.length !== keys.length)
          throw new Error('Invalid row cursor');
        const values = input.after.map((value) => {
          const decoded = decodeValue(value);
          return decoded instanceof Uint8Array ? (decoded.buffer as ArrayBuffer) : decoded;
        });
        where =
          keys.length === 1
            ? ` WHERE ${keys[0]} > ?`
            : ` WHERE (${keys.join(',')}) > (${keys.map(() => '?').join(',')})`;
        args.push(...values);
      }
      const rows: Record<string, WireValue>[] = [];
      let last: Record<string, WireValue> | undefined,
        bytes = 0,
        more = false;
      const fetched = sql
        .exec(
          `SELECT * FROM ${table}${where} ORDER BY ${keys.join(',')} LIMIT 33`,
          ...(args as unknown as SqlStorageValue[]),
        )
        .toArray();
      for (const [index, row] of fetched.entries()) {
        if (index >= 32) {
          more = true;
          break;
        }
        const encoded = Object.fromEntries(
          Object.entries(row).map(([key, value]) => [key, encodeValue(value)]),
        ) as Record<string, WireValue>;
        const size = new TextEncoder().encode(JSON.stringify(encoded)).byteLength;
        if (rows.length && bytes + size > 256 * 1024) {
          more = true;
          break;
        }
        rows.push(encoded);
        last = encoded;
        bytes += size;
      }
      result = {
        rows,
        next: more && last ? keyNames.map((name) => last![name]) : null,
      };
    } else if (input.action === 'apply') {
      if (
        !input.job ||
        !Number.isSafeInteger(input.page) ||
        input.page! < 0 ||
        !input.statements?.length
      )
        throw new Error('Invalid migration patch');
      const digest = createHash('sha256').update(JSON.stringify(input.statements)).digest('hex');
      result = this.ctx.storage.transactionSync(() => {
        sql.exec(
          'CREATE TABLE IF NOT EXISTS ops_migration (id INTEGER PRIMARY KEY CHECK (id=1), job TEXT NOT NULL, page INTEGER NOT NULL, digest TEXT NOT NULL)',
        );
        const last = sql
          .exec<{ job: string; page: number; digest: string }>(
            'SELECT * FROM ops_migration WHERE id=1',
          )
          .toArray()[0];
        if (last?.job === input.job && last.page === input.page) {
          if (last.digest !== digest) throw new Error('Conflicting patch retry');
          return { page: last.page };
        }
        if (input.page !== (last?.job === input.job ? last.page + 1 : 0))
          throw new Error('Patch page gap');
        for (const statement of input.statements!)
          sql
            .exec(
              statement.sql,
              ...statement.args.map((value) => {
                const decoded = decodeValue(value);
                return decoded instanceof Uint8Array ? (decoded.buffer as ArrayBuffer) : decoded;
              }),
            )
            .toArray();
        sql.exec(
          'INSERT INTO ops_migration VALUES (1, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET job=excluded.job, page=excluded.page, digest=excluded.digest',
          input.job!,
          input.page!,
          digest,
        );
        return { page: input.page };
      });
    } else if (input.action === 'receipt') {
      const exists = sql
        .exec("SELECT 1 FROM sqlite_master WHERE name='ops_migration'")
        .toArray().length;
      result = exists
        ? (sql.exec('SELECT job, page FROM ops_migration WHERE id=1').toArray()[0] ?? null)
        : null;
    } else if (input.action === 'cleanup') {
      sql.exec('DROP TABLE IF EXISTS ops_migration');
      result = { ok: true };
    } else throw new Error('Unknown maintenance action');
    return Response.json(result);
  }
}
export class Library extends Conversation {}
export class UsageStore extends Conversation {}
export class ShareStore extends Conversation {}

type OperationsEnv = {
  ATTACHMENTS?: R2Bucket;
  OPS_RUN_ID: string;
  OPS_ADMIN_EMAIL?: string;
  CONVERSATIONS: DurableObjectNamespace<Conversation>;
  LIBRARY: DurableObjectNamespace<Library>;
  USAGE: DurableObjectNamespace<UsageStore>;
  SHARES: DurableObjectNamespace<ShareStore>;
};
// Private service-binding transport used by the native integration harness.
// The temporary HTTP route below separately verifies the operator's Access JWT.
export class Operations extends WorkerEntrypoint<OperationsEnv> {
  fetch(request: Request) {
    return dispatch(request, this.env);
  }
}
async function dispatch(request: Request, env: OperationsEnv) {
  const url = new URL(request.url);
  const attachment = /^\/attachment-(text|index)\/([a-f0-9-]{36})$/.exec(url.pathname);
  if (attachment) {
    if (!env.ATTACHMENTS) throw new Error('Attachment storage is not configured');
    const lookup = await env.LIBRARY.getByName('personal').fetch(
      new Request('https://maintenance.invalid/', {
        method: 'POST',
        body: JSON.stringify({ action: 'attachment-text', attachmentId: attachment[2] }),
      }),
    );
    const saved = (await lookup.json()) as {
      key: string;
      sha256: string;
      bytes: number;
      sourceKey: string;
    } | null;
    if (!saved) return new Response('Not found', { status: 404 });
    const key = attachment[1] === 'text' ? saved.key : `${saved.sourceKey}/text-index-v1`;
    if (attachment[1] === 'index' && request.method === 'PUT') {
      const bytes = new Uint8Array(await request.arrayBuffer());
      if (bytes.length > 512 * 1024) return new Response('Index too large', { status: 413 });
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      if (sha256 !== request.headers.get('X-Content-SHA256'))
        return new Response('Checksum mismatch', { status: 409 });
      const exists = await env.ATTACHMENTS.head(key);
      if (exists) {
        if (
          !exists.checksums.sha256 ||
          Buffer.from(exists.checksums.sha256).toString('hex') !== sha256
        )
          return new Response('Conflicting index', { status: 409 });
        return Response.json({ created: false });
      }
      await env.ATTACHMENTS.put(key, bytes, {
        sha256,
        httpMetadata: { contentType: 'application/json' },
      });
      return Response.json({ created: true });
    }
    const object = await env.ATTACHMENTS.get(key);
    if (!object) return new Response('Not found', { status: 404 });
    if (
      attachment[1] === 'text' &&
      (object.size !== saved.bytes ||
        (object.checksums.sha256 &&
          Buffer.from(object.checksums.sha256).toString('hex') !== saved.sha256))
    ) {
      await object.body.cancel();
      return new Response('Text checksum mismatch', { status: 409 });
    }
    // Direct-upload originals can omit R2 checksum metadata. The offline Node
    // converter verifies every downloaded byte against saved.sha256 before apply.
    if (attachment[1] === 'index' && request.method === 'DELETE') {
      await object.body.cancel();
      if (
        !object.checksums.sha256 ||
        Buffer.from(object.checksums.sha256).toString('hex') !==
          request.headers.get('X-Content-SHA256')
      )
        return new Response('Checksum mismatch', { status: 409 });
      await env.ATTACHMENTS.delete(key);
      return Response.json({ deleted: true });
    }
    return new Response(object.body, {
      headers: { 'Content-Type': 'application/octet-stream', 'Cache-Control': 'no-store' },
    });
  }
  if (url.pathname === '/identity') return Response.json({ runId: env.OPS_RUN_ID });
  if (url.pathname === '/catalog') {
    const offset = Number(url.searchParams.get('offset') ?? 0);
    if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('Invalid catalog offset');
    if (url.searchParams.get('kind') === 'sharing')
      return Response.json(
        offset
          ? []
          : [
              {
                kind: 'sharing',
                id: env.SHARES.idFromName('personal').toString(),
                name: 'personal',
              },
            ],
      );
    if (url.searchParams.get('kind') === 'usage')
      return Response.json(
        offset
          ? []
          : [{ kind: 'usage', id: env.USAGE.idFromName('personal').toString(), name: 'personal' }],
      );
    const response = await env.LIBRARY.getByName('personal').fetch(
      new Request('https://maintenance.invalid/', {
        method: 'POST',
        body: JSON.stringify({ action: 'catalog', offset }),
      }),
    );
    const names = (await response.json()) as string[];
    return Response.json(
      names.map((name) => ({
        kind: 'conversation',
        id: env.CONVERSATIONS.idFromName(name).toString(),
        name,
      })),
    );
  }
  const input = (await request.json()) as { kind: StoreKind; id: string; runId: string };
  if (
    input.runId !== env.OPS_RUN_ID ||
    !MIGRATION_TABLES[input.kind] ||
    !/^[a-f0-9]{64}$/.test(input.id)
  )
    throw new Error('Invalid maintenance target');
  const namespace =
    input.kind === 'conversation'
      ? env.CONVERSATIONS
      : input.kind === 'sharing'
        ? env.SHARES
        : input.kind === 'usage'
          ? env.USAGE
          : env.LIBRARY;
  return namespace.get(namespace.idFromString(input.id)).fetch(
    new Request('https://maintenance.invalid/', {
      method: 'POST',
      body: JSON.stringify({ ...input, tables: MIGRATION_TABLES[input.kind] }),
    }),
  );
}
export default {
  async fetch(request: Request, env: OperationsEnv & Env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/__operations/')) {
      try {
        const identity = await authenticateAccess(request, env);
        if (!env.OPS_ADMIN_EMAIL || identity.email !== env.OPS_ADMIN_EMAIL.toLowerCase())
          throw new HttpError(403, '此身份不能执行运维操作。');
        if (
          ['POST', 'PUT', 'DELETE'].includes(request.method) &&
          request.headers.get('Origin') !== env.APP_ORIGIN
        )
          throw new HttpError(403, '无效来源。');
        const target = new URL(request.url);
        target.pathname = target.pathname.slice('/api/__operations'.length);
        return dispatch(new Request(target, request), env);
      } catch (error) {
        if (error instanceof HttpError)
          return Response.json({ error: error.message }, { status: error.status });
        throw error;
      }
    }
    return new Response('维护中，请稍后重试。', {
      status: 503,
      headers: { 'Retry-After': '60', 'Cache-Control': 'no-store' },
    });
  },
};
