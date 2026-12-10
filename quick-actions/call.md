# Quick Action: Send Call Button Message (`/call`)

Send a WhatsApp interactive tap-to-call CTA button message for a given phone number.

## Launch Syntax
`/call phoneNumber=<required> label=<optional> text=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:send_call_button`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/messages-send.md`

## Parameters
- `phoneNumber` (required): Phone number with country code to call.
- `label` (optional): Button label text.
- `text` (optional): Message body above the call button.

```json quick-action
{
  "slug": "call",
  "command": "/call",
  "title": "Send Call Button Message",
  "description": "Send a WhatsApp interactive tap-to-call CTA button message for a given phone number.",
  "combines": {
    "tools": [
      "whatsapp_operation:send_call_button"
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
      "name": "phoneNumber",
      "required": true,
      "description": "Phone number with country code to call."
    },
    {
      "name": "label",
      "required": false,
      "description": "Button label text."
    },
    {
      "name": "text",
      "required": false,
      "description": "Message body above the call button."
    }
  ],
  "steps": [
    {
      "alias": "sent",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "send_call_button",
        "jid": "{{chatId}}",
        "phoneNumber": "{{phoneNumber}}",
        "label": "{{label|}}",
        "text": "{{text|}}"
      }
    }
  ]
}
```
