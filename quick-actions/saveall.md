# Quick Action: Export Group Contacts VCF (`/saveall`)

Generate and send a .vcf contact file containing all resolved phone numbers in the current group.

## Launch Syntax
`/saveall caption=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:send_vcard`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`, `sockets/bailey/messages-send.md`

## Parameters
- `caption` (optional): Optional caption for the exported .vcf file.

```json quick-action
{
  "slug": "saveall",
  "command": "/saveall",
  "title": "Export Group Contacts VCF",
  "description": "Generate and send a .vcf contact file containing all resolved phone numbers in the current group.",
  "combines": {
    "tools": [
      "whatsapp_operation:send_vcard"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/groups.md",
      "sockets/bailey/messages-send.md"
    ]
  },
  "parameters": [
    {
      "name": "caption",
      "required": false,
      "description": "Optional caption for the exported .vcf file."
    }
  ],
  "steps": [
    {
      "alias": "exported",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "send_vcard",
        "jid": "{{chatId}}",
        "exportGroup": true,
        "caption": "{{caption|}}"
      }
    }
  ]
}
```
