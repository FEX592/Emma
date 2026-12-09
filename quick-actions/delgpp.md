# Quick Action: Remove Group Profile Picture (`/delgpp`)

Remove the profile picture of the current WhatsApp group.

## Launch Syntax
`/delgpp`

## Combines
- **Tools / Operations**: `whatsapp_operation:remove_profile_picture`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- None (takes runtime context like `chatId` / `triggerMessageId` automatically).

```json quick-action
{
  "slug": "delgpp",
  "command": "/delgpp",
  "title": "Remove Group Profile Picture",
  "description": "Remove the profile picture of the current WhatsApp group.",
  "combines": {
    "tools": [
      "whatsapp_operation:remove_profile_picture"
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
      "alias": "removed",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "remove_profile_picture",
        "jid": "{{chatId}}"
      }
    }
  ]
}
```
