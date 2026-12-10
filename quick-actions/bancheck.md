# Quick Action: Check Number Ban or Availability (`/bancheck`)

Check WhatsApp registration/ban status or availability for a phone number.

## Launch Syntax
`/bancheck phoneNumber=<required> action="ban_check"`

## Combines
- **Tools / Operations**: `whatsapp_operation:account_action`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `phoneNumber` (required): Phone number with country code.
- `action` (optional; default: "ban_check"): ban_check (default) or check_number.

```json quick-action
{
  "slug": "bancheck",
  "command": "/bancheck",
  "title": "Check Number Ban or Availability",
  "description": "Check WhatsApp registration/ban status or availability for a phone number.",
  "combines": {
    "tools": [
      "whatsapp_operation:account_action"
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
      "name": "phoneNumber",
      "required": true,
      "description": "Phone number with country code."
    },
    {
      "name": "action",
      "required": false,
      "default": "ban_check",
      "description": "ban_check (default) or check_number."
    }
  ],
  "steps": [
    {
      "alias": "status",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "account_action",
        "action": "{{action|ban_check}}",
        "phoneNumber": "{{phoneNumber}}"
      }
    }
  ]
}
```
