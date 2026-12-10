# Quick Action: Detect Message Client Device (`/device`)

Identify whether a quoted or target message was sent from iOS, Android, WhatsApp Web, or Desktop.

## Launch Syntax
`/device messageId="quoted"`

## Combines
- **Tools / Operations**: `whatsapp_operation:detect_device`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `messageId` (optional; default: "quoted"): quoted (default), latest, or messageId.

```json quick-action
{
  "slug": "device",
  "command": "/device",
  "title": "Detect Message Client Device",
  "description": "Identify whether a quoted or target message was sent from iOS, Android, WhatsApp Web, or Desktop.",
  "combines": {
    "tools": [
      "whatsapp_operation:detect_device"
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
      "name": "messageId",
      "required": false,
      "default": "quoted",
      "description": "quoted (default), latest, or messageId."
    }
  ],
  "steps": [
    {
      "alias": "detected",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "detect_device",
        "jid": "{{chatId}}",
        "messageId": "{{messageId|quoted}}"
      }
    }
  ]
}
```
