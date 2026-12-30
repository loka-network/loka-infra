# Nostr and protocol

**Status: implemented and tested against a local relay, including one that requires login. Not yet tested with a deployed relay.** It is off until `NOSTR_RELAYS` and `NOSTR_SECRET_KEY` are set.

The settings above apply only to Infra. [LokaChat’s relay client](https://github.com/maoaixiao1314/lokachat-frontend/blob/d138ebd5188f9a917569a21ceb211b823230b584/src/nostr/nostrClient.ts) has independent publication paths. Review enabled relays and exposed room, sender and timing metadata separately before rollout.

## Scope

Nostr carries messages between devices and organizations. It is not the internal database, job queue or ledger.

| Allowed | Not allowed |
|---|---|
| Encrypted change notices | Text of chats, documents or memories from a workspace |
| Tasks and results between organizations (encrypted) | Titles, summaries, embeddings |
| A public listing of our agent | Credit, account or order data |
| | Task heartbeats, internal state |

There is no guarantee that every relay deletes an event, even after it expires. Publish as little as possible.

```mermaid
sequenceDiagram
  participant A as API
  participant K as Worker
  participant R as Relay
  participant D as Device
  participant P as Partner

  A->>A: Save change and job together
  K->>K: Which devices may see this item?
  K->>R: Encrypted notice, id only
  R->>D: Deliver now or when online
  D->>A: Fetch item, access checked again

  P->>R: Encrypted task
  R->>K: Deliver
  K->>K: Known partner? Within limit? New?
  K->>R: Encrypted result
  R->>P: Deliver
```

## Message envelope

Private messages use the standard [NIP-59](https://github.com/nostr-protocol/nips/blob/master/59.md) gift wrap (kind 1059) with [NIP-44](https://github.com/nostr-protocol/nips/blob/master/44.md) encryption.

- Relays see the recipient's key, the size and a blurred time. The sender is hidden.
- The inner event has kind 78 ([NIP-78](https://github.com/nostr-protocol/nips/blob/master/78.md)) and a `d` tag with the message type, for example `loka/change/1`. The number is the version.
- Envelopes ask relays to delete them after about a week ([NIP-40](https://github.com/nostr-protocol/nips/blob/master/40.md)).
- An inner event may be up to 40,000 bytes.
- NIP-44 has no forward secrecy: whoever steals a secret key can read old messages stored for it.

Because timestamps are blurred by up to two days, receivers must always read the last three days and skip what they have already seen. Resuming from the last timestamp, as many libraries do, loses messages.

## LOKA-01 Change notice

```json
{ "resource": "entity", "workspaceId": "<uuid>", "id": "<uuid>", "version": 7 }
```

`resource` is `entity` or `memory`. Memories have no `version`. `deleted: true` means the item is gone.

The receiver accepts notices only from the service key it got at registration, then fetches the item through the API. Erasing an account, or losing access to an item, sends no notice.

## LOKA-02 Tasks between organizations

Request, type `loka/task-request/1`:

```json
{ "taskId": "<uuid>", "instruction": "Summarize this text", "input": "..." }
```

Result, type `loka/task-result/1`:

```json
{ "taskId": "<uuid>", "status": "succeeded", "output": "..." }
```

```json
{ "taskId": "<uuid>", "status": "failed", "code": "daily_limit_reached" }
```

- Only keys listed in `NOSTR_PARTNERS` are served. Others get no answer.
- Repeating a `taskId` does not run the task again. Requests older than 24 hours are ignored.
- Failure codes: `daily_limit_reached`, `result_too_large`, `not_allowed`, `retries_exhausted`.
- There is no payment yet.

Partners can use `requestTask` from `src/client/nostr.ts`.

## LOKA-03 Agent listing

`npm run announce` publishes a **public** [NIP-89](https://github.com/nostr-protocol/nips/blob/master/89.md) entry (kind 31990) with our agent's name and description. Nothing is published automatically.

## Running a relay

- Use a relay that requires login ([NIP-42](https://github.com/nostr-protocol/nips/blob/master/42.md)) and serves gift wraps only to their recipient. Otherwise anyone can see which keys receive messages, and how often.
- Allow at least 512 KB per message.
- With several relays, a message counts as sent once one of them accepts it. Devices listen on all of them.
- A relay may limit how many stored events one query returns. A device that was offline should reload its data through the API.

## When to submit a NIP

NIP-90, the earlier standard for paid agent work, is marked unrecommended in favor of small, use-case-specific standards. LOKA-02 follows that advice.

The official criteria ask for a full implementation in at least two clients and one relay, where applicable. Kind 78 is meant for private application data, so an open standard would also need its own kind number. We will prove the format with a real partner first.
