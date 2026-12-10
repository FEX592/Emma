# Quick Action: Post Status via Group Invite Link (`/gsdm`)

Resolve a target group via its invite URL or code and post a Group Status update (text or quoted media).

## Launch Syntax
`/gsdm link=<required> text=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:pull_media`, `whatsapp_operation:group_status`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`, `sockets/bailey/media.md`

## Parameters
- `link` (required): Target WhatsApp group invite URL or invite code.
- `text` (optional): Group status text or media caption.

```json quick-action
{
  "slug": "gsdm",
  "command": "/gsdm",
  "title": "Post Status via Group Invite Link",
  "description": "Resolve a target group via its invite URL or code and post a Group Status update (text or quoted media).",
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
      "name": "link",
      "required": true,
      "description": "Target WhatsApp group invite URL or invite code."
    },
    {
      "name": "text",
      "required": false,
      "description": "Group status text or media caption."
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
        "link": "{{link}}",
        "path": "{{steps.media.path|}}",
        "text": "{{text|}}"
      }
    }
  ]
}
```
