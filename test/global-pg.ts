import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestProject } from 'vitest/node';
import { startLocalPg } from '../scripts/local-pg.ts';

declare module 'vitest' {
  export interface ProvidedContext { pgUrl: string }
}

export default async function (project: TestProject) {
  if (process.env.TEST_DATABASE_URL) {
    project.provide('pgUrl', process.env.TEST_DATABASE_URL);
    return;
  }
  const dir = await mkdtemp(join(tmpdir(), 'loka-test-'));
  const pg = await startLocalPg(join(dir, 'pg'), false);
  project.provide('pgUrl', pg.url);
  return async () => {
    await pg.stop();
    await rm(dir, { recursive: true, force: true });
  };
}
