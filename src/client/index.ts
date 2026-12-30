import type { Workflow } from '../runtime/workflows.ts';
import type { EntityType } from '../core/ontology.ts';
import type { Action, App, Grant, Level, Purpose } from '../core/types.ts';
import type { Candidate } from '../modules/candidates.ts';
import type { Device } from '../modules/devices.ts';
import type { Entity } from '../modules/entities.ts';
import type { Memory } from '../modules/memories.ts';
import type { Run, Step, Suggestion } from '../modules/runs.ts';
import type { Source } from '../modules/sources.ts';

export class LokaApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string, readonly details: any) {
    super(message);
  }
}
/** Dates become strings in JSON. */
type Json<T> = { [K in keyof T]: T[K] extends Date | null ? string | null : T[K] };
type Items<T> = { items: Json<T>[] };
type Paged<T> = Items<T> & { nextCursor: string | null };
type Paging = { limit?: number; cursor?: string };
const query = (q: Record<string, unknown>) =>
  new URLSearchParams(Object.entries(q).flatMap(([k, v]) => (v === undefined ? [] : [[k, String(v)]])));

/** Thin client shared by LokaChat, LokaWord and the mobile app. Needs only fetch. */
export class LokaClient {
  constructor(
    private baseUrl: string,
    /** Called for every request, so tokens can be renewed before they expire. */
    private token: () => string | Promise<string>,
    private fetcher: typeof fetch = (...a) => fetch(...a),
  ) {}

  createWorkspace = (name: string) => this.call<{ id: string; name: string }>('POST', '/v1/workspaces', { name });

  /** Both cover only the app this token belongs to. */
  exportMyData = () => this.call<Record<string, unknown>>('GET', '/v1/me/export');
  eraseMyData = () => this.call<{ deleted: Record<string, number> }>('POST', '/v1/me/erase', { confirm: 'ERASE' });

  /** Registers a device key for change notices; see src/client/nostr.ts. The secret key stays on the device. */
  registerDevice = (pubkey: string, label: string) => this.call<{ servicePubkey: string; relays: string[] }>('POST', '/v1/me/devices', { pubkey, label });
  listDevices = () => this.call<Items<Device>>('GET', '/v1/me/devices');
  removeDevice = (pubkey: string) => this.call<void>('DELETE', `/v1/me/devices/${pubkey}`);

  workspace(ws: string) {
    const at = <T>(method: string, path: string, body?: unknown) => this.call<T>(method, `/v1/workspaces/${ws}${path}`, body);
    return {
      addMember: (userId: string) => at<void>('POST', '/members', { userId }),
      createEntity: (e: { type: EntityType; projectId?: string; level?: Level; data: object; sourceIds?: string[] }) => at<Json<Entity>>('POST', '/entities', e),
      getEntity: (id: string) => at<Json<Entity>>('GET', `/entities/${id}`),
      listEntities: (q: Paging & { type?: EntityType; projectId?: string } = {}) => at<Paged<Entity>>('GET', `/entities?${query(q)}`),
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
      getMemory: (id: string) => at<Json<Memory>>('GET', `/memories/${id}`),
      listMemories: (projectId: string, q: Paging = {}) => at<Paged<Memory>>('GET', `/memories?${query({ ...q, projectId })}`),
      extractMemories: (sourceId: string) => at<{ status: 'queued' | 'succeeded' }>('POST', `/sources/${sourceId}/extract-memories`),
      listCandidates: (projectId: string) => at<Items<Candidate>>('GET', `/memory-candidates?${query({ projectId })}`),
      decideCandidate: (id: string, choice: 'accept' | 'reject', content?: string) => at<Json<Memory> | undefined>('POST', `/memory-candidates/${id}/decide`, { choice, content }),
      searchMemories: (projectId: string, query: string, limit?: number) => at<Items<Memory>>('POST', '/memories/search', { projectId, query, limit }),
      forget: (id: string) => at<void>('DELETE', `/memories/${id}`),
      listWorkflows: () => at<Items<Workflow>>('GET', '/workflows'),
      startRun: (r: { workflowId?: string; documentId: string; sourceIds: string[]; instruction: string; idempotencyKey: string }) => at<Run>('POST', '/runs', r),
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
