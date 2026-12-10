# Quick Action: Manage Business Profile (`/bizupdate`)

Fetch or update your WhatsApp Business profile (description, email, address, websites).

## Launch Syntax
`/bizupdate action="profile_get" description=<optional> email=<optional> address=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:business_action`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `action` (optional; default: "profile_get"): profile_get (default) or profile_update.
- `description` (optional): Business description.
- `email` (optional): Business contact email.
- `address` (optional): Business physical address.

```json quick-action
{
  "slug": "bizupdate",
  "command": "/bizupdate",
  "title": "Manage Business Profile",
  "description": "Fetch or update your WhatsApp Business profile (description, email, address, websites).",
  "combines": {
    "tools": [
      "whatsapp_operation:business_action"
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
      "name": "action",
      "required": false,
      "default": "profile_get",
      "description": "profile_get (default) or profile_update."
    },
    {
      "name": "description",
      "required": false,
      "description": "Business description."
    },
    {
      "name": "email",
      "required": false,
      "description": "Business contact email."
    },
    {
      "name": "address",
      "required": false,
      "description": "Business physical address."
    }
  ],
  "steps": [
    {
      "alias": "profile",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "business_action",
        "action": "{{action|profile_get}}",
        "jid": "{{jid|}}",
        "description": "{{description|}}",
        "email": "{{email|}}",
        "address": "{{address|}}"
      }
    }
  ]
}
```
