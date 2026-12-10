# Quick Action: Manage WhatsApp Username (`/username`)

Inspect your WhatsApp @username, check availability, set/delete your handle, find users, or list recommendations.

## Launch Syntax
`/username action="username_get" username=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:account_action`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `action` (optional; default: "username_get"): username_get (default), username_check, username_set, username_delete, username_find, or username_recommendations.
- `username` (optional): Target @username handle.

```json quick-action
{
  "slug": "username",
  "command": "/username",
  "title": "Manage WhatsApp Username",
  "description": "Inspect your WhatsApp @username, check availability, set/delete your handle, find users, or list recommendations.",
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
      "default": "username_get",
      "description": "username_get (default), username_check, username_set, username_delete, username_find, or username_recommendations."
    },
    {
      "name": "username",
      "required": false,
      "description": "Target @username handle."
    }
  ],
  "steps": [
    {
      "alias": "result",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "account_action",
        "action": "{{action|username_get}}",
        "username": "{{username|}}"
      }
    }
  ]
}
```
