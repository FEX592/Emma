# Quick Action: Send Rich Link Preview (`/preview`)

Send a message with custom WhatsApp extended link preview title, description, and optional local thumbnail.

## Launch Syntax
`/preview url=<required> title=<optional> description=<optional> text=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:send_link_preview`
- **Skills**: `skills/whatsapp-media-retrieval.md`
- **Sockets**: `sockets/bailey/messages-send.md`

## Parameters
- `url` (required): Destination HTTP/HTTPS URL.
- `title` (optional): Custom link preview headline.
- `description` (optional): Custom link preview description.
- `text` (optional): Message body accompanying the link preview.

```json quick-action
{
  "slug": "preview",
  "command": "/preview",
  "title": "Send Rich Link Preview",
  "description": "Send a message with custom WhatsApp extended link preview title, description, and optional local thumbnail.",
  "combines": {
    "tools": [
      "whatsapp_operation:send_link_preview"
    ],
    "skills": [
      "skills/whatsapp-media-retrieval.md"
    ],
    "sockets": [
      "sockets/bailey/messages-send.md"
    ]
  },
  "parameters": [
    {
      "name": "url",
      "required": true,
      "description": "Destination HTTP/HTTPS URL."
    },
    {
      "name": "title",
      "required": false,
      "description": "Custom link preview headline."
    },
    {
      "name": "description",
      "required": false,
      "description": "Custom link preview description."
    },
    {
      "name": "text",
      "required": false,
      "description": "Message body accompanying the link preview."
    }
  ],
  "steps": [
    {
      "alias": "sent",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "send_link_preview",
        "jid": "{{chatId}}",
        "url": "{{url}}",
        "title": "{{title|}}",
        "description": "{{description|}}",
        "text": "{{text|}}",
        "path": "{{path|}}"
      }
    }
  ]
}
```
