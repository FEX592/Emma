# Quick Action: Archive or Unarchive Chat (`/archive`)

Archive or unarchive the current WhatsApp chat thread.

## Launch Syntax
`/archive mode="archive"`

## Combines
- **Tools / Operations**: `whatsapp_operation:chat_modify`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/chat-state.md`

## Parameters
- `mode` (optional; default: "archive"): archive (default) or unarchive.

```json quick-action
{
  "slug": "archive",
  "command": "/archive",
  "title": "Archive or Unarchive Chat",
  "description": "Archive or unarchive the current WhatsApp chat thread.",
  "combines": {
    "tools": [
      "whatsapp_operation:chat_modify"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/chat-state.md"
    ]
  },
  "parameters": [
    {
      "name": "mode",
      "required": false,
      "default": "archive",
      "description": "archive (default) or unarchive."
    }
  ],
  "steps": [
    {
      "alias": "archived",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "chat_modify",
        "jid": "{{chatId}}",
        "chatAction": "{{mode|archive}}"
      }
    }
  ]
}
```
