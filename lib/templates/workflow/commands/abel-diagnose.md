---
name: abel-diagnose
description: Diagnose bugs from evidence and apply minimal regression-tested fixes.
category: abel
tags: [abel, diagnosis, bugfix, TDD]
argument-hint: <problem-description>
---

<!-- ABEL:START -->
# abel-diagnose

Find the verified root cause of the reported problem, then fix it with a regression test and minimal patch.

## Rules

- Follow the repository instructions and the Diagnose column of its Stage Skill Matrix.
- State assumptions and unknowns before any write. If a critical unknown prevents reliable reproduction, changes fix scope, or affects safety, stop and ask the user.
- Retrieve project context with `rg`, `rg --files`, `git grep`, and direct file reads. Use logs, traces, tests, and project evidence before forming conclusions.
- Do not apply a fix until evidence supports the root cause. Do not broaden scope to speculative cleanup.
- Use unified diff patches for every change.

## Process

1. Restate the observed failure and expected behavior. Identify the smallest affected boundary and relevant verification command.
2. Reproduce the problem when safe. Record the command, environment facts, output, and failure identity. If it cannot be reproduced, distinguish missing evidence from disproven hypotheses.
3. Trace the failing path through callers, state transitions, data boundaries, and nearby tests. Compare working and failing cases.
4. Form the smallest falsifiable root-cause hypothesis and test it against the evidence. For multiple issues, identify dependencies or file conflicts before editing.
5. Red: add or update a focused regression test and run it before the fix; require failure for the verified root cause. If no meaningful executable regression is possible, state why and stop for direction.
6. Green: apply the smallest fix and rerun the regression test. Preserve unrelated behavior and user-owned state.
7. Refactor only if needed for clarity, keeping the regression and affected tests green.

## Final Verification

- Run the regression test, affected suite, and any proportionate broader suite.
- Review the complete diff for scope, side effects, security, secrets, and runtime state accidentally added to the repository.
- Report the verified root cause with evidence, modified files, Red/Green results, final verification commands, and residual risks or unresolved issues.
<!-- ABEL:END -->
