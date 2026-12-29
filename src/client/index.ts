import type { EntityType } from '../core/ontology.ts';
import type { Action, App, Grant, Level, Purpose } from '../core/types.ts';
import type { Entity } from '../modules/entities.ts';
import type { Memory } from '../modules/memories.ts';
import type { Run, Step, Suggestion } from '../modules/runs.ts';
import type { Source } from '../modules/sources.ts';

export class LokaApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details: any) {
    super(message);
  }
}
/** 经过 JSON 传输后，日期会变成字符串。 */
type Json<T> = { [K in keyof T]: T[K] extends Date | null ? string | null : T[K] };
type Items<T> = { items: Json<T>[] };

/** LokaChat、LokaWord 和 App 共用的薄客户端，只依赖 fetch。 */
export class LokaClient {
  constructor(
    private baseUrl: string,
    /** 每次请求都会调用，方便在凭证过期前更换。 */
    private token: () => string | Promise<string>,
    private fetcher: typeof fetch = (...a) => fetch(...a),
  ) {}

  createWorkspace = (name: string) => this.call<{ id: string; name: string }>('POST', '/v1/workspaces', { name });

  workspace(ws: string) {
    const at = <T>(method: string, path: string, body?: unknown) => this.call<T>(method, `/v1/workspaces/${ws}${path}`, body);
    return {
      addMember: (userId: string) => at<void>('POST', '/members', { userId }),
      createEntity: (e: { type: EntityType; projectId?: string; level?: Level; data: object; sourceIds?: string[] }) => at<Json<Entity>>('POST', '/entities', e),
      getEntity: (id: string) => at<Json<Entity>>('GET', `/entities/${id}`),
      listEntities: (q: { type?: EntityType; projectId?: string } = {}) => at<Items<Entity>>('GET', `/entities?${new URLSearchParams(q)}`),
      patchEntity: (id: string, baseVersion: number, patch: object) => at<Json<Entity>>('PATCH', `/entities/${id}`, { baseVersion, patch }),
      listConflicts: (id: string) => at<{ items: any[] }>('GET', `/entities/${id}/conflicts`),
      resolveConflict: (id: string, choice: 'apply' | 'discard') => at<Json<Entity>>('POST', `/conflicts/${id}/resolve`, { choice }),
      relate: (fromId: string, type: string, toId: string) => at<void>('POST', '/relations', { fromId, type, toId }),
      relations: (id: string) => at<{ items: { fromId: string; type: string; toId: string }[] }>('GET', `/entities/${id}/relations`),
      addSource: (s: { projectId: string; externalId: string; content: string; level?: Level }) => at<Json<Source>>('POST', '/sources', s),
      removeSource: (id: string) => at<void>('DELETE', `/sources/${id}`),
      grant: (g: { projectId: string; toApp: App; purposes: Purpose[]; actions?: Action[]; maxLevel: Level; expiresAt?: string }) => at<Json<Grant>>('POST', '/grants', g),
      listGrants: () => at<Items<Grant>>('GET', '/grants'),
      revokeGrant: (id: string) => at<void>('DELETE', `/grants/${id}`),
      remember: (m: { projectId: string; content: string; level?: Level; sourceIds?: string[]; supersedes?: string }) => at<Json<Memory>>('POST', '/memories', m),
      listMemories: (projectId: string) => at<Items<Memory>>('GET', `/memories?projectId=${projectId}`),
      searchMemories: (projectId: string, query: string, limit?: number) => at<Items<Memory>>('POST', '/memories/search', { projectId, query, limit }),
      forget: (id: string) => at<void>('DELETE', `/memories/${id}`),
      startRun: (r: { documentId: string; sourceIds: string[]; instruction: string; idempotencyKey: string }) => at<Run>('POST', '/runs', r),
      getRun: (id: string) => at<Run & { finishedSteps: Step[]; suggestion: Suggestion | null }>('GET', `/runs/${id}`),
      decide: (suggestionId: string, choice: 'accept' | 'reject') => at<Json<Entity> | undefined>('POST', `/suggestions/${suggestionId}/decide`, { choice }),
    };
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.fetcher(this.baseUrl + path, {
      method,
      headers: { authorization: `Bearer ${await this.token()}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (res.status === 204) return undefined as T;
    const json = (await res.json().catch(() => null)) as any;
    if (!res.ok) throw new LokaApiError(res.status, json?.error?.code ?? 'unknown', json?.error?.message ?? `HTTP ${res.status}`, json?.error?.details);
    return json as T;
  }
}
