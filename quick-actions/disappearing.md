# Quick Action: Check Disappearing Timer (`/disappearing`)

Fetch the active disappearing messages duration for the current chat or a target JID.

## Launch Syntax
`/disappearing jid=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:contact_action`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/chat-state.md`

## Parameters
- `jid` (optional): Optional target JID; defaults to current chat.

```json quick-action
{
  "slug": "disappearing",
  "command": "/disappearing",
  "title": "Check Disappearing Timer",
  "description": "Fetch the active disappearing messages duration for the current chat or a target JID.",
  "combines": {
    "tools": [
      "whatsapp_operation:contact_action"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/chat-state.md"
    ]
  },
  "parameters": [
    {
      "name": "jid",
      "required": false,
      "description": "Optional target JID; defaults to current chat."
    }
  ],
  "steps": [
    {
      "alias": "duration",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "contact_action",
        "action": "disappearing",
        "jid": "{{jid|}}"
      }
    }
  ]
}
```
