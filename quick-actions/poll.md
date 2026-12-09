# Quick Action: Send WhatsApp Poll (`/poll`)

Create and send a native WhatsApp poll in the current chat.

## Launch Syntax
`/poll question=<required> options=<required> selectableCount="1"`

## Combines
- **Tools / Operations**: `whatsapp_operation:send_poll`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/messages-send.md`

## Parameters
- `question` (required): Poll question title.
- `options` (required): Poll choices separated by | or commas (e.g. "Yes|No|Maybe").
- `selectableCount` (optional; default: "1"): Maximum choices allowed per voter (default 1).

```json quick-action
{
  "slug": "poll",
  "command": "/poll",
  "title": "Send WhatsApp Poll",
  "description": "Create and send a native WhatsApp poll in the current chat.",
  "combines": {
    "tools": [
      "whatsapp_operation:send_poll"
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
      "name": "question",
      "required": true,
      "description": "Poll question title."
    },
    {
      "name": "options",
      "required": true,
      "description": "Poll choices separated by | or commas (e.g. \"Yes|No|Maybe\")."
    },
    {
      "name": "selectableCount",
      "required": false,
      "default": "1",
      "description": "Maximum choices allowed per voter (default 1)."
    }
  ],
  "steps": [
    {
      "alias": "poll",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "send_poll",
        "jid": "{{chatId}}",
        "question": "{{question}}",
        "options": "{{options}}",
        "selectableCount": "{{selectableCount|1}}"
      }
    }
  ]
}
```
