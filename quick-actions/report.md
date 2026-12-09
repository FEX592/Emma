# Quick Action: Report WhatsApp Message, Group, or User (`/report`)

Send a WhatsApp report signal for a quoted message, or for the target group/user JID.

## Launch Syntax
`/report reason="spam" target=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:report_whatsapp`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `reason` (optional; default: "spam"): Report reason (default: spam).
- `target` (optional): Optional target phone number or JID (defaults to current chat).

```json quick-action
{
  "slug": "report",
  "command": "/report",
  "title": "Report WhatsApp Message, Group, or User",
  "description": "Send a WhatsApp report signal for a quoted message, or for the target group/user JID.",
  "combines": {
    "tools": [
      "whatsapp_operation:report_whatsapp"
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
      "name": "reason",
      "required": false,
      "default": "spam",
      "description": "Report reason (default: spam)."
    },
    {
      "name": "target",
      "required": false,
      "description": "Optional target phone number or JID (defaults to current chat)."
    }
  ],
  "steps": [
    {
      "alias": "reported",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "report_whatsapp",
        "jid": "{{target|}}",
        "reason": "{{reason|spam}}",
        "messageId": "{{quotedMessageId|}}"
      }
    }
  ]
}
```
