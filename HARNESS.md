# HARNESS.md — Mekong CLI v7 Runtime Constitution

Mekong CLI v7 enforces its runtime invariants in code and CI (`test/architecture-gates.test.ts`), not prose alone.

## 1. Canonical 10-Stage Lifecycle (`PevRuntime`)

`GOAL` (with folded `CONTEXT`) -> `PLAN` -> `DELEGATE` -> `EXECUTE` -> `OBSERVE` -> `VERIFY` -> `REPAIR` (hard cap 3 attempts) -> `REMEMBER` -> `COMMIT`.

## 2. Twelve-State Execution Truth (`ExecutionTruthStatus`)

`PLANNED`, `SIMULATED`, `QUEUED`, `RUNNING`, `WAITING_APPROVAL`, `RETRY_WAIT`, `VERIFIED_SUCCESS`, `EXECUTION_FAILED`, `VERIFICATION_FAILED`, `BLOCKED`, `CANCELLED`, `UNAVAILABLE`.

- Simulated runs (`simulated: true`) never report `VERIFIED_SUCCESS`.
- `verifiedSuccessClaimPermitted === true` if and only if `truthStatus === "VERIFIED_SUCCESS" && executionOutcome === "EXECUTED" && verificationOutcome === "VERIFIED_SUCCESS" && simulated === false`.

## 3. Single Fail-Closed Governance Path

- `LOW` -> `SAFE` (auto-execute + audit)
- `MEDIUM` -> `SAFE` (auto-execute + mandatory audit)
- `HIGH` -> `REVIEW_REQUIRED` (`WAITING_APPROVAL`, single-use payload-bound approval)
- `CRITICAL` or unknown -> `FORBIDDEN` (always denied)
- `untrustedContext === true` restricts capabilities to `LOW` only and can never self-approve or escalate privileges.

## 4. Separation of Duties & Zero-Trust Credentials

- Credentials are encrypted with AES-256-GCM + AAD (`["mekong-v7/credential/v1", owner, connectionId]`).
- Agents never submit or read raw credentials over MCP (`credential_not_accepted`).
- Invoker tokens (`mcp:invoke`) are refused on management mutations (`403 separation_of_duties`).
- Approvals require `requesterClientId !== decidedByClientId`, canonical SHA-256 `argsDigest`, and destination `fingerprint` match.

## 5. Compact MCP Discovery Budget

Initial `tools/list` exposes only compact meta-tools (`mcp_list_servers`, `mcp_search_tools`, `mcp_get_tool`, `mcp_call_tool`) staying strictly `< 2,000` estimated tokens (`JSON.stringify(tools).length / 4 < 2000`).
