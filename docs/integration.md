# Workspace integration guide

These examples use `lokachat` and `lokaword` as workspace app IDs. For LokaWorld OAuth or LokaChat grant management, follow the [Twin guide](twin.md).

## Access tokens

This layer does not manage accounts. It verifies a JWT issued by your account service (HS256, signed with `AUTH_JWT_SECRET`):

```json
{ "sub": "the user's shared id", "app": "lokachat", "exp": 1798761600 }
```

- The same person **must have the same `sub`** in both apps. Nothing can be shared otherwise.
- `app` must be set by each app's backend, never by the browser. Isolation between apps depends on it.
- Keep the signing secret on servers only.

## Client

```ts
import { LokaClient } from './src/client/index.ts';

const loka = new LokaClient('http://localhost:8787', () => getToken());
const ws = loka.workspace(workspaceId);
```

The client ships with this repository and is not published to npm yet. CORS is not enabled, so call the API from your backend.

## Chat workspace client

```ts
// 1. The user creates a project
const project = await ws.createEntity({ type: 'project', data: { name: 'Project A' } });

// 2. On "create a document from this chat", send only the selected messages
const source = await ws.addSource({ projectId: project.id, externalId: messageId, content: text });

// 3. The first time only: ask the user, then create the grant
await ws.grant({ projectId: project.id, toApp: 'lokaword', purposes: ['view', 'ai.draft'], maxLevel: 'L2' });
```

To let AI propose memories:

```ts
await ws.grant({ projectId: project.id, toApp: 'lokachat', purposes: ['ai.memory'], maxLevel: 'L2' }); // once
await ws.extractMemories(source.id);

const { items } = await ws.listCandidates(project.id); // show them to the user
await ws.decideCandidate(items[0].id, 'accept');
```

## Document workspace client

```ts
const doc = await ws.createEntity({ type: 'document', projectId, level: 'L2', data: { title: 'Proposal' } });

const run = await ws.startRun({
  documentId: doc.id,
  sourceIds: [source.id],
  instruction: 'Write a project proposal',
  idempotencyKey: crypto.randomUUID(), // new for each click, the same for network retries
});

const state = await ws.getRun(run.id); // poll every second or two until succeeded or failed
await ws.decide(state.suggestion!.id, 'accept');
```

## Change notices on a device

```ts
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { watchChanges } from './src/client/nostr.ts';

const secretKey = generateSecretKey(); // once per device; keep it in the device's secure storage
const { relays, servicePubkey } = await loka.registerDevice(getPublicKey(secretKey), 'My phone');

const watch = watchChanges({
  relays, servicePubkey, secretKey,
  onChange: async ({ resource, workspaceId, id }) => {
    // Fetch the item through the API. On 403 or 404, delete the local copy.
  },
});
```

Notices are hints: they can repeat, arrive late or, rarely, be lost. Reload the list when the app starts.

## Endpoints

These paths start with `/v1/workspaces/:ws`.

| Method | Path | Purpose |
|---|---|---|
| POST | `/members` | Add a member (owner only) |
| POST, GET | `/entities` | Create, list |
| GET, PATCH | `/entities/:id` | Read, change. Changes need `baseVersion` |
| GET | `/entities/:id/conflicts` | Open conflicts |
| POST | `/conflicts/:id/resolve` | `apply` or `discard` |
| POST | `/relations` | Link two entities |
| GET | `/entities/:id/relations` | List links |
| POST | `/sources` | Save selected text |
| DELETE | `/sources/:id` | Delete it |
| POST | `/sources/:id/extract-memories` | Ask AI to propose memories |
| GET | `/memory-candidates?projectId=` | Proposed memories |
| POST | `/memory-candidates/:id/decide` | `accept` (optionally with edited `content`) or `reject` |
| POST, GET | `/grants` | Create, list |
| DELETE | `/grants/:id` | Revoke |
| POST, GET | `/memories` | Create, list |
| POST | `/memories/search` | Search |
| GET | `/memories/:id` | Read one. Corrected memories return 404 |
| DELETE | `/memories/:id` | Delete permanently |
| GET | `/workflows` | Discover available workflows |

| POST | `/runs` | Start a run |
| GET | `/runs/:id` | Progress and suggestion |
| POST | `/suggestions/:id/decide` | `accept` or `reject` |

Outside a workspace:

| Method | Path | Purpose |
|---|---|---|
| POST | `/v1/workspaces` | Create a workspace |
| GET, POST | `/v1/me/devices` | List, register a device for change notices |
| DELETE | `/v1/me/devices/:pubkey` | Remove a device |
| GET | `/v1/me/export` | Export the user's data in this app |
| POST | `/v1/me/erase` | Delete the user's private data in this app. Body: `{ "confirm": "ERASE" }` |

`GET /entities` and `GET /memories` are paged with `limit` (up to 200) and `cursor`. A page may hold fewer items than requested because hidden items are removed, so continue until `nextCursor` is `null`.

## Errors to handle

Errors look like `{ "error": { "code", "message", "details" } }`.

| Status | Code | What the app should do |
|---|---|---|
| 401 | `unauthorized` | Get a new token |
| 403 | `forbidden` with reason `no_grant` | Send the user to the app that holds the data to grant access |
| 409 | `conflict` | Show both versions and let the user choose |
| 404 | `nostr_disabled` | Change notices are off on this server; load data normally |
| 409 | `level_too_low` | Use an L2 document |
| 429 | `daily_limit_reached` | Tell the user to try again tomorrow. Limits reset at 00:00 UTC |
