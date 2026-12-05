---
title: MCP full access - Plan
type: feat
date: 2026-12-05
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

# MCP full access - Plan

## Goal Capsule

- Objective: a user who trusts an AI client connected over MCP (Claude Code, Codex and others) can let it run any command on their saved SSH hosts without answering a card each time, can see at a glance that this is on, and can turn it off at once.
- Product authority: this plan, then `CLAUDE.md` (public repository rules, commit rules), then the port plan's KTD32 to KTD36 (`docs/plans/2026-10-22-1100-feat-hostbay-go-desktop-port-plan.md`), which this plan amends as KTD3 below says.
- Means: a full-access switch on the MCP gate, for every token or for one token, held in memory until Hostbay quits (KTD1, KTD2).
- Open blockers: none. The user pre-approved the work and asked for no questions; choices below are recorded as assumptions.
- Stop conditions: anything that would persist full access, sync it, or let it skip the VPN or skill cards is not built.
- Execution profile: work on `main` in a checkout shared with other sessions; stage only this plan's files; one commit per unit or pair of units; push after each commit; no tag or release.

## Product Contract

### Summary

Settings > MCP gains a "Full access" switch that covers every MCP client, and a per-client switch in the token list. Turning either on opens Go's native dialog and then OS verification, like the in-app agent's bypass. While on, `run_command` and `list_remote_dir` from the covered clients run on any saved SSH host with no card. It lasts until Hostbay quits.

### Problem Frame

Every MCP `run_command` today waits for a card unless the exact command is on that token's allowlist. For a user driving a long task from an external AI client, answering a card per command makes MCP slow to use, while the in-app agent already has a bypass for the same situation.

### Requirements

- R1. With full access on for a client, its `run_command` and `list_remote_dir` requests run on any saved SSH host without a card.
- R2. Full access never skips `upload_file`, `download_file`, `connect_vpn`, `disconnect_vpn` or the in-app agent's `save_skill`: those still ask, because they touch this computer's files, its network, or what steers later requests.
- R3. Byte checks (control, bidi and zero-width characters), the empty-command refusal, the saved-SSH-host-only rule and the job limits still apply under full access.
- R4. Turning full access on, for all clients or one, needs Go's native dialog and OS verification; the dialog names what it allows (any command, any saved SSH host, as the host's SSH user, output returned to the client) and that it lasts until Hostbay quits. Turning it off needs neither.
- R5. Full access is never written to disk, synced or backed up; after Hostbay restarts it is off.
- R6. Revoking a token ends that token's full access.
- R7. Settings > MCP shows when full access is on, for all clients and per client, and offers the switch to turn it off.

### Scope Boundaries

- No MCP audit log. The port plan deferred one until MCP jobs run unattended; full access meets that trigger, so it is the follow-up to weigh next.
- No persistent full access and no per-host scoping.

## Planning Contract

### Key Technical Decisions

- KTD1. Full access lives in memory on `MCPService`: one all-clients flag and a per-token set. `mcp.Server` reads it through a hook on every request, so turning it off applies to the next request. This mirrors the in-app bypass (port plan KTD33) and is the safer choice: a forgotten switch ends at the next quit, and a token copied from a client config cannot inherit it on a later day.
- KTD2. The gate change is one flag on `agentexec.HostRequest`, folded into `HostJobs.Start`'s existing `auto` decision for `run_command` and `list_remote_dir` only. Everything checked before `auto` is unchanged (R3). VPN tools and `save_skill` call `Approvals.Ask`, which never consults the flag (R2).
- KTD3. The port plan's KTD33 bypass bullet and KTD36's "MCP has no modes and no bypass" are amended in place to name this switch, as its Assumptions section allows for a change to KTD33.
- KTD4. While the all-clients switch is on, `CreateToken`'s dialog says the new token gets full access too.

### Assumptions

- "All AI" means every MCP token; a per-token switch is included because it costs a map and a checkbox.
- `list_remote_dir` is covered because `run_command` with full access can already list any folder.

## Implementation Units

- U1. Gate flag. Goal: `HostRequest.Full` lets `run_command` and `list_remote_dir` auto-run. Requirements: R1, R2, R3. Files: `internal/agentexec/hosts.go`, `internal/agentexec/hosts_test.go`. Test scenarios: a writing command runs with no card; upload and download still ask; a newline in the command is still refused; a non-SSH host is still refused; without `Full` a writing command asks.
- U2. Service and server hook. Goal: `SetFullAccess`, `SetTokenFullAccess`, status and token fields, revoke clears, server hook. Requirements: R1, R4, R5, R6. Files: `internal/app/mcp.go`, `internal/app/mcp_test.go`, `internal/mcp/server.go`, `internal/mcp/tools.go`. Test scenarios: on without the dialog is refused and status stays off; once on, `touch` runs with no card; per-token on leaves another token asking; VPN connect still asks; revoke clears the token's flag; off needs no dialog; a fresh service over the same store starts off.
- U3. Settings UI. Goal: the switches, a warning while on, honest texts. Requirements: R7. Files: `src/shell/settings/MCP.tsx`, `src/shell/settings/MCP.test.tsx`, `src/i18n/en.ts`, `src/api.ts`, `src/api.test.ts`, `src/bindings/hostbay/internal/app/mcpservice.ts`, `src/bindings/hostbay/internal/app/models.ts`. Test scenarios: the warning shows when status says on; unticking calls the API with `false`; the binding list test names the new calls.
- U4. Port plan amendment (KTD3). Files: `docs/plans/2026-10-22-1100-feat-hostbay-go-desktop-port-plan.md`.

## Verification Contract

- `go test ./internal/agentexec/ ./internal/mcp/ ./internal/app/` (build `dist/` first with `npm run build` if missing), then `go test ./...`.
- `npx vitest run`.
- Bindings regenerated into a scratch folder with the Taskfile's command, and only the MCP service and model changes copied in, since `-clean=true` would delete the shared checkout's `src/bindings`.

## Definition of Done

- R1 to R7 hold and their tests pass; no dead code from abandoned attempts; commits pushed to `origin/main` with no real names or addresses in them.
