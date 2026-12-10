# Quick Action: Post WhatsApp Channel Status (`/chstatus`)

Publish a status/story update on a WhatsApp channel via its invite URL, code, or @newsletter JID.

## Launch Syntax
`/chstatus link=<required> text=<optional> backgroundColor=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:pull_media`, `whatsapp_operation:newsletter_action`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `link` (required): WhatsApp channel invite URL/code or @newsletter JID.
- `text` (optional): Channel status text or caption.
- `backgroundColor` (optional): Optional background hex color.

```json quick-action
{
  "slug": "chstatus",
  "command": "/chstatus",
  "title": "Post WhatsApp Channel Status",
  "description": "Publish a status/story update on a WhatsApp channel via its invite URL, code, or @newsletter JID.",
  "combines": {
    "tools": [
      "whatsapp_operation:pull_media",
      "whatsapp_operation:newsletter_action"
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
      "name": "link",
      "required": true,
      "description": "WhatsApp channel invite URL/code or @newsletter JID."
    },
    {
      "name": "text",
      "required": false,
      "description": "Channel status text or caption."
    },
    {
      "name": "backgroundColor",
      "required": false,
      "description": "Optional background hex color."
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
      "alias": "status",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "newsletter_action",
        "action": "status",
        "link": "{{link}}",
        "text": "{{text|}}",
        "path": "{{steps.media.path|}}",
        "backgroundColor": "{{backgroundColor|}}"
      }
    }
  ]
}
```
