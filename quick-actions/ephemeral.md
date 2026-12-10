# Quick Action: Set Group Disappearing Timer (`/ephemeral`)

Enable or disable disappearing messages in the current WhatsApp group (e.g. 24h, 7d, 90d, off).

## Launch Syntax
`/ephemeral duration="7d"`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_update`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- `duration` (optional; default: "7d"): Duration (24h, 7d, 90d, off, or seconds).

```json quick-action
{
  "slug": "ephemeral",
  "command": "/ephemeral",
  "title": "Set Group Disappearing Timer",
  "description": "Enable or disable disappearing messages in the current WhatsApp group (e.g. 24h, 7d, 90d, off).",
  "combines": {
    "tools": [
      "whatsapp_operation:group_update"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/groups.md"
    ]
  },
  "parameters": [
    {
      "name": "duration",
      "required": false,
      "default": "7d",
      "description": "Duration (24h, 7d, 90d, off, or seconds)."
    }
  ],
  "steps": [
    {
      "alias": "updated",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_update",
        "jid": "{{chatId}}",
        "groupAction": "ephemeral",
        "duration": "{{duration|7d}}"
      }
    }
  ]
}
```
