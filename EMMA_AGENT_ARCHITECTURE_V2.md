# EMMA Agent Architecture V2

## Executive Summary

EMMA V2 eliminates model-generated tool calling as the execution gate. The model reasons and communicates execution intent through normal language responses; EMMA's native runtime parses intent and executes directly via shell, Baileys, skills, quick actions, or hybrid combinations. Reasoning, execution, and task state are cleanly separated. Security enforcement lives at the native execution boundary, independent of model output format.

---

## Phase 1 Audit — Existing Architecture Findings

### What Works (Preserve)

| Component | Role | Status |
|-----------|------|--------|
| `apps/server/lib/security.mjs` | secret redaction, shell resolution, host allowlist | Working — preserve |
| `apps/server/lib/settings.mjs` | chat access policy, group/DM/channel rules | Working — preserve |
| `apps/server/lib/store.mjs` | SQLite task/message/episode/memory persistence | Working — preserve |
| `apps/server/lib/diagnostics.mjs` | system/capabilities/self-test inspection | Working — preserve |
| `apps/server/lib/hardware-parallel.mjs` | hardware-adaptive parallel execution | Working — preserve |
| `apps/server/lib/updater.mjs` | self-update/restart | Working — preserve |
| `apps/gateway/baileys.mjs` | WhatsApp socket/gateway connection | Working — preserve |
| `apps/gateway/pairing.mjs` | pairing/auth lifecycle | Working — preserve |
| `apps/server/lib/wa-event-runtime.mjs` | WhatsApp event modules | Working — preserve |
| `apps/sandbox/manager.mjs` | sandbox isolation | Working — preserve |
| `apps/agent/context-intelligence.mjs` | context compression/retrieval hints | Working — preserve |
| `apps/agent/loop-intervention.mjs` | loop detection, AdaptiveLoopTracker | Working — preserve (fix applied) |
| `apps/agent/reasoning.mjs` | reasoning effort, failure diagnosis | Working — preserve |
| `apps/agent/task-review.mjs` | task confirmation, verification | Working — preserve |
| `apps/agent/outbound-guard.mjs` | WhatsApp op validation, proposal extraction | Partially — keep WhatsApp op validation, remove tool-call parsing |
| `apps/agent/quick-actions.mjs` | quick action execution | Working — preserve |
| `apps/agent/task-plan.mjs`, `todo.mjs` | plan/todo management | Working — preserve |
| `apps/agent/task-memory.mjs` | task working memory | Working — preserve |
| Skills, sockets, quick-actions, scripts | reusable resources | Working — preserve |

### Root Causes of Unnecessary Loops (Audit)

1. **`hadSubstantiveProgress` miscomputed** (`engine.mjs:11585`): treated any successful tool call as progress, even identical repeated output. Every successful-but-uninformative call reset all loop-detection state. **FIXED** on branch `emma-loop-root-cause-investigation` via `&& isNovelOutcome`.

2. **Model tool-call dependency**: every model request includes full tool declarations; every response must parse as a valid tool proposal. Malformed tool calls trigger repair loops, re-prompts, and recovery cycles. This is the architecture-level flaw V2 eliminates.

3. **Duplicate execution mediation**: both structured tools (`read_file`, `write_file`) AND raw shell (`run_command`) exist as model-callable tools. The model must choose, parse, and validate — adding failure modes without benefit.

4. **Tool-call repair loops**: `MODEL_RESPONSE_INVALID`, `MODEL_PROPOSAL_INVALID`, `CAPABILITY_UNSUPPORTED` each spawn retry/repair sub-loops that consume steps and can oscillate indefinitely.

### MD3-Assisted Changes Assessment

- The `loop-intervention.mjs` AdaptiveLoopTracker and `recordToolOutcome` machinery are sophisticated but address symptoms (failure loops) not the root cause (tool-call dependency + success-is-progress bug).
- The `hadSubstantiveProgress` fix addresses the success-as-progress bug.
- The `executeToolCall`/`executeTool` dispatch layer, `validateProposal`, `rethinkAction`, and tool-declaration system constitute the architecture to be removed in V2.

---

## Phase 2 — Architecture Specification

### Three Logical Responsibilities

**A. Reasoning Engine** (model)
- Understands user intent, identifies objective, plans when useful
- Selects execution strategy: shell, Baileys, skill, quick action, hybrid
- Evaluates execution results, changes approaches, determines completion
- Proportional effort: simple tasks = minimal reasoning, complex = appropriate

**B. Execution Engine** (native runtime)
- Direct native shell execution (`run_command`-equivalent)
- Direct Baileys execution (socket ops, messaging, groups, media, events)
- Skill invocation (markdown-based, on-demand)
- Quick-action invocation (optional shortcuts)
- Output collection, error reporting, reliable result return
- NOT a tool-call framework — no declarations, schemas, or dispatch loops

**C. Task State Engine** (store + task memory)
- Current objective, progress, completed/pending operations
- Execution results, errors, recovery history
- Accurate execution history preserved across context compression
- Operation identity + output + result kept associated

### Execution Lifecycle (V2)

```
1. Inbound message → intake + policy screening
2. Reasoning: model reads context + task state, decides intent + execution approach
3. Model emits plain-text execution intent (JSON envelope or natural language)
4. Native execution engine parses intent, checks security, executes directly
5. Results collected, associated with task state
6. Reasoning evaluates: progress made? alternative needed? complete?
7. Repeat or terminate: final answer / pause / wait for user
```

### Security Enforcement (V2)

All existing security preserved, now enforced at the **native execution boundary**:

- Sandbox isolation (workspace-bound filesystem)
- Process permission boundaries
- Authority model: owner / developer / administrator / regular-member
- Group-level authorization (groupPolicy, blocked lists, DM policies)
- Prompt-injection protection (input treated as untrusted data)
- Credential/secret protection (redaction at output, no secrets in shell env)
- Sensitive-action confirmation (destructive ops require verification)
- **Critical difference**: enforcement is independent of model tool calling — it happens when the native engine executes, not when the model proposes

### What Is Removed

- Model tool declarations sent with every request
- Model-generated `tool_call` / `tool_calls` responses
- Tool-call argument parsing and schema validation
- Tool registries used as execution gates
- Tool dispatch loops (`executeToolCall` → `validateProposal` → `executeTool`)
- Tool-call-specific retry/repair mechanisms (`MODEL_RESPONSE_INVALID` repair loops)
- Any orchestration requiring valid tool-call response before execution

### What Is Preserved

- Model response handling, streaming, provider compatibility (OpenAI/Anthropic/custom)
- Context management, compression, memory
- Skills, quick actions, modules, sockets (as optional resources, not gateways)
- Security infrastructure, sandbox, authority controls
- Baileys runtime, pairing, auth state, socket management
- Loop detection (AdaptiveLoopTracker) — now driven by execution results, not tool proposals

---

## Phase 3 — Native Execution Foundation

### Direct Shell Execution

The model no longer calls `run_command` as a tool. Instead:

- Model decides shell execution is appropriate → emits execution intent
- Native execution engine constructs and runs the command via `child_process.spawn`
- Arbitrary command construction, argv or shell pipeline
- Access to system utilities, filesystem, scripts, Python, process management
- Output, exit codes, errors, resulting state all captured
- Respects sandbox permissions (workspace-bound, no auth paths)

### Direct Baileys Execution

- Model decides direct Baileys is appropriate → emits execution intent
- Native engine calls existing Baileys socket methods directly
- Messaging, group ops, media, events, contacts, protocol-level operations
- Existing connection lifecycle, pairing, auth state preserved
- No second competing WhatsApp connection

### Skills & Quick Actions

- Optional resources, not mandatory gateways
- EMMA can choose shell when more appropriate, Baileys when necessary, combine approaches
- Skills loadable via `load_skill` on demand; quick actions run standalone

---

## Phase 4 — Remove Legacy Tool Calling

After Phase 3 native pathways are functional:

- Remove tool declarations from model requests
- Remove `validateProposal`, `executeToolCall`, `executeTool` dispatch
- Remove tool-call parsing (`normalizeToolCallFields`, `extractToolKeyedCall`, etc.)
- Remove tool-call-specific retry/repair
- Keep provider compatibility for normal text responses

---

## Testing & Acceptance

Offline tests with mocked execution:

1. Simple task, no elaborate planning
2. Multi-step repo inspection + modification
3. Arbitrary shell within sandbox
4. Python execution + result collection
5. Direct Baileys (mocked runtime)
6. Skill discovery + invocation
7. Quick-action execution
8. Failed command diagnosis + recovery
9. Repeated-operation + stagnant-progress detection
10. Context preservation across long-running task
11. Unauthorized requests + prompt injection
12. Sensitive-action confirmation
13. Accurate task completion reporting
14. Malformed legacy tool-call structures must not break execution
15. No model tool-call dependency for normal execution

No live WhatsApp account or real credentials used in testing.

---

## Migration & Rollback

- Work on branch `emma-agent-architecture-v2`
- Changes scoped, reviewable, reversible
- Regression tests run before any merge
- `emma-loop-root-cause-investigation` branch (loop fix) remains as baseline
- Rollback: restore `engine.mjs` tool-calling path if V2 native execution proves unstable


---

## Phase 4 — Remove Legacy Model Tool-Calling (PLANNED — not yet implemented)

### What Must Be Removed

1. **Tool declarations** sent to the model with every request (`TOOL_DEFINITIONS`, `STANDARD_AGENT_TOOLS`, `FILE_TOOL_DEFINITIONS`, etc.)
2. **`validateProposal`** — model response parsing as tool proposals
3. **`executeToolCall` / `executeTool` dispatch** — the tool-call mediation layer
4. **Tool-call argument parsing** (`normalizeToolCallFields`, `extractToolKeyedCall`, `unwrapProposalContainer`, etc.)
5. **Tool-call-specific retry/repair** (`MODEL_RESPONSE_INVALID` repair loops, proposal repair)
6. **Any orchestration requiring valid tool-call response before execution**

### What Must Be Preserved

- Model response handling, streaming, provider compatibility (OpenAI/Anthropic/custom)
- `executeTool` remains as the **native execution entry point** — but called directly by the native engine, not via model tool declarations
- Security enforcement via `authorizeExecution` at the native boundary (already in place)
- Context management, compression, memory
- Loop detection (AdaptiveLoopTracker) — now driven by execution results

### Implementation Approach (incremental, reversible)

**Step 4a**: Introduce an "intent envelope" — the model responds with a JSON intent object `{ intent: "shell", command: "..." }` or `{ intent: "baileys", operation: "send_text", ... }` instead of tool calls. The native execution engine parses this.

**Step 4b**: Route model requests through the native engine first; fall back to tool declarations only if the intent can't be parsed (dual-mode transition).

**Step 4c**: Once intent-based execution is stable across regression tests, remove tool declarations entirely.

**Step 4d**: Remove `validateProposal`, `executeToolCall`, and tool-call parsing. Keep `executeTool` as native execution dispatcher.

### Rollback

Restore `engine.mjs` from branch `emma-loop-root-cause-investigation` (which has the loop fix but full tool-calling). The V2 branch keeps `executeTool` as a native dispatcher, so rollback = revert `executeTool` to call the old inline handlers.

---

## Phase 5 — Orchestration Redesign (PLANNED)

Three clean logical boundaries:

1. **Reasoning Engine** (model) — intent + strategy selection, proportional effort
2. **Execution Engine** (native, implemented in Phase 3) — `execution-engine.mjs`
3. **Task State Engine** (store + task memory) — progress, history, completion

Key simplification: remove `rethinkAction` model-based pre-action checks (replace with deterministic authorization at the native boundary already enforced by `authorizeExecution` in `execution-engine.mjs`).

---

## Phase 6 — Integration (PLANNED)

Skills, quick actions, modules, sockets remain as **optional resources** invoked through the native execution engine, not as model-callable tools. Security enforced at the native boundary.

---

## Phase 7 — Regression Tests (PLANNED)

15 acceptance tests (offline, mocked execution) as listed in the architecture doc.

---

## Migration & Rollback Guide

| From | To | How |
|------|-----|-----|
| `emma-loop-root-cause-investigation` (loop fix, full tool-calling) | `emma-agent-architecture-v2` (loop fix + native execution foundation) | Merge V2 branch; `executeTool` now dispatches to native engine |
| Model tool declarations | Native intent envelope | Phase 4 (future, incremental) |
| `executeTool` inline handlers | `execution-engine.mjs` | Done in Phase 3 |

**Rollback**: `git checkout emma-loop-root-cause-investigation` restores the pre-V2 working state with the loop fix intact. All 12 task-loop-fixes tests pass on both branches.

**Current status**: V2 branch has Phase 1-3 complete and tested. Phase 4-7 are documented and ready for implementation when battery/resources allow.

