# Quick Action: Post WhatsApp Group Status (`/gstatus`)

Post a WhatsApp Group Status update (text or quoted/selected media, optional private tag metadata) to the current group.

## Launch Syntax
`/gstatus text=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:pull_media`, `whatsapp_operation:group_status`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`, `sockets/bailey/media.md`

## Parameters
- `text` (optional): Group status text (or caption when quoting media or passing mediaTarget=latest).

```json quick-action
{
  "slug": "gstatus",
  "command": "/gstatus",
  "title": "Post WhatsApp Group Status",
  "description": "Post a WhatsApp Group Status update (text or quoted/selected media, optional private tag metadata) to the current group.",
  "combines": {
    "tools": [
      "whatsapp_operation:pull_media",
      "whatsapp_operation:group_status"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/groups.md",
      "sockets/bailey/media.md"
    ]
  },
  "parameters": [
    {
      "name": "text",
      "required": false,
      "description": "Group status text (or caption when quoting media or passing mediaTarget=latest)."
    }
  ],
  "steps": [
    {
      "alias": "media",
      "tool": "whatsapp_operation",
      "optional": true,
      "arguments": {
        "operation": "pull_media",
        "jid": "{{chatId}}",
        "messageId": "{{mediaTarget|quoted_only}}"
      }
    },
    {
      "alias": "posted",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_status",
        "jid": "{{chatId}}",
        "path": "{{steps.media.path|}}",
        "text": "{{text|}}",
        "privateName": "{{privateName|}}",
        "privateEmoji": "{{privateEmoji|}}"
      }
    }
  ]
}
```
