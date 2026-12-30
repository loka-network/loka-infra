import { resolve } from 'node:path';
import { loadConfig } from '../src/core/config.ts';
import { servicesFromConfig } from '../src/services.ts';
import { randomUUID } from 'node:crypto';
import { HatchetEmbeddedClient } from '@hatchet-dev/typescript-sdk/v1/embedded.js';
import { expect, it } from 'vitest';
import { createHatchetRunner } from '../src/runtime/hatchet.ts';
import { SECRET, setup, until } from './helpers.ts';

// Opt in because the SDK downloads a verified native engine on first use.
it.runIf(process.env.TEST_HATCHET === '1')('runs built-in and file-defined DAGs on a real Hatchet engine', async () => {
  const t = await setup();
  const name = 'hatchet_' + randomUUID().replaceAll('-', '');
  const url = new URL(t.url);
  url.pathname = '/' + name;
  url.searchParams.set('sslmode', 'disable');
  await t.db.query('create database ' + name);
  try {
    await t.db.query(`alter database ${name} set timezone to 'UTC'`);
    const client = await HatchetEmbeddedClient.init({ version: 'v0.123.4', databaseUrl: url.href, readyTimeoutMs: 90000 });
    try {
      const service = await servicesFromConfig(loadConfig({
        DATABASE_URL: t.url, AUTH_JWT_SECRET: SECRET, WORKFLOW_FILE: resolve('examples/workflows.json'),
      }), t.db);
      const runner = await createHatchetRunner(service.runs, client);
      try {
        const scene = await t.scene();
        await scene.grant();
        const doc = await scene.document();
        const expected = { 'draft-document': 'merge', 'reviewed-document': 'review', 'project-brief': 'brief' };
        for (const [workflowId, output] of Object.entries(expected)) {
          const run = await service.runs.start({ userId: 'ming', app: 'lokaword', kind: 'human' }, scene.ws, {
            workflowId, idempotencyKey: workflowId, documentId: doc.id,
            sourceIds: [scene.source.id], instruction: 'Write a proposal',
          });
          await runner.launch(run.id);
          const result = await until(async () => {
            const r = await scene.word.getRun(run.id);
            return (r.status === 'failed' || r.status === 'succeeded') && r;
          }, 45000);
          expect(result.status).toBe('succeeded');
          expect(result.finishedSteps.at(-1)).toBe(output);
          expect(result.suggestion?.content).toContain('Secret budget');
        }
      } finally { await runner.stop(); }
    } finally { await client.stopEmbedded(); }
  } finally {
    await t.db.query('drop database if exists ' + name + ' with (force)');
    await t.db.end();
  }
}, 240000);
