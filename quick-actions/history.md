# Quick Action: Fetch Chat Message History (`/history`)

Request older message history sync batches for the current chat from WhatsApp servers.

## Launch Syntax
`/history count="20" messageId=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:account_action`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `count` (optional; default: "20"): Number of older messages to request (1-50).
- `messageId` (optional): Optional anchor messageId; defaults to latest cached key.

```json quick-action
{
  "slug": "history",
  "command": "/history",
  "title": "Fetch Chat Message History",
  "description": "Request older message history sync batches for the current chat from WhatsApp servers.",
  "combines": {
    "tools": [
      "whatsapp_operation:account_action"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/utilities.md"
    ]
  },
  "parameters": [
    {
      "name": "count",
      "required": false,
      "default": "20",
      "description": "Number of older messages to request (1-50)."
    },
    {
      "name": "messageId",
      "required": false,
      "description": "Optional anchor messageId; defaults to latest cached key."
    }
  ],
  "steps": [
    {
      "alias": "history",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "account_action",
        "action": "fetch_history",
        "jid": "{{chatId}}",
        "count": "{{count|20}}",
        "messageId": "{{messageId|}}"
      }
    }
  ]
}
```
