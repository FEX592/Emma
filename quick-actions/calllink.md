# Quick Action: Create WhatsApp Call Link (`/calllink`)

Generate a shareable WhatsApp video or voice call link in one shot.

## Launch Syntax
`/calllink mediaType="video"`

## Combines
- **Tools / Operations**: `whatsapp_operation:call_link`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `mediaType` (optional; default: "video"): video (default) or audio.

```json quick-action
{
  "slug": "calllink",
  "command": "/calllink",
  "title": "Create WhatsApp Call Link",
  "description": "Generate a shareable WhatsApp video or voice call link in one shot.",
  "combines": {
    "tools": [
      "whatsapp_operation:call_link"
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
      "name": "mediaType",
      "required": false,
      "default": "video",
      "description": "video (default) or audio."
    }
  ],
  "steps": [
    {
      "alias": "link",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "call_link",
        "mediaType": "{{mediaType|video}}"
      }
    }
  ]
}
```
