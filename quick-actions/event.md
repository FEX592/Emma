# Quick Action: Send Native WhatsApp Event (`/event`)

Create and send an interactive native WhatsApp Event invitation card (with optional call scheduling).

## Launch Syntax
`/event name=<required> startDate=<optional> duration="1h" address=<optional> description=<optional> callType=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:send_event`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/messages-send.md`

## Parameters
- `name` (required): Event title.
- `startDate` (optional): ISO start timestamp (defaults to +1h).
- `duration` (optional; default: "1h"): Duration (e.g. 30m, 1h, 2h).
- `address` (optional): Event venue/address.
- `description` (optional): Event description.
- `callType` (optional): Optional scheduled call type (audio or video).

```json quick-action
{
  "slug": "event",
  "command": "/event",
  "title": "Send Native WhatsApp Event",
  "description": "Create and send an interactive native WhatsApp Event invitation card (with optional call scheduling).",
  "combines": {
    "tools": [
      "whatsapp_operation:send_event"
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
      "name": "name",
      "required": true,
      "description": "Event title."
    },
    {
      "name": "startDate",
      "required": false,
      "description": "ISO start timestamp (defaults to +1h)."
    },
    {
      "name": "duration",
      "required": false,
      "default": "1h",
      "description": "Duration (e.g. 30m, 1h, 2h)."
    },
    {
      "name": "address",
      "required": false,
      "description": "Event venue/address."
    },
    {
      "name": "description",
      "required": false,
      "description": "Event description."
    },
    {
      "name": "callType",
      "required": false,
      "description": "Optional scheduled call type (audio or video)."
    }
  ],
  "steps": [
    {
      "alias": "sent",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "send_event",
        "jid": "{{chatId}}",
        "asIcs": false,
        "name": "{{name}}",
        "startDate": "{{startDate|}}",
        "duration": "{{duration|1h}}",
        "address": "{{address|}}",
        "description": "{{description|}}",
        "callType": "{{callType|}}"
      }
    }
  ]
}
```
