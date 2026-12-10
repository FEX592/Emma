# Quick Action: Set or Reset Chat Wallpaper (`/chatbackground`)

Set a DM or group chat wallpaper from quoted media or an image URL, or pass url=reset / action=wallpaper_reset.

## Launch Syntax
`/chatbackground url=<optional> action="wallpaper" dimLevel=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:pull_media`, `whatsapp_operation:chat_customize`
- **Skills**: `skills/whatsapp-media-retrieval.md`
- **Sockets**: `sockets/bailey/chat-state.md`, `sockets/bailey/media.md`

## Parameters
- `url` (optional): Image URL, local path, or "reset" to restore default wallpaper.
- `action` (optional; default: "wallpaper"): wallpaper (default) or wallpaper_reset.
- `dimLevel` (optional): Optional wallpaper dim level.

```json quick-action
{
  "slug": "chatbackground",
  "command": "/chatbackground",
  "title": "Set or Reset Chat Wallpaper",
  "description": "Set a DM or group chat wallpaper from quoted media or an image URL, or pass url=reset / action=wallpaper_reset.",
  "combines": {
    "tools": [
      "whatsapp_operation:pull_media",
      "whatsapp_operation:chat_customize"
    ],
    "skills": [
      "skills/whatsapp-media-retrieval.md"
    ],
    "sockets": [
      "sockets/bailey/chat-state.md",
      "sockets/bailey/media.md"
    ]
  },
  "parameters": [
    {
      "name": "url",
      "required": false,
      "description": "Image URL, local path, or \"reset\" to restore default wallpaper."
    },
    {
      "name": "action",
      "required": false,
      "default": "wallpaper",
      "description": "wallpaper (default) or wallpaper_reset."
    },
    {
      "name": "dimLevel",
      "required": false,
      "description": "Optional wallpaper dim level."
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
      "alias": "wallpaper",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "chat_customize",
        "action": "{{action|wallpaper}}",
        "jid": "{{chatId}}",
        "path": "{{steps.media.path|}}",
        "url": "{{url|}}",
        "dimLevel": "{{dimLevel|}}"
      }
    }
  ]
}
```
