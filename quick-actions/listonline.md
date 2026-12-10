# Quick Action: List Online Group Members (`/listonline`)

Inspect cached and subscribed online/away/hidden presence states for participants in a WhatsApp group.

## Launch Syntax
`/listonline jid=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_online`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`, `sockets/bailey/chat-state.md`

## Parameters
- `jid` (optional): Optional target group JID; defaults to the current chat.

```json quick-action
{
  "slug": "listonline",
  "command": "/listonline",
  "title": "List Online Group Members",
  "description": "Inspect cached and subscribed online/away/hidden presence states for participants in a WhatsApp group.",
  "combines": {
    "tools": [
      "whatsapp_operation:group_online"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/groups.md",
      "sockets/bailey/chat-state.md"
    ]
  },
  "parameters": [
    {
      "name": "jid",
      "required": false,
      "description": "Optional target group JID; defaults to the current chat."
    }
  ],
  "steps": [
    {
      "alias": "online",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_online",
        "jid": "{{jid|}}"
      }
    }
  ]
}
```
