# Quick Action: Lock Group Chat and Info (`/lockgc`)

Lock both group messaging (announcement mode) and group info edits to admins only.

## Launch Syntax
`/lockgc`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_update`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- None (takes runtime context like `chatId` / `triggerMessageId` automatically).

```json quick-action
{
  "slug": "lockgc",
  "command": "/lockgc",
  "title": "Lock Group Chat and Info",
  "description": "Lock both group messaging (announcement mode) and group info edits to admins only.",
  "combines": {
    "tools": [
      "whatsapp_operation:group_update"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/groups.md"
    ]
  },
  "parameters": [],
  "steps": [
    {
      "alias": "locked",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_update",
        "jid": "{{chatId}}",
        "groupAction": "lock_all"
      }
    }
  ]
}
```
