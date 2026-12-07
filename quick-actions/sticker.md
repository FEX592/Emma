# Quick Action: Send Sticker (`/sticker`)

Choose a fitting item from one of EMMA’s saved sticker or audio-sticker packs and send it into the current chat.

## Launch Syntax
`/sticker pack=<optional> kind=<optional> caption=<optional>`

## Combines
- **Tools**: `manage_sticker_packs`

## Parameters
- `pack` (optional): Pack slug; defaults to `recent`.
- `kind` (optional): `sticker` or `audio`; if omitted EMMA may choose either available kind.
- `caption` (optional): Optional caption for an audio item.

```json quick-action
{
  "slug": "sticker",
  "command": "/sticker",
  "title": "Send Sticker",
  "description": "Choose a fitting saved sticker or audio-sticker item and send it into the current chat.",
  "parameters": [
    { "name": "pack", "required": false, "default": "recent", "description": "Saved pack slug." },
    { "name": "kind", "required": false, "description": "sticker or audio." },
    { "name": "caption", "required": false, "description": "Optional audio caption." }
  ],
  "steps": [
    {
      "alias": "sent",
      "tool": "manage_sticker_packs",
      "arguments": {
        "action": "send",
        "pack": "{{pack|recent}}",
        "kind": "{{kind}}",
        "caption": "{{caption}}"
      }
    }
  ]
}
```
