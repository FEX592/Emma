# Quick Action: Interact with WhatsApp Status (`/status-action`)

View, like, or comment on a quoted or recent WhatsApp status or group status.

## Launch Syntax
`/status-action action="like" emoji="❤️"`

## Combines
- **Tools / Operations**: `whatsapp_operation:status_action`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/messages-send.md`

## Parameters
- `action` (optional; default: "like"): Action: view, like (default), comment, view_group, or like_group.
- `emoji` (optional; default: "❤️"): Reaction emoji (or comment text via text=...).

```json quick-action
{
  "slug": "status-action",
  "command": "/status-action",
  "title": "Interact with WhatsApp Status",
  "description": "View, like, or comment on a quoted or recent WhatsApp status or group status.",
  "combines": {
    "tools": [
      "whatsapp_operation:status_action"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/messages-send.md"
    ]
  },
  "parameters": [
    {
      "name": "action",
      "required": false,
      "default": "like",
      "description": "Action: view, like (default), comment, view_group, or like_group."
    },
    {
      "name": "emoji",
      "required": false,
      "default": "❤️",
      "description": "Reaction emoji (or comment text via text=...)."
    }
  ],
  "steps": [
    {
      "alias": "done",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "status_action",
        "jid": "{{chatId}}",
        "messageId": "{{quotedMessageId|latest}}",
        "action": "{{action|like}}",
        "emoji": "{{emoji|❤️}}",
        "text": "{{text|}}"
      }
    }
  ]
}
```
