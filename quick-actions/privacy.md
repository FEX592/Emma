# Quick Action: Inspect or Update WhatsApp Privacy (`/privacy`)

View current WhatsApp privacy settings or update last_seen, online, profile_picture, status, groups_add, read_receipts, calls, messages, link_previews, or disappearing.

## Launch Syntax
`/privacy feature=<optional> value=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:privacy_settings`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `feature` (optional): Privacy setting to change (leave empty to view all).
- `value` (optional): New setting value (e.g. all, contacts, contact_blacklist, none, match_last_seen, disable, 7d).

```json quick-action
{
  "slug": "privacy",
  "command": "/privacy",
  "title": "Inspect or Update WhatsApp Privacy",
  "description": "View current WhatsApp privacy settings or update last_seen, online, profile_picture, status, groups_add, read_receipts, calls, messages, link_previews, or disappearing.",
  "combines": {
    "tools": [
      "whatsapp_operation:privacy_settings"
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
      "name": "feature",
      "required": false,
      "description": "Privacy setting to change (leave empty to view all)."
    },
    {
      "name": "value",
      "required": false,
      "description": "New setting value (e.g. all, contacts, contact_blacklist, none, match_last_seen, disable, 7d)."
    }
  ],
  "steps": [
    {
      "alias": "privacy",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "privacy_settings",
        "feature": "{{feature}}",
        "value": "{{value}}"
      }
    }
  ]
}
```
