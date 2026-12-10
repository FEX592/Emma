# Quick Action: Manage Business Quick Replies (`/quickreply`)

Add, edit, or remove WhatsApp Business quick reply shortcuts.

## Launch Syntax
`/quickreply shortcut=<required> text=<optional> action="quick_reply_add"`

## Combines
- **Tools / Operations**: `whatsapp_operation:business_action`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `shortcut` (required): Quick reply shortcut keyword.
- `text` (optional): Quick reply message body (required for add/edit).
- `action` (optional; default: "quick_reply_add"): quick_reply_add (default) or quick_reply_remove.

```json quick-action
{
  "slug": "quickreply",
  "command": "/quickreply",
  "title": "Manage Business Quick Replies",
  "description": "Add, edit, or remove WhatsApp Business quick reply shortcuts.",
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
      "name": "shortcut",
      "required": true,
      "description": "Quick reply shortcut keyword."
    },
    {
      "name": "text",
      "required": false,
      "description": "Quick reply message body (required for add/edit)."
    },
    {
      "name": "action",
      "required": false,
      "default": "quick_reply_add",
      "description": "quick_reply_add (default) or quick_reply_remove."
    }
  ],
  "steps": [
    {
      "alias": "reply",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "business_action",
        "action": "{{action|quick_reply_add}}",
        "shortcut": "{{shortcut}}",
        "text": "{{text|}}"
      }
    }
  ]
}
```
