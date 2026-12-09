# Quick Action: Leave Current Group (`/leave-group`)

Leave the current WhatsApp group.

## Launch Syntax
`/leave-group`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_update`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- None (takes runtime context like `chatId` / `triggerMessageId` automatically).

```json quick-action
{
  "slug": "leave-group",
  "command": "/leave-group",
  "title": "Leave Current Group",
  "description": "Leave the current WhatsApp group.",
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
      "alias": "left",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_update",
        "jid": "{{chatId}}",
        "groupAction": "leave"
      }
    }
  ]
}
```
