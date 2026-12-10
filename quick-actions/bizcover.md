# Quick Action: Set or Remove Business Cover (`/bizcover`)

Upload a WhatsApp Business profile cover image (from path or quoted image) or remove it with action=cover_remove.

## Launch Syntax
`/bizcover action="cover_set" path=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:pull_media`, `whatsapp_operation:business_action`
- **Skills**: `skills/whatsapp-media-retrieval.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `action` (optional; default: "cover_set"): cover_set (default) or cover_remove.
- `path` (optional): Optional image file path.

```json quick-action
{
  "slug": "bizcover",
  "command": "/bizcover",
  "title": "Set or Remove Business Cover",
  "description": "Upload a WhatsApp Business profile cover image (from path or quoted image) or remove it with action=cover_remove.",
  "combines": {
    "tools": [
      "whatsapp_operation:pull_media",
      "whatsapp_operation:business_action"
    ],
    "skills": [
      "skills/whatsapp-media-retrieval.md"
    ],
    "sockets": [
      "sockets/bailey/utilities.md"
    ]
  },
  "parameters": [
    {
      "name": "action",
      "required": false,
      "default": "cover_set",
      "description": "cover_set (default) or cover_remove."
    },
    {
      "name": "path",
      "required": false,
      "description": "Optional image file path."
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
      "alias": "cover",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "business_action",
        "action": "{{action|cover_set}}",
        "path": "{{path|}}",
        "url": "{{steps.media.path|}}"
      }
    }
  ]
}
```
