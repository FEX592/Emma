# Emma capabilities overlay

Emma's experimental and self-discovered capabilities live outside the live agent workspace. The Git branch `emma-capabilities` is the Git-safe spelling of the requested “Emma capabilities” branch; Git branch names cannot contain spaces.

On every fresh boot, EMMA checks the local branch first and then `origin/emma-capabilities`. It archives only the `capabilities/` directory into a staging directory under `EMMA_HOME`, validates every JSON tool manifest, and atomically replaces `capabilities-active/` only after validation succeeds. A missing or invalid branch never changes the previous active overlay and never changes the checked-out working tree.

Capability tools use JSON files in `capabilities/tools/`:

```json
{
  "name": "cap_example_tool",
  "description": "A concise description for the model.",
  "arguments": { "type": "object", "properties": {} },
  "command": "printf '%s\\n' \"$EMMA_CAPABILITY_ARGS_JSON\""
}
```

Names must use `cap_lower_snake_case`. Capability commands receive the validated call arguments in `EMMA_CAPABILITY_ARGS_JSON` and execute through EMMA's existing audited command runner. They are owner-only and are never exposed to participant or non-owner roles. This is intentionally a narrow extension point: exploration may discover live Baileys methods through the existing `whatsapp_operation` `discover` operation, while a new capability becomes callable only after it is committed to the capabilities branch and accepted at the next fresh boot.

The active overlay is disposable runtime state. It must not be placed in the agent workspace, and no capability activation performs a checkout, pull, reset, merge, or overwrite of the main working tree.
