# Quick Action: Manage WhatsApp Favorites (`/favorites`)

Add or remove chats/contacts from WhatsApp favorites.

## Launch Syntax
`/favorites action="add" target=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:favorites`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `action` (optional; default: "add"): add (default) or remove.
- `target` (optional): Optional phone number/JID (defaults to current chat).

```json quick-action
{
  "slug": "favorites",
  "command": "/favorites",
  "title": "Manage WhatsApp Favorites",
  "description": "Add or remove chats/contacts from WhatsApp favorites.",
  "combines": {
    "tools": [
      "whatsapp_operation:favorites"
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
      "description": "add (default) or remove."
    },
    {
      "name": "target",
      "required": false,
      "description": "Optional phone number/JID (defaults to current chat)."
    }
  ],
  "steps": [
    {
      "alias": "favs",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "favorites",
        "action": "{{action|add}}",
        "numbers": "{{target}}",
        "jid": "{{chatId}}"
      }
    }
  ]
}
```
