# Quick Action: Tag All Group Members (`/tagall`)

Mention every member of the current WhatsApp group with visible @tags and an optional announcement message.

## Launch Syntax
`/tagall message=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_metadata`, `whatsapp_operation:send_text`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`, `sockets/bailey/mentions.md`

## Parameters
- `message` (optional): Optional message text to include with the member mentions.

```json quick-action
{
  "slug": "tagall",
  "command": "/tagall",
  "title": "Tag All Group Members",
  "description": "Mention every member of the current WhatsApp group with visible @tags and an optional announcement message.",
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
      "description": "Optional message text to include with the member mentions."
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
        "text": "{{message|}}",
        "mentions": [
          "@all"
        ],
        "hidetag": false,
        "quotedMessageId": "{{quotedMessageId|}}"
      }
    }
  ]
}
```
