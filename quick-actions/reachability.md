# Quick Action: Manage Reachability Settings (`/reachability`)

View or update WhatsApp non-contact message reachability settings.

## Launch Syntax
`/reachability action="reachability_get" allowNonContacts=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:account_action`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `action` (optional; default: "reachability_get"): reachability_get (default) or reachability_set.
- `allowNonContacts` (optional): true or false when action=reachability_set.

```json quick-action
{
  "slug": "reachability",
  "command": "/reachability",
  "title": "Manage Reachability Settings",
  "description": "View or update WhatsApp non-contact message reachability settings.",
  "combines": {
    "tools": [
      "whatsapp_operation:account_action"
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
      "default": "reachability_get",
      "description": "reachability_get (default) or reachability_set."
    },
    {
      "name": "allowNonContacts",
      "required": false,
      "description": "true or false when action=reachability_set."
    }
  ],
  "steps": [
    {
      "alias": "reachability",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "account_action",
        "action": "{{action|reachability_get}}",
        "allowNonContacts": "{{allowNonContacts|}}"
      }
    }
  ]
}
```
