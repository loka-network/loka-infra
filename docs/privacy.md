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

- Grants must be created in the app that holds the data. LokaWord cannot give itself access to LokaChat.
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

- Change notices contain ids, a version and whether the item was deleted. They never contain titles or text, and are sent only to devices whose user could open the item in that app at that moment.
- Relays see the recipient's public key, the size, and when they received the message. They do not see the sender or the content.
- Notices are not written to the access log, because nobody has read the item yet. Fetching it through the API is logged.
- Partner tasks use only the text the partner sent. They cannot reach workspaces, documents or memories. The text is deleted from our database when the task ends.

## Agent safety

- Agents in this framework **have no tools**. They cannot browse, send messages or edit documents.
- Material is separated from instructions, and the model is told to ignore instructions inside it. This lowers the risk of prompt injection but does not remove it, which is why the user confirms every result.
- With an external model, content is sent to that provider. Check its retention and training policy before launch.

## Access log

`access_log` records who accessed which item, from which app, for what purpose, and whether it was allowed. It never contains content. There is no screen for users to view it yet.
