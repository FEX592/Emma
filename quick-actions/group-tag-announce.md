# Quick Action: Group Lookup & Announcement (`/group-tag-announce`)

Find a WhatsApp group by name, inspect its members, and send a message (optionally tagging someone by `@Name`) in one shot without knowing or hardcoding raw JIDs.

## Launch Syntax
`/group-tag-announce group=<required> text=<required> mention=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:find_group`, `whatsapp_operation:group_metadata`, `whatsapp_operation:send_text`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/groups.md`, `sockets/bailey/mentions.md`

## Parameters
- `group` (required): Group name to look up.
- `text` (required): Message text to post in the group (can include `@Name`).
- `mention` (optional): Exact participant name or number to pass in native `mentions`.

```json quick-action
{
  "slug": "group-tag-announce",
  "command": "/group-tag-announce",
  "title": "Group Lookup & Announcement",
  "description": "Look up a WhatsApp group by name, hydrate participant names, and send a natively tagged message in one shot.",
  "combines": {
    "tools": [
      "whatsapp_operation:find_group",
      "whatsapp_operation:group_metadata",
      "whatsapp_operation:send_text"
    ],
    "skills": [
      "skills/whatsapp-groups-and-contacts.md"
    ],
    "sockets": [
      "sockets/bailey/groups.md",
      "sockets/bailey/mentions.md"
    ]
  },
  "parameters": [
    {
      "name": "group",
      "required": true,
      "description": "Target WhatsApp group name."
    },
    {
      "name": "text",
      "required": true,
      "description": "Message text to post to the matched group."
    },
    {
      "name": "mention",
      "required": false,
      "description": "Optional participant name or phone number to natively @mention."
    }
  ],
  "steps": [
    {
      "alias": "groupLookup",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "find_group",
        "query": "{{group}}",
        "limit": 1
      }
    },
    {
      "alias": "meta",
      "tool": "whatsapp_operation",
      "optional": true,
      "arguments": {
        "operation": "group_metadata",
        "jid": "{{steps.groupLookup.matches.0.id}}"
      }
    },
    {
      "alias": "sent",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "send_text",
        "jid": "{{steps.groupLookup.matches.0.id}}",
        "text": "{{text}}",
        "mentions": [
          "{{mention}}"
        ]
      }
    }
  ]
}
```
