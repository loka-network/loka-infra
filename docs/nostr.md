# Nostr and protocol

**Status: only the encryption and signing of events is implemented and tested (`src/runtime/nostr.ts`). No relay is connected.**

## Scope

Nostr carries messages between devices and organizations. It is not the internal database, job queue or ledger.

| Allowed | Not allowed |
|---|---|
| Encrypted change notices | Text of chats, documents or memories |
| Public agent profiles and service listings | Titles, summaries, embeddings |
| Tasks and results between organizations (encrypted) | Credit, account or order data |
| Asset statements approved for publication | Task heartbeats, internal state |

Once published, there is no guarantee that every relay will delete an event. Publish as little as possible.

## LOKA-01 Change notice (draft)

Tells a user's other devices that an item changed. The device then fetches it through the API, where access is checked again.

```json
{
  "kind": 30078,
  "tags": [["d", "<random value>"]],
  "content": "<NIP-44 encrypted content>"
}
```

Decrypted content:

```json
{ "v": 1, "resource": "entity", "id": "<uuid>", "version": 7 }
```

- Uses the generic application data kind from [NIP-78](https://github.com/nostr-protocol/nips/blob/master/78.md), so no new kind number is needed.
- `d` must be random because relays can read it.
- Notices can be lost, repeated or reordered. Receivers rely on `version` and catch up through the API from time to time.
- Relays still see the sender's public key and the time. NIP-44 has no forward secrecy, so the content holds only an id and a version.

## LOKA-02 Tasks between organizations (not started)

The official repository marks NIP-90 as unrecommended and suggests small, use-case-specific standards instead. We will define this format once there is a first external partner.

## When to submit a NIP

The official criteria ask for a full implementation in at least two clients and one relay, where applicable. We will prove the format in our own products first.
