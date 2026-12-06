# Quick Action: Get Profile Picture (`/getpp`)

Fetch a WhatsApp profile picture for any phone number (with country code) and send it to the current chat.

## Launch Syntax
`/getpp number=<required> caption=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:profile_picture`, `whatsapp_operation:send_media`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`, `sockets/bailey/media.md`

## Parameters
- `number` (required): Phone number with country code (e.g., 559180379236)
- `caption` (optional): Optional caption for the profile picture

```json quick-action
{
  "slug": "getpp",
  "command": "/getpp",
  "title": "Get Profile Picture",
  "description": "Fetch a WhatsApp profile picture for any phone number (with country code) and send it to the current chat.",
  "combines": {
    "tools": [
      "whatsapp_operation:profile_picture",
      "whatsapp_operation:send_media"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/utilities.md",
      "sockets/bailey/media.md"
    ]
  },
  "parameters": [
    {
      "name": "number",
      "required": true,
      "description": "Phone number with country code (e.g., 559180379236)"
    },
    {
      "name": "caption",
      "required": false,
      "description": "Optional caption for the profile picture"
    }
  ],
  "steps": [
    {
      "alias": "profilePic",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "profile_picture",
        "jid": "{{number}}@s.whatsapp.net",
        "download": true
      }
    },
    {
      "alias": "sent",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "send_media",
        "jid": "{{chatId}}",
        "path": "{{steps.profilePic.path}}",
        "caption": "{{caption|Here's the profile pic for}} {{number}} 💅"
      }
    }
  ]
}
```
