# Quick Action: Send WhatsApp Location (`/location`)

Send a WhatsApp location pin with latitude, longitude, and optional place name.

## Launch Syntax
`/location latitude=<required> longitude=<required> name=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:send_location`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/messages-send.md`

## Parameters
- `latitude` (required): Latitude decimal degrees.
- `longitude` (required): Longitude decimal degrees.
- `name` (optional): Optional place label.

```json quick-action
{
  "slug": "location",
  "command": "/location",
  "title": "Send WhatsApp Location",
  "description": "Send a WhatsApp location pin with latitude, longitude, and optional place name.",
  "combines": {
    "tools": [
      "whatsapp_operation:send_location"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/messages-send.md"
    ]
  },
  "parameters": [
    {
      "name": "latitude",
      "required": true,
      "description": "Latitude decimal degrees."
    },
    {
      "name": "longitude",
      "required": true,
      "description": "Longitude decimal degrees."
    },
    {
      "name": "name",
      "required": false,
      "description": "Optional place label."
    }
  ],
  "steps": [
    {
      "alias": "sent",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "send_location",
        "jid": "{{chatId}}",
        "latitude": "{{latitude}}",
        "longitude": "{{longitude}}",
        "name": "{{name}}"
      }
    }
  ]
}
```
