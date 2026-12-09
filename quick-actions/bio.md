# Quick Action: Set Own WhatsApp Bio (`/bio`)

Update EMMA's own WhatsApp About / status bio text.

## Launch Syntax
`/bio status=<required>`

## Combines
- **Tools / Operations**: `whatsapp_operation:update_profile`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `status` (required): New WhatsApp About/status text.

```json quick-action
{
  "slug": "bio",
  "command": "/bio",
  "title": "Set Own WhatsApp Bio",
  "description": "Update EMMA's own WhatsApp About / status bio text.",
  "combines": {
    "tools": [
      "whatsapp_operation:update_profile"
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
      "name": "status",
      "required": true,
      "description": "New WhatsApp About/status text."
    }
  ],
  "steps": [
    {
      "alias": "updated",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "update_profile",
        "status": "{{status}}"
      }
    }
  ]
}
```
