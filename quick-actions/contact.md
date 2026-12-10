# Quick Action: Manage Saved Contacts (`/contact`)

Add, edit, or remove a WhatsApp contact entry synced with your paired session.

## Launch Syntax
`/contact action="add" jid=<optional> name=<optional> fullName=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:contact_action`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `action` (optional; default: "add"): add (default), edit, remove, or disappearing.
- `jid` (optional): Target user JID or phone number (defaults to current chat).
- `name` (optional): Short contact display/notify name.
- `fullName` (optional): Full contact name.

```json quick-action
{
  "slug": "contact",
  "command": "/contact",
  "title": "Manage Saved Contacts",
  "description": "Add, edit, or remove a WhatsApp contact entry synced with your paired session.",
  "combines": {
    "tools": [
      "whatsapp_operation:contact_action"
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
      "default": "add",
      "description": "add (default), edit, remove, or disappearing."
    },
    {
      "name": "jid",
      "required": false,
      "description": "Target user JID or phone number (defaults to current chat)."
    },
    {
      "name": "name",
      "required": false,
      "description": "Short contact display/notify name."
    },
    {
      "name": "fullName",
      "required": false,
      "description": "Full contact name."
    }
  ],
  "steps": [
    {
      "alias": "updated",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "contact_action",
        "action": "{{action|add}}",
        "jid": "{{jid|}}",
        "name": "{{name|}}",
        "fullName": "{{fullName|}}"
      }
    }
  ]
}
```
