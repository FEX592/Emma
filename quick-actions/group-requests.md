# Quick Action: Manage Group Join Requests (`/group-requests`)

List, approve, or reject pending membership join requests for the current WhatsApp group.

## Launch Syntax
`/group-requests action="list" targets=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:group_requests`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- `action` (optional; default: "list"): Operation: list (default), approve, or reject.
- `targets` (optional): Optional comma-separated phone numbers/JIDs (defaults to all pending requests).

```json quick-action
{
  "slug": "group-requests",
  "command": "/group-requests",
  "title": "Manage Group Join Requests",
  "description": "List, approve, or reject pending membership join requests for the current WhatsApp group.",
  "combines": {
    "tools": [
      "whatsapp_operation:group_requests"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/groups.md"
    ]
  },
  "parameters": [
    {
      "name": "action",
      "required": false,
      "default": "list",
      "description": "Operation: list (default), approve, or reject."
    },
    {
      "name": "targets",
      "required": false,
      "description": "Optional comma-separated phone numbers/JIDs (defaults to all pending requests)."
    }
  ],
  "steps": [
    {
      "alias": "result",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "group_requests",
        "jid": "{{chatId}}",
        "action": "{{action|list}}",
        "numbers": "{{targets}}"
      }
    }
  ]
}
```
