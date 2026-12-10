# Quick Action: Resolve WhatsApp Channel JID (`/channeljid`)

Look up a WhatsApp channel JID and live newsletter metadata from a whatsapp.com/channel link or code.

## Launch Syntax
`/channeljid inviteCode=<required>`

## Combines
- **Tools / Operations**: `whatsapp_operation:newsletter_action`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `inviteCode` (required): Channel invite URL or invite code.

```json quick-action
{
  "slug": "channeljid",
  "command": "/channeljid",
  "title": "Resolve WhatsApp Channel JID",
  "description": "Look up a WhatsApp channel JID and live newsletter metadata from a whatsapp.com/channel link or code.",
  "combines": {
    "tools": [
      "whatsapp_operation:newsletter_action"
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
      "name": "inviteCode",
      "required": true,
      "description": "Channel invite URL or invite code."
    }
  ],
  "steps": [
    {
      "alias": "info",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "newsletter_action",
        "action": "info",
        "inviteCode": "{{inviteCode}}"
      }
    }
  ]
}
```
