import { randomUUID } from 'node:crypto';
import pg from 'pg';
import { inject } from 'vitest';
import { LokaApiError, LokaClient } from '../src/client/index.ts';
import type { App } from '../src/core/types.ts';
import { createDb, migrate } from '../src/db/db.ts';
import type { DispatcherOptions } from '../src/db/outbox.ts';
import { createApp, issueToken } from '../src/http/app.ts';
import { PostgresIndex, type MemoryIndex } from '../src/modules/memory-index.ts';
import { stubModel, type Model } from '../src/runtime/model.ts';
import type { NostrIdentity } from '../src/modules/devices.ts';
import type { Limits } from '../src/modules/usage.ts';
import { InlineRunner } from '../src/runtime/runner.ts';
import { createDispatcher, createServices } from '../src/services.ts';

export const SECRET = 'test-secret-test-secret-test-secret';

/** Each test file gets its own database. */
export async function setup(o: { model?: Model; index?: MemoryIndex; dispatcher?: Partial<DispatcherOptions>; nostr?: NostrIdentity; limits?: Partial<Limits> } = {}) {
  const name = `t_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Client(inject('pgUrl'));
  await admin.connect();
  await admin.query(`create database ${name}`);
  await admin.end();
  const u = new URL(inject('pgUrl'));
  u.pathname = `/${name}`;
  const url = u.toString();
  const db = createDb(url, 20);
  await migrate(db);
  const services = createServices(db, { index: o.index ?? new PostgresIndex(db), model: o.model ?? stubModel, nostr: o.nostr, limits: o.limits });
  const dispatcher = () => createDispatcher(services, new InlineRunner(services.runs), { pollMs: 20, backoffMs: 10, ...o.dispatcher });
  const app = createApp(services, SECRET);
  const client = (user: string, a: App) =>
    new LokaClient('http://t', () => issueToken(SECRET, user, a), (async (x: any, i: any) => app.request(x, i)) as typeof fetch);

  /** Ming has a project and a private message in LokaChat. */
  const scene = async () => {
    const c = client('ming', 'lokachat');
    const { id: ws } = await c.createWorkspace('w');
    const chat = c.workspace(ws);
    const word = client('ming', 'lokaword').workspace(ws);
    const project = await chat.createEntity({ type: 'project', data: { name: 'A' } });
    const source = await chat.addSource({ projectId: project.id, externalId: 'm1', content: 'Secret budget of 50,000' });
    const grant = () => chat.grant({ projectId: project.id, toApp: 'lokaword', purposes: ['view', 'ai.draft'], maxLevel: 'L2' });
    const document = () => word.createEntity({ type: 'document', projectId: project.id, level: 'L2', data: { title: 'Proposal' } });
    return { ws, chat, word, project, source, grant, document };
  };
  return { url, db, services, app, client, scene, dispatcher };
}

export async function until<T>(fn: () => Promise<T | false | undefined | null>, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error('Timed out waiting');
}

export const errorOf = async (p: Promise<unknown>): Promise<LokaApiError> => {
  try {
    await p;
  } catch (e) {
    if (e instanceof LokaApiError) return e;
    throw e;
  }
  throw new Error('Expected a failure, but it succeeded');
};
