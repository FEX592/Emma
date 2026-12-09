# Quick Action: Inspect Current Group Info (`/ginfo`)

Fetch metadata (subject, owner, member count, announcement mode, description) for the current WhatsApp group.

## Launch Syntax
`/ginfo`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_metadata`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- None (takes runtime context like `chatId` / `triggerMessageId` automatically).

```json quick-action
{
  "slug": "ginfo",
  "command": "/ginfo",
  "title": "Inspect Current Group Info",
  "description": "Fetch metadata (subject, owner, member count, announcement mode, description) for the current WhatsApp group.",
  "combines": {
    "tools": [
      "whatsapp_operation:group_metadata"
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
      "alias": "info",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_metadata",
        "jid": "{{chatId}}"
      }
    }
  ]
}
```
