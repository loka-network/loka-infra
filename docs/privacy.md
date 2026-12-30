# Privacy and access

## What the platform can see

**This version is not end-to-end encrypted.** Content is stored as plain text in Postgres, and anyone with database access can read it. In production, encrypt the disks, restrict database access, and tell users the truth about it.

An end-to-end encrypted private space is planned for after the mobile app ships. Cloud AI will not be able to use its content by default.

## Data levels

| Level | Meaning | Who can see it |
|---|---|---|
| L0 | Could be public | Workspace members |
| L1 | Shared in the workspace | Workspace members |
| L2 | Private | **Only the owner** |
| L3 | Private keys, ID documents, accounts, credit data | **Not accepted**: the API and the database both reject it |

- Sources and memories default to L2. Entities default to L1.
- Data derived from sources inherits their highest level. It cannot be lowered.
- Private sources cannot be used for an L1 document, because that would expose them to colleagues.

The system trusts the level the app declares. **It does not detect sensitive content by itself**, so apps must not submit L3 data under a lower level.

## Grants: approve once, then automatic

| Situation | Grant needed? |
|---|---|
| A person works in the app the data came from | No |
| Another app reads the data | Yes |
| Any AI processing, even inside the same app | Yes |

A grant states the **project, source app, target app, purpose, highest level and expiry**. If any part does not match, access is denied.

| Purpose | Allows |
|---|---|
| `view` | Showing data in another app |
| `ai.draft` | Using data to draft documents |
| `ai.memory` | Letting AI propose memories from a source |

- Grants must be created in the app that holds the data. The document client cannot give itself access to LokaChat.
- Users can revoke a grant from any app. It takes effect on the next read.
- Revoking does not delete what was already generated.

All rules live in one function in `src/core/policy.ts`.

## Memories proposed by AI

AI never stores a memory on its own. It creates candidates, and the user accepts, edits or rejects each one.

## Exchange isolation

Data cannot move between the exchange and the other apps **in either direction**, whatever grants exist. Opening this requires a code change and legal approval first.

## Export and deletion

| Action | Effect |
|---|---|
| Delete a memory | Physically deleted with the versions it replaced, and removed from the index |
| Delete a source | Physically deleted with its candidates. Runs using it fail |
| `GET /v1/me/export` | Returns everything the user owns in the current app |
| `POST /v1/me/erase` | Deletes the user's private data in the current app |
| Expiry | Expired data is unreadable at once and deleted by the hourly cleanup |

- Export and erasure cover **one app per call**, so an app cannot read or destroy another app's data. To close an account, call erase once for each app.
- Erasure keeps L0 and L1 items because colleagues rely on them, and the access log because it contains no content. A private project stays while another app still has items in it.
- **Documents and memories generated from a deleted source are not deleted automatically.** The interface must tell the user.
- Backups are outside this system. Their retention period must be part of the privacy policy.

## What leaves through Nostr

[Change notices](nostr.md) carry identifiers. Treat a notice as a hint and fetch current content through the authorized API. A queued recipient snapshot can become stale. Partner tasks can carry instructions, input and results inside encrypted envelopes. Relays can observe delivery timing and retain copies. Public agent listings require a separate publication step.

## Agent safety

Workspace document tools read selected sources and project memories. They cannot call the Twin registry. The optional Twin selector can read delegated summaries. Its reviewer sees a shortlist and cannot fetch more context. The bridge rechecks selected IDs against fresh context before returning them. A partner receives the payload of its assigned task.

Provider calls can disclose authorized text to the configured inference service. Review provider retention and logging before enabling real traffic. Document approval, memory acceptance and delegated report storage have separate consent paths.

## Access log

`access_log` records who accessed which item, from which app, for what purpose, and whether it was allowed. It never contains content. There is no screen for users to view it yet.
