# Quick Action: Send Contact Card (vCard) (`/vcf`)

Create and send a WhatsApp contact card (or downloadable .vcf document) into the current chat.

## Launch Syntax
`/vcf name=<required> phoneNumber=<required> org=<optional> email=<optional> asDocument="false"`

## Combines
- **Tools / Operations**: `whatsapp_operation:send_vcard`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/messages-send.md`

## Parameters
- `name` (required): Contact display name.
- `phoneNumber` (required): Contact phone number with country code.
- `org` (optional): Optional organization/company name.
- `email` (optional): Optional email address.
- `asDocument` (optional; default: "false"): true to send as downloadable .vcf document.

```json quick-action
{
  "slug": "vcf",
  "command": "/vcf",
  "title": "Send Contact Card (vCard)",
  "description": "Create and send a WhatsApp contact card (or downloadable .vcf document) into the current chat.",
  "combines": {
    "tools": [
      "whatsapp_operation:send_vcard"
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
      "name": "name",
      "required": true,
      "description": "Contact display name."
    },
    {
      "name": "phoneNumber",
      "required": true,
      "description": "Contact phone number with country code."
    },
    {
      "name": "org",
      "required": false,
      "description": "Optional organization/company name."
    },
    {
      "name": "email",
      "required": false,
      "description": "Optional email address."
    },
    {
      "name": "asDocument",
      "required": false,
      "default": "false",
      "description": "true to send as downloadable .vcf document."
    }
  ],
  "steps": [
    {
      "alias": "sent",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "send_vcard",
        "jid": "{{chatId}}",
        "name": "{{name}}",
        "phoneNumber": "{{phoneNumber}}",
        "org": "{{org|}}",
        "email": "{{email|}}",
        "asDocument": "{{asDocument|false}}"
      }
    }
  ]
}
```
