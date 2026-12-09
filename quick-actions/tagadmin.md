# Quick Action: Tag Group Admins (`/tagadmin`)

Mention all admins of the current WhatsApp group with visible @tags and an optional message.

## Launch Syntax
`/tagadmin message="Calling group admins"`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_metadata`, `whatsapp_operation:send_text`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`, `sockets/bailey/mentions.md`

## Parameters
- `message` (optional; default: "Calling group admins"): Optional message for the group admins.

```json quick-action
{
  "slug": "tagadmin",
  "command": "/tagadmin",
  "title": "Tag Group Admins",
  "description": "Mention all admins of the current WhatsApp group with visible @tags and an optional message.",
  "combines": {
    "tools": [
      "whatsapp_operation:group_metadata",
      "whatsapp_operation:send_text"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/groups.md",
      "sockets/bailey/mentions.md"
    ]
  },
  "parameters": [
    {
      "name": "message",
      "required": false,
      "default": "Calling group admins",
      "description": "Optional message for the group admins."
    }
  ],
  "steps": [
    {
      "alias": "meta",
      "tool": "whatsapp_operation",
      "optional": true,
      "arguments": {
        "operation": "group_metadata",
        "jid": "{{chatId}}"
      }
    },
    {
      "alias": "sent",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "send_text",
        "jid": "{{chatId}}",
        "text": "{{message|Calling group admins}}",
        "mentions": [
          "@admins"
        ],
        "hidetag": false,
        "quotedMessageId": "{{quotedMessageId|}}"
      }
    }
  ]
}
```
