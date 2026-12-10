# Quick Action: Post to WhatsApp Channel Link (`/tochannel`)

Resolve a WhatsApp channel URL/JID and post a text or quoted media update to that channel.

## Launch Syntax
`/tochannel link=<required> text=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:pull_media`, `whatsapp_operation:newsletter_action`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`, `sockets/bailey/messages-send.md`

## Parameters
- `link` (required): WhatsApp channel invite URL/code or @newsletter JID.
- `text` (optional): Post text or media caption.

```json quick-action
{
  "slug": "tochannel",
  "command": "/tochannel",
  "title": "Post to WhatsApp Channel Link",
  "description": "Resolve a WhatsApp channel URL/JID and post a text or quoted media update to that channel.",
  "combines": {
    "tools": [
      "whatsapp_operation:pull_media",
      "whatsapp_operation:newsletter_action"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/utilities.md",
      "sockets/bailey/messages-send.md"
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
      "description": "Post text or media caption."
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
        "operation": "newsletter_action",
        "action": "post",
        "link": "{{link}}",
        "text": "{{text|}}",
        "path": "{{steps.media.path|}}"
      }
    }
  ]
}
```
