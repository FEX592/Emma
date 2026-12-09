# Quick Action: Set Own WhatsApp Name (`/setname`)

Update EMMA's own WhatsApp push/profile display name.

## Launch Syntax
`/setname name=<required>`

## Combines
- **Tools / Operations**: `whatsapp_operation:update_profile`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `name` (required): New WhatsApp profile display name.

```json quick-action
{
  "slug": "setname",
  "command": "/setname",
  "title": "Set Own WhatsApp Name",
  "description": "Update EMMA's own WhatsApp push/profile display name.",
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
      "name": "name",
      "required": true,
      "description": "New WhatsApp profile display name."
    }
  ],
  "steps": [
    {
      "alias": "updated",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "update_profile",
        "name": "{{name}}"
      }
    }
  ]
}
```
