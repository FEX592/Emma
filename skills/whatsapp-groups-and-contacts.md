# Skill: WhatsApp groups and contacts

- Find a group by name with `whatsapp_operation` `{operation: "find_group", query: "Emma GC"}`. It returns the best matches by name; pick the top match if the score is clearly highest, otherwise ask which one is meant using the group names.
- `list_groups` returns names and sizes only, with an optional `query` filter. The list is cached for a minute to avoid WhatsApp rate limits; do not call it repeatedly.
- Use a group's `id` only as the `jid` argument of later operations. Never show it to the person. Say “Emma GC (24 members)”, not the ID.
- To post in the group you found: `send_text` with that `jid`. To read details: `group_metadata` (participants are capped at 50).
- Phone numbers: include the country code. `contact_lookup` checks whether a number is on WhatsApp.
- Membership changes (`group_participants` add/remove/promote/demote) are consequential: do them only when the request clearly asks, confirm the outcome from the result, and report names or numbers rather than IDs.
- If the account is not a member or not an admin, WhatsApp refuses; report that plainly.
