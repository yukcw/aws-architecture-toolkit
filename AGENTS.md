# Agent Guidance

This file gives shared workflow rules. Put repository-specific commands,
ownership boundaries, and task routes in
[docs/REPOSITORY_CONTEXT.md](docs/REPOSITORY_CONTEXT.md).

## Priorities

Priority order: correctness/safety/explicit requirements > source-of-truth boundaries/contracts/complete workflows > readability/verifiability > minimal scope/complexity > line/file count.

Never weaken a higher priority to optimize a lower one. Follow the active
instruction hierarchy and applicable local instructions.

## Reading

- Always read this file and [docs/REPOSITORY_CONTEXT.md](docs/REPOSITORY_CONTEXT.md).
- On demand, use the context routes to choose [README.md](README.md), detailed
  [ENGINEERING_STANDARDS.md](docs/ENGINEERING_STANDARDS.md),
  [LESSONS.md](tasks/LESSONS.md), domain docs, and relevant source or config.
- Documentation alone does not prove that a command or behavior exists. Inspect
  source and configuration when needed.

## Workflow

For non-trivial work—multiple meaningful steps, cross-component changes, or
material risk or uncertainty:

1. Define scope, observable outcomes, assumptions, acceptance criteria, and
   checks. Use planning mode if available; otherwise write a concise plan.
   Track one active checkpoint in [tasks/TODO.md](tasks/TODO.md), preserving
   other contributors' plans.
2. Follow relevant context routes. Trace the requested workflow, affected
   callers, and contracts. Identify a check that could fail if each outcome is
   missing.
3. Wait for approval when requested or when a material choice affects scope,
   behavior, or authorization. Otherwise proceed. If evidence changes scope or
   repeated fixes fail, pause affected work and revise the plan. Surface
   conflicts between the request and a repository contract.
4. Implement the smallest complete change at the owning boundary. Fix root
   causes, preserve behavior outside scope, and connect tests and documentation
   to changed behavior. Avoid unnecessary files, abstractions, and dependencies;
   follow local dependency policy.

## Context and safety

- Do not import assumptions from another repository. Treat remembered or copied
  context as unverified; do not invent commands, architecture, documents, or
  provenance. Flag missing or unrelated references rather than guessing.
- For a new or unconfigured repository, use the brief and existing files as
  evidence. Add only supported purpose or setup facts, verify commands before
  claiming they work, and keep unknowns explicit. Ask when an unknown changes
  the work; pause only affected work.
- Preserve staged, unstaged, and untracked work. Do not reset or revert user
  changes, weaken security or tests, alter shared environments, deploy, or
  perform destructive actions without authorization.
- Do not trade away trust-boundary validation, security, accessibility,
  data-loss protection, clear error handling, or explicit requirements for
  brevity.
- Delegate only bounded, independent work that benefits from separate context.
  Respect privacy, authorization, and tool limits. Keep ownership clear; the
  primary agent owns integration and verifies results.

## Solution choice

Simplicity ladder: no change -> existing helper -> standard library/platform -> installed dependency -> custom code that meets the full requirement and edge cases.

## Verify and hand off

- Before claiming completion, map every requested outcome to its implementation
  location and a falsifiable check. Test the requested behavior, not a proxy.
- Run relevant focused checks and add regression coverage for changed behavior.
  Use existing tools and commands. Exercise the real workflow when an isolated
  test cannot show that the change is connected; run broader checks when risk or
  results require them.
- Investigate failures using available reproductions, logs, and errors.
  Distinguish introduced, pre-existing, flaky, and environment failures using
  evidence. Compare with the intended base when relevant; do not assume a
  branch name or switch branches to get a comparison.
- Inspect the change for omissions, unintended edits, readability, and
  contract violations. Preserve validation and security protections.
- Report the checks actually run, their results, behavior changes, unverified
  outcomes, trade-offs, and remaining risks. Redact secrets and sensitive data
  from logs or evidence. Never claim an unrun check passed or that passing
  checks prove no bugs remain. If blocked, state what is unverified and why.
- If a mitigation is necessary, state the remaining defect and revisit
  condition; get approval when required.

## Retained context

- Record substantive, repository-specific corrections in
  [tasks/LESSONS.md](tasks/LESSONS.md) with a concrete prevention check. Put
  general engineering rules in the standards file.
- Record significant failures, measurements, and decisions in the relevant
  domain record; do not turn it into a log of transient debugging.

## Resume

1. Read the Current checkpoint in [tasks/TODO.md](tasks/TODO.md).
2. Inspect `git status` and relevant diffs.
3. Verify stale checkpoint claims against current files and checks.
4. Continue from the next concrete action and update the checkpoint with evidence.
