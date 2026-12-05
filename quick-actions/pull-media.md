# Quick Action: Pull Inbound Media (`/pull-media`)

Instantly locate and pull the latest, quoted, or matching inbound media file into active context without manually scanning `media/inbound/`.

## Launch Syntax
`/pull-media target="latest" kind=<optional> query=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:pull_media`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/media.md`

## Parameters
- `target` (optional; default: `"latest"`): Media selector: `latest`, `quoted`, a `messageId`, or filename keyword.
- `kind` (optional): Filter by media kind (`image`, `video`, `audio`, `document`, `sticker`).
- `query` (optional): Filename, caption, or mimetype keyword.
- `chatId` (optional): Target chat JID; defaults automatically to the active chat.

```json quick-action
{
  "slug": "pull-media",
  "command": "/pull-media",
  "title": "Pull Inbound Media",
  "description": "Instantly pull the latest, quoted, or matching inbound media file into context without scanning folders.",
  "combines": {
    "tools": [
      "whatsapp_operation:pull_media"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/media.md"
    ]
  },
  "parameters": [
    {
      "name": "target",
      "required": false,
      "default": "latest",
      "description": "Media selector: latest, quoted, messageId, or keyword."
    },
    {
      "name": "kind",
      "required": false,
      "description": "Optional media kind filter: image, video, audio, document, sticker."
    },
    {
      "name": "query",
      "required": false,
      "description": "Optional filename, caption, or mimetype search text."
    },
    {
      "name": "chatId",
      "required": false,
      "description": "Optional target chat JID; defaults to current chat."
    }
  ],
  "steps": [
    {
      "alias": "media",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "pull_media",
        "jid": "{{chatId}}",
        "messageId": "{{target|latest}}",
        "kind": "{{kind}}",
        "query": "{{query}}"
      }
    }
  ]
}
```
