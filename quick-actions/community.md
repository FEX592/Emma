# Quick Action: Manage WhatsApp Communities (`/community`)

List participating communities, create a community, inspect linked groups or invite codes, link/unlink groups, create subgroups, or manage community members.

## Launch Syntax
`/community action="list" target=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:community_action`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`

## Parameters
- `action` (optional; default: "list"): list (default), create, info, linked_groups, invite_code, link_group, unlink_group, create_group, participants, update_subject, update_description, or leave.
- `target` (optional): Optional community JID, groupJid, or subject/name parameter.

```json quick-action
{
  "slug": "community",
  "command": "/community",
  "title": "Manage WhatsApp Communities",
  "description": "List participating communities, create a community, inspect linked groups or invite codes, link/unlink groups, create subgroups, or manage community members.",
  "combines": {
    "tools": [
      "whatsapp_operation:community_action"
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
      "description": "list (default), create, info, linked_groups, invite_code, link_group, unlink_group, create_group, participants, update_subject, update_description, or leave."
    },
    {
      "name": "target",
      "required": false,
      "description": "Optional community JID, groupJid, or subject/name parameter."
    }
  ],
  "steps": [
    {
      "alias": "communityResult",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "community_action",
        "action": "{{action|list}}",
        "jid": "{{target|}}",
        "subject": "{{subject|}}",
        "groupJid": "{{groupJid|}}",
        "description": "{{description|}}",
        "numbers": "{{numbers|}}",
        "participantAction": "{{participantAction|}}"
      }
    }
  ]
}
```
