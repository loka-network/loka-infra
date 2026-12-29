# Nostr 与协议

**当前状态：只实现并测试了事件的加密和签名（`src/runtime/nostr.ts`），还没有连接任何 Relay。**

## 边界

Nostr 只负责跨设备、跨组织的交换，不做内部数据库、任务队列或账本。

| 可以放 | 不能放 |
|---|---|
| 加密的更新通知 | 聊天、文档、记忆的正文 |
| 公开的 Agent 名片、服务目录 | 标题、摘要、向量 |
| 跨组织的任务请求和结果（加密） | 信用、账户、订单数据 |
| 获准公开的资产声明 | 任务心跳、内部状态 |

事件发出后无法保证所有 Relay 都会删除，所以能不发就不发。

## LOKA-01 更新通知（草案）

告诉用户自己的其他设备"某条数据有更新"。设备收到后仍要通过 API 取内容，并重新检查权限。

```json
{
  "kind": 30078,
  "tags": [["d", "<随机值>"]],
  "content": "<NIP-44 加密后的内容>"
}
```

解密后：

```json
{ "v": 1, "resource": "entity", "id": "<uuid>", "version": 7 }
```

- 使用 [NIP-78](https://github.com/nostr-protocol/nips/blob/master/78.md) 的通用应用数据 kind，不占用新编号。
- `d` 必须是随机值，因为 Relay 能看到它。
- 通知可能丢失、重复或乱序。接收方以 `version` 为准，并定期通过 API 补齐。
- Relay 仍能看到发送者公钥和时间。NIP-44 也没有前向保密，所以内容只放 id 和版本号。

## LOKA-02 跨组织任务（未开始）

NIP-90 已被官方仓库标为 unrecommended，建议改用针对具体场景的小规范。等有第一个真实的外部合作方时再定义。

可以参考 Buzz 仓库里的草案，它们不是 Nostr 官方标准：[Agent 授权](https://github.com/block/buzz/blob/main/docs/nips/NIP-OA.md)、[Agent 记忆](https://github.com/block/buzz/blob/main/docs/nips/NIP-AE.md)。

## 什么时候提交正式 NIP

官方要求在适用时至少有两个客户端和一个 Relay 完整实现。先在自己的产品里用稳，再考虑提交。
