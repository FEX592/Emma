# Quick Action: Remove Own Profile Picture (`/delpp`)

Remove EMMA's own WhatsApp profile picture.

## Launch Syntax
`/delpp`

## Combines
- **Tools / Operations**: `whatsapp_operation:remove_profile_picture`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- None (takes runtime context like `chatId` / `triggerMessageId` automatically).

```json quick-action
{
  "slug": "delpp",
  "command": "/delpp",
  "title": "Remove Own Profile Picture",
  "description": "Remove EMMA's own WhatsApp profile picture.",
  "combines": {
    "tools": [
      "whatsapp_operation:remove_profile_picture"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/utilities.md"
    ]
  },
  "parameters": [],
  "steps": [
    {
      "alias": "removed",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "remove_profile_picture",
        "jid": "self"
      }
    }
  ]
}
```
