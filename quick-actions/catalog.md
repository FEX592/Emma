# Quick Action: Browse Business Catalog (`/catalog`)

Fetch WhatsApp Business catalog products or collections, or create/update/delete products.

## Launch Syntax
`/catalog action="catalog" limit="10" jid=<optional>`

## Combines
- **Tools / Operations**: `whatsapp_operation:business_action`
- **Skills**: `skills/whatsapp-groups-and-contacts.md`
- **Sockets**: `sockets/bailey/utilities.md`

## Parameters
- `action` (optional; default: "catalog"): catalog (default), collections, order_details, product_create, product_update, or product_delete.
- `limit` (optional; default: "10"): Maximum catalog items to return.
- `jid` (optional): Optional business JID; defaults to current/own JID.

```json quick-action
{
  "slug": "catalog",
  "command": "/catalog",
  "title": "Browse Business Catalog",
  "description": "Fetch WhatsApp Business catalog products or collections, or create/update/delete products.",
  "combines": {
    "tools": [
      "whatsapp_operation:business_action"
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
      "name": "action",
      "required": false,
      "default": "catalog",
      "description": "catalog (default), collections, order_details, product_create, product_update, or product_delete."
    },
    {
      "name": "limit",
      "required": false,
      "default": "10",
      "description": "Maximum catalog items to return."
    },
    {
      "name": "jid",
      "required": false,
      "description": "Optional business JID; defaults to current/own JID."
    }
  ],
  "steps": [
    {
      "alias": "catalog",
      "tool": "whatsapp_operation",
      "arguments": {
        "operation": "business_action",
        "action": "{{action|catalog}}",
        "limit": "{{limit|10}}",
        "jid": "{{jid|}}",
        "name": "{{name|}}",
        "description": "{{description|}}",
        "price": "{{price|}}",
        "currency": "{{currency|}}",
        "productId": "{{productId|}}"
      }
    }
  ]
}
```
