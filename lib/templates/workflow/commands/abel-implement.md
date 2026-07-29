---
name: abel-implement
description: Implement an OpenSpec change with test-first Red, Green, Refactor cycles.
category: abel
tags: [abel, implementation, TDD]
argument-hint: [change_name]
---

<!-- ABEL:START -->
# abel-implement

Implement one ready OpenSpec change with minimal, verified patches.

## Rules

- Follow the repository instructions and the Implement column of its Stage Skill Matrix.
- Before any write, state assumptions and unknowns explicitly. If a critical unknown could change behavior, scope, architecture, or safety, stop and ask the user or return to `/abel-design --change <change-name>`.
- Retrieve project context with `rg`, `rg --files`, `git grep`, and direct file reads.
- Use unified diff patches and stay inside the task's declared scope. Do not invent missing product or architecture decisions.

## Readiness

1. Resolve `<change-name>` from the explicit argument; ask only if it is missing or ambiguous.
2. Run `openspec status --change <change-name> --json`. Read `schemaName`, `changeRoot`, `artifactPaths`, `applyRequires`, and artifact states; every required artifact must be done.
3. Inspect `openspec schema which <schemaName> --json`. Resolve its concrete `apply.tracks` file inside `changeRoot`; never guess a task filename.
4. Run `openspec validate <change-name> --strict --type change` and `openspec instructions apply --change <change-name> --json`.
5. Read the reported artifacts, tracking file, affected source, and nearby tests. Confirm that every task states scope, dependencies, Requirement/Scenario, Red failure, Green behavior, and verification commands.
6. Run the affected tests and full suite as a baseline. Record commands, exit status, and existing failure identities; an existing failure is not the target Red.

If readiness is incomplete or inconsistent, stop without product writes and return the issue to design.

## TDD Cycle

For each incomplete task, in dependency order:

1. Red: add or update the smallest executable test or static check, then run it. It must fail for the target's expected reason before implementation changes. If it passes or fails for another reason, stop and resolve the mismatch.
2. Green: apply the minimal implementation patch and rerun the Red command until it passes.
3. Refactor: simplify only where useful, keeping the target and affected tests green after each code change.
4. Run the task's affected verification. Review the diff for unintended behavior, unrelated edits, security issues, and leaked runtime state.
5. Leave the task incomplete in `apply.tracks` until final verification succeeds.

## Final Verification

- Run all target tests, affected suites, and the same full-suite baseline command. Require no new failure identities.
- Rerun `openspec validate <change-name> --strict --type change` and inspect `openspec status --change <change-name> --json`.
- Only after those checks pass, mark each implemented task complete in the file resolved from `apply.tracks`; require exactly one matching task ID. Rerun validation and status after this completion-only patch.
- If any verification fails, ensure those tasks remain incomplete or restore them to incomplete so a resumed run selects them again.
- Review the complete unified diff and report changed files, Red/Green evidence, final verification, baseline exceptions, and residual risks.
- Do not archive automatically; `/opsx:archive` remains a separate user-authorized action.
<!-- ABEL:END -->
