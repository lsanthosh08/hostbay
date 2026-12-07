---
title: AWS manager - side menu, connect on click, profiles, Secrets Manager - Plan
type: feat
date: 2026-12-07
artifact_contract: ce-unified-plan/v1
product_contract_source: ce-plan-bootstrap
execution: code
---

# AWS manager - side menu, connect on click, profiles, Secrets Manager - Plan

## Goal Capsule

- Objective: the AWS tab is reached from the left rail, makes no AWS call until the user picks a profile and region and clicks Connect, lets the user add, edit and delete AWS profiles and sign out of SSO, and gains a Secrets Manager view.
- Product authority: the user's request ("put aws in side menu", profile and secret management, "dont auto connect ... when i select profile and click connect only have to connect"), then this plan, then `CLAUDE.md` (public repository, commit rules).
- Predecessor: `docs/plans/2026-11-23-0922-feat-aws-manager-plan.md` (KTD1 to KTD8 still hold).
- Open blockers: none.
- Execution profile: autonomous; work on `main` in a shared checkout, stage only this plan's files, one commit per unit, push after each commit, no tag or release.

## Product Contract

### Summary

AWS joins the activity rail next to Files. Opening the tab or choosing a profile or region calls nothing; Connect loads the account and the current view, Disconnect drops it. A Profiles dialog creates, edits and deletes profiles in `~/.aws/config` and `~/.aws/credentials` and signs out of SSO. A Secrets view lists the region's secrets and reveals, copies, creates, updates and schedules deletion of one, each change behind a confirmation.

### Requirements

**Navigation**

- R1. The activity rail has an AWS entry (the AWS icon) that opens the AWS tab, or focuses it when open, like the Files entry. The start page button keeps working, and the palette lists the entry.

**Connect on click**

- R2. Opening the tab, choosing a profile, or choosing a region makes no AWS API call. The region picker offers the built-in region list and the profile's region before any connection.
- R3. A Connect button loads the account and the current view for the chosen profile and region. Disconnect clears the account, rows and errors.
- R4. Choosing another profile or region while connected disconnects (rows and account cleared, any answer still on its way dropped) until Connect is clicked again.
- R5. Switching between EC2, RDS and Secrets while connected loads that view.

**Profiles**

- R6. A Profiles dialog lists every profile, and for each says its kind, decided from the profile's own keys only: SSO when it has `sso_start_url` or `sso_session`, access key when it has `aws_access_key_id`, in both cases with no `role_arn`, `source_profile` or `credential_process`; everything else is other.
- R7. Create or edit an SSO profile (start URL, SSO region, account ID, role name, default region) or an access-key profile (access key ID, secret access key, default region). The secret access key is never sent back to the page; leaving it blank on edit keeps the stored one. Keys are written only to the credentials file, the rest to the config file, as the AWS CLI does.
- R8. A profile of kind other can be deleted but not edited (Hostbay does not understand its settings well enough to rewrite them). Its region can still be changed.
- R9. Delete removes the profile's section from both files after a confirmation naming the profile. The confirmation, and saving a new secret key, say that the previous file (old keys included) stays in `<file>.hostbay.bak` until the next save.
- R10. SSO sign out runs `aws sso logout`, which signs out of every SSO session on this computer (the dialog says so), drops Hostbay's cached credentials setups, and disconnects the tab.
- R11. Writing keeps every other section, comment, unknown key and nested block; it backs each file up beside itself before writing, writes atomically, and keeps the credentials file at mode 0600.

**Secrets Manager**

- R12. A Secrets view next to EC2 and RDS lists the region's secrets: name, description, last changed, rotation on or off.
- R13. A secret's value is fetched only when the user clicks Reveal, and is hidden again when the user hides it, changes view, disconnects, or leaves the tab (another tab in front, since hidden tabs stay mounted). Copy puts the value on the clipboard from Go without showing it, and Go clears the clipboard 60 seconds later if it still holds that value.
- R14. Create a secret (name, description, value) and put a new value, each behind a confirmation naming account, region and secret.
- R15. Delete schedules deletion with a recovery window of 7 to 30 days (default 30), behind a confirmation that states the window.
- R16. Secret values never go to a log, an error message, the MCP server, or any file Hostbay writes.

### Scope Boundaries

- Renaming a profile; editing `sso-session` sections (shared by several profiles, so a profile that uses one shows its start URL and SSO region read-only); assume-role profile forms.
- Binary secrets are shown as "binary, not shown" and cannot be edited; restoring a secret scheduled for deletion, rotation setup, tags, KMS keys and resource policies are out.
- No MCP tools for AWS.

## Planning Contract

### Key Technical Decisions

- KTD9. **The rail entry is a registry action that opens a tab**, like `files.open` in `src/actions/registry.ts`; `AppCommands` gains `openAws`, wired in `src/shell/AppShell.tsx` to the existing `openAws` in `SessionsProvider`.
- KTD10. **Connection is page state.** The Go service stays stateless (KTD1). `AwsTab` keeps a `connected` flag; `load` itself returns at once while it is unset, so the effect, Refresh and the reload after an instance action all obey one guard. Scope changes go through one pure reducer in `src/tabs/aws/aws.ts`, so the vitest suite checks that no profile or region change leaves the tab connected without a DOM test library (the repo has none). The region list before connecting comes from a new `AwsKnownRegions()` that returns the built-in list without any call.
- KTD11. **INI edits are line edits.** A new `internal/awsapi/inifile.go` reads a file into lines, finds a section by the same name normalisation `readINI` uses, and sets or deletes top-level keys in place, appends new keys after the section's last key, appends new sections at the end, and removes a whole section. Anything it does not touch is written back byte for byte. Values with a newline, and names outside `[A-Za-z0-9._-]`, are refused, so a form field cannot add a key or a section.
- KTD12. **Profile writes back up then replace.** Before writing, the existing file is copied to `<file>.hostbay.bak` (mode 0600). The new content goes to a temporary file in the same folder, mode 0600 for credentials (and the existing mode, else 0600, for config), then renamed over the original. A file that is a symlink is resolved first, so the link stays and its target is replaced. The `~/.aws` folder is created 0700 when missing. Line endings (CRLF) and a missing final newline are kept.
- KTD13. **SSO profiles are written in the legacy single-profile form** (`sso_start_url`, `sso_region`, `sso_account_id`, `sso_role_name`, `region`), which the SDK and the CLI both read. A profile that already uses `sso_session` keeps it, and only its account ID, role name and region are written: the session section is shared, so its start URL and SSO region are shown read-only. Switching kind removes the other kind's keys (`sso_*`, or the keys and `aws_session_token` in the credentials file).
- KTD14. **Secrets Manager is a JSON 1.1 call** beside `query` in `internal/awsapi/client.go`: a `jsonCall(ctx, service, target, in, out)` that signs a POST with `X-Amz-Target` and `Content-Type: application/x-amz-json-1.1`, and reads `__type` and `message` from an error reply. `go.mod` has no `service/secretsmanager` module, so no module is added (as KTD3 did for EC2 and RDS). Create and put send a random `ClientRequestToken`.
- KTD15. **Copy happens in Go.** `AwsSecretCopy` fetches the value and writes it with the app clipboard, as MCP token creation does (`internal/app/mcp.go`); the page gets only whether it worked. Reveal returns the value to the page, which keeps it in component state only.
- KTD17. **Sign out runs the CLI directly and flushes the credentials cache.** `aws sso logout` is not interactive, so Go runs it with `CLIEnv` and a timeout (not in a terminal tab) and knows when it finished. It changes neither AWS file, so `filesStamp` would keep a cached provider alive; `awsapi.ForgetCredentials()` then empties `credsCache`.
- KTD18. **Wails does not log binding payloads here.** Wails logs call arguments and results only at Debug level in a non-production build; `main.go` sets no log level (Info) and production builds discard the log.
- KTD16. **Errors never carry a value.** The AWS error path decodes only `__type` and `message`; `jsonCall` never includes the request body in an error.

### Implementation Units

### U1. Rail entry and connect on click

**Requirements:** R1 to R5. **Files:** `src/actions/registry.ts`, `src/shell/AppShell.tsx`, `src/tabs/aws/AwsTab.tsx`, `src/tabs/aws/aws.ts`, `src/tabs/aws/aws.test.ts`, `src/i18n/*` (new strings), `internal/app/aws.go` (`AwsKnownRegions`), `internal/awsapi/ec2.go` (export the list), bindings, `src/api.ts`, any test that builds an `AppCommands`.

**Test scenarios:** picking a profile or region while connected gives `connected: false` and clears rows; connect sets it; disconnect clears account and rows; view change keeps connection.

### U2. Profile writing

**Requirements:** R6 to R11. **Files:** `internal/awsapi/profiles.go` (`Kind`), `internal/awsapi/inifile.go`, `internal/awsapi/profilewrite.go`, `internal/awsapi/inifile_test.go`, `internal/app/aws.go` (`AwsProfileGet`, `AwsProfileSave`, `AwsProfileDelete`, `AwsSignOut`), bindings, `src/api.ts`, `src/tabs/aws/ProfilesDialog.tsx`, `src/tabs/aws/AwsTab.tsx`.

**Test scenarios:** round trip of a file with comments, nested `s3 =` block, other sections and unknown keys keeps all of them; set replaces in place and appends new keys and sections; delete removes only that section; newline and bad names refused; credentials written 0600 and backed up; editing with a blank secret keeps the stored one; switching SSO to keys removes `sso_*`; `sso_session` profile writes its session section; `Profile` kinds detected; `[default]` versus `[profile default]`; duplicate sections all removed on delete; a key appended after an indented nested block goes after the block; CRLF and missing final newline kept; a symlinked file keeps its link; an existing profile with an unusual name can still be deleted.

### U3. Secrets Manager

**Requirements:** R12 to R16. **Files:** `internal/awsapi/client.go` (`jsonCall`), `internal/awsapi/secrets.go`, `internal/awsapi/secrets_test.go` (httptest), `internal/app/aws.go` (`AwsSecrets`, `AwsSecretValue`, `AwsSecretCopy`, `AwsSecretCreate`, `AwsSecretPut`, `AwsSecretDelete`), bindings, `src/api.ts`, `src/tabs/aws/SecretsView.tsx`, `src/tabs/aws/AwsTab.tsx`, `src/shell/SessionLayer.tsx` (passes `visible={shown}` to `AwsTab`, as `MonitorTab` gets it).

**Test scenarios:** list follows `NextToken` and decodes dates and rotation; request carries the right target, content type and signature header; value returned for string, binary flagged; create and put send a client request token; delete sends the recovery window and refuses one outside 7 to 30; an error reply gives `APIError` with code (the part after `#` in `__type`) and `message` or `Message`, and no request body.

### U4. Review

Run `ce-code-review` on the three units, fix confirmed findings, one commit per fix.

## Verification Contract

- `go test ./internal/awsapi/` and `SDKROOT=/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk go test . ./internal/app`.
- `npx tsc --noEmit -p .` (or the repo's build) and `npx vitest run`.
- Not verified in the GUI against a live account (the user's production Hostbay may be running); say so in the report.

## Review

Document review (2026-12-07): a combined coherence, feasibility and scope reviewer and a security-lens reviewer; the cross-model pass did not run. Applied: kind rule (R6), shared `sso-session` read-only (KTD13), `visible` prop for hide-on-leave (U3), one `load` guard (KTD10), backup note in confirmations (R9), clipboard clear (R13), direct sign-out run (KTD17). Dismissed: "rail entry already exists" (the reviewer read the working tree after U1 was built).

## Definition of Done

R1 to R16 hold, tests pass, commits pushed to origin main, report lists what was left out.
