# Quick Action: Save Group Metadata to Memory (`/addmeta`)

Fetch live group metadata and save a durable summary snapshot into chat memory.

## Launch Syntax
`/addmeta jid=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_metadata`, `save_memory`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- `jid` (optional): Optional target group JID; defaults to current chat.

```json quick-action
{
  "slug": "addmeta",
  "command": "/addmeta",
  "title": "Save Group Metadata to Memory",
  "description": "Fetch live group metadata and save a durable summary snapshot into chat memory.",
  "combines": {
    "tools": [
      "whatsapp_operation:group_metadata",
      "save_memory"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/groups.md"
    ]
  },
  "parameters": [
    {
      "name": "jid",
      "required": false,
      "description": "Optional target group JID; defaults to current chat."
    }
  ],
  "steps": [
    {
      "alias": "meta",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_metadata",
        "jid": "{{jid|}}"
      }
    },
    {
      "alias": "saved",
      "tool": "save_memory",
      "arguments": {
        "scope": "chat",
        "kind": "fact",
        "key": "group.metadata.{{steps.meta.id|current}}",
        "content": "{{steps.meta.subject|Group}} ({{steps.meta.size|0}} members): {{steps.meta.description|No description}}"
      }
    }
  ]
}
```
