# Quick Action: Send ICS Calendar Invite (`/ics`)

Generate and send a standard .ics calendar event file into the current chat.

## Launch Syntax
`/ics name=<required> startDate=<optional> duration="1h" address=<optional> description=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:send_event`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/messages-send.md`

## Parameters
- `name` (required): Calendar event title.
- `startDate` (optional): ISO start timestamp (defaults to +1h).
- `duration` (optional; default: "1h"): Duration (e.g. 30m, 1h, 2h).
- `address` (optional): Event location/address.
- `description` (optional): Event notes/description.

```json quick-action
{
  "slug": "ics",
  "command": "/ics",
  "title": "Send ICS Calendar Invite",
  "description": "Generate and send a standard .ics calendar event file into the current chat.",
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
      "description": "Calendar event title."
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
      "description": "Event location/address."
    },
    {
      "name": "description",
      "required": false,
      "description": "Event notes/description."
    }
  ],
  "steps": [
    {
      "alias": "sent",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "send_event",
        "jid": "{{chatId}}",
        "asIcs": true,
        "name": "{{name}}",
        "startDate": "{{startDate|}}",
        "duration": "{{duration|1h}}",
        "address": "{{address|}}",
        "description": "{{description|}}"
      }
    }
  ]
}
```
