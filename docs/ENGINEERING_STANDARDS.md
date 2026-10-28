# General Code Readability Standard

## Purpose

Code must be easy for another person to inspect for correctness, security,
failure modes, and business-rule changes.

Working code is not sufficient. Prefer control flow, data transformations, and
side effects that can be understood without mentally executing a large function.

This standard applies to JavaScript and TypeScript application code. It is
intended for both human contributors and AI coding agents, and can be reused
across projects. General principles can be applied elsewhere, but the syntax
and examples below are JavaScript and TypeScript oriented.

## Core Rule

Write code for the next reviewer, not to minimize file length or line count.

A function should have one primary responsibility. Split validation,
authorization, transformation, resource selection, state changes, and
notifications into named helpers when combining them would make the function
difficult to inspect.

Do not mechanically extract every block. A helper should add a meaningful name,
a useful boundary, or a clearer view of correctness and failure handling.
An orchestration function may coordinate multiple stages while keeping their
sequencing, transaction boundaries, and failure behavior visible.

## Formatting Rules

The repository's formatter and lint configuration are the source of truth for
configured formatting choices. Do not maintain a contradictory second spec here.
Preserve existing project conventions and avoid unrelated formatting churn.

For new JavaScript or TypeScript code without an established style, use these
provisional defaults until the project adopts explicit configuration:

- Use 2 spaces for indentation.
- Use semicolons.
- Use trailing commas in multiline objects, arrays, function calls, and imports
  where supported by the toolchain.
- Target a maximum line length of 100 characters; do not obscure clear code just
  to satisfy a line-length target.

The following layout guidance supports inspection beyond formatter choices:

- Put one statement on each line.
- Put one object property per line in multiline object literals.
- Put one function argument per line in multiline calls when expansion improves
  inspection; follow the formatter for purely mechanical layout.
- Put each condition on its own line when an `if` condition is long or contains
  more than one logical operator, where this improves the grouping's clarity.
- Use parentheses around multiline expressions when needed to make grouping
  explicit. Do not add redundant parentheses merely because a line wraps.
- Do not add blank lines merely for visual padding.
- Use one blank line to separate logical stages of a function.

## Control Flow

Do not combine validation, mutation, and control flow in a dense statement.

Avoid:

```js
if (!payload || payload.type !== "update") throw new Error("Invalid payload");
```

Prefer:

```js
const isUpdate = payload?.type === "update";

if (!isUpdate) {
  throw new Error("Invalid update payload");
}
```

This example demonstrates visible branching; it is not a complete payload
schema validator. Validate other fields at the appropriate trust boundary.

Short guards may remain concise when their condition is self-evident and does
not contain compound business logic. Do not introduce a named boolean solely
to expand an obvious condition.

Do not place assignments inside conditions. Keep asynchronous work visible:

```js
const existingRecord = await repository.findById(recordId);

if (!existingRecord) {
  selectedRecord = candidateRecord;
  break;
}
```

The `break` assumes an enclosing loop. This snippet illustrates a decision
inside that loop, not a complete function.

## Name Important Decisions

Introduce named variables for important business decisions, security checks,
and non-obvious predicates. A reviewer should be able to understand why a
branch exists without reconstructing its meaning from operators.

Avoid:

```js
const candidates = records
  .filter((record) => !requestedId || record.id === requestedId)
  .sort((first, second) => (second.priority || 0) - (first.priority || 0));
```

Prefer:

```js
const candidates = records
  .filter((record) => {
    const isRequestedRecord = record.id === requestedId;
    const allowAnyRecord = !requestedId;

    return allowAnyRecord || isRequestedRecord;
  })
  .sort(comparePriority);
```

This retains the original example's assumption that a falsy requestedId means
no selection constraint. If zero or an empty string can be a valid identifier,
use the actual absence rule instead. Naming a predicate does not validate its
semantics. The named comparator is shown in Collection Operations below.

## Split by Responsibility

Consider extracting a helper when one or more of the following makes the
function difficult to inspect or hides a meaningful boundary:

- A function performs more than one external side effect.
- A block represents a named business concept.
- A condition contains authorization, identity, tenancy, or ownership logic.
- A transformation has domain meaning, such as timestamp normalization.
- A loop includes I/O, such as database, file, or network operations.
- The happy path requires scrolling to understand.
- A section has a meaningful independently testable contract.
- An error represents a distinct domain rule.

These are review prompts, not automatic extraction triggers. A short function
can legitimately coordinate several side effects. Almost any block can be
extracted; extraction is useful only when its name or boundary improves clarity.
Do not hide transaction ownership or sequencing behind a collection of helpers.

For an input-processing handler, separate the applicable stages: parse input,
validate its structure, authenticate and authorize, normalize fields, resolve
dependencies, apply domain rules, enforce idempotency, select resources, persist
changes, and build the response. Include only stages the actual workflow needs.
The handler should orchestrate substantial stages rather than implement every
stage inline. Place validation before any operation that depends on that
validation; a structural example does not prescribe one universal stage order.

The handler should show its happy path from top to bottom:

```js
export const handler = async (event) => {
  const context = createRequestContext(event);

  try {
    const request = parseRequest(event.body);

    await authorizeRequest(context, request);

    const normalizedRequest = normalizeRequest(request);
    const resource = await resolveResource(normalizedRequest);

    await validateRequest(normalizedRequest, resource);

    const record = await saveRequest({
      context,
      request: normalizedRequest,
      resource,
    });

    await sendSuccessResponse({
      context,
      request: normalizedRequest,
      record,
    });
  } catch (error) {
    await sendErrorResponse({
      context,
      error,
    });
  }

  return {
    statusCode: 200,
  };
};
```

This is a structural example, not a universal HTTP handler or a complete input
validation strategy. Its unconditional 200 is appropriate only if the transport
contract explicitly calls for acknowledging a processed event after the response
is delivered through another channel. Do not copy that behavior into an ordinary
HTTP API without checking its response contract. Likewise, an acknowledgement
must not suppress a retry the workflow actually requires.

The example assumes context creation may fail outside the catch and that the
response helpers own the applicable delivery behavior. Adapt those boundaries
and any persistence/notification consistency guarantees to the real application.

## Error Handling

- Throw errors close to the rule that failed.
- Describe the violated rule in the error message, not just an implementation
  detail; preserve useful internal diagnostic context separately.
- Do not silently substitute invalid values.
- Preserve enough context to handle or report a failure safely.
- Do not expose stack traces, sensitive internal identifiers, database details,
  or secrets to external callers.
- Distinguish expected domain errors from unexpected system failures when the
  application needs different responses or logging severity.
- Avoid broad `catch` blocks that obscure the failure stage unless the error is
  logged or propagated with enough context. Boundary-level catches may be
  appropriate when their response, retry, and propagation behavior is explicit.

## Data Transformation

Do not mutate externally supplied objects unless mutation is explicitly part of
the function contract.

Avoid:

```js
request.timestamp = normalizeTimestamp(request.timestamp);
```

Prefer:

```js
const normalizedRequest = {
  ...request,
  timestamp: normalizeTimestamp(request.timestamp),
};
```

Mutation is appropriate for local, tightly scoped objects when it materially
improves clarity and cannot affect callers. This spread is a shallow copy; nested
objects remain shared unless they are separately copied or left unmodified.

## Boolean Expressions

- Prefer positive names such as `isAuthorized`, `hasRecord`, and `isValidInput`.
- Avoid double negatives.
- Do not use truthiness when zero or an empty value has meaning.
- Use explicit checks when validating external input.

Avoid:

```js
if (!request.requestId) {
  throw new Error("Missing request ID");
}
```

Prefer:

```js
const hasRequestId =
  typeof request.requestId === "string"
  && request.requestId.trim().length > 0;

if (!hasRequestId) {
  throw new Error("Missing request ID");
}
```

This example assumes request has already been validated as an object and the
contract requires a non-empty string identifier. Follow the actual identifier
contract; do not reject valid numeric identifiers by copying this example.
The formatter may place the logical operator differently without changing intent.

## Asynchronous Code

- Make asynchronous side effects visually obvious with `await`.
- Avoid hiding I/O in dense expressions when a named intermediate improves
  reviewability.
- Avoid sequential I/O in a loop when a clearer query or bounded parallel
  operation is safe.
- Do not parallelize operations that depend on each other or whose ordering
  affects correctness.
- Keep `try` blocks narrow enough that the failure stage remains clear, while
  preserving any necessary boundary-level handling.
- Do not introduce unbounded concurrency just to avoid a sequential loop.

## Collection Operations

Use chained `map`, `filter`, `sort`, and `reduce` only when each callback is
short and obvious. Break a chain into named stages when it includes multiple
business rules, non-trivial callbacks, sorting fallbacks, or asynchronous work.

Use named comparators for domain ordering:

```js
const comparePriority = (firstRecord, secondRecord) => {
  const firstPriority = firstRecord.priority ?? 0;
  const secondPriority = secondRecord.priority ?? 0;

  return secondPriority - firstPriority;
};
```

This example treats null and undefined priorities as zero. That is a domain
assumption, not a universal default. Choose fallback behavior according to the
data contract. Remember that `sort` mutates its receiving array; copy first or
use a supported non-mutating alternative when the input must be preserved.

## Comments

Comments should explain why a decision exists, not repeat what the code says.

Good:

```js
// A request ID is unique only within the identity that submitted it.
const existingRecord = await repository.findByIdentity(
  request.identity,
  request.requestId,
);
```

Poor:

```js
// Find the existing record.
const existingRecord = await repository.findByIdentity(
  request.identity,
  request.requestId,
);
```

If a comment is needed to explain what a block does, consider extracting the
block into a well-named helper first. Do not force extraction when the comment
explains an external constraint or the helper would add only indirection.

For a deliberate simplification with a consequential limitation, a `ponytail:`
comment should state the real ceiling or assumption and the revisit condition:

```js
// ponytail: A full scan is acceptable for this bounded configuration list.
// Revisit if it becomes an unbounded user-managed collection.
```

Do not invent a limit, benchmark, or upgrade plan merely to write the comment.

## Naming

- Use domain names instead of generic names such as `data`, `result`, `item`,
  or `temp`, except in very small scopes where their meaning is obvious.
- Prefer `normalizedRequest` over `requestJSON` when the value represents a
  normalized request rather than a JSON string.
- Prefer `selectedResource` over `resource` when selection is significant.
- Name response values for what they represent, such as `acknowledgement` or
  `summary`, instead of `result`.
- Use verbs for functions, such as `parse`, `validate`, `authorize`, `resolve`,
  `select`, `create`, `send`, and `normalize`.
- Use nouns for values, such as `existingRecord` and `candidateRecords`.

## Review Checklist

Before completing a change, inspect it and ask:

- Can the happy path be understood from function and variable names?
- Are meaningful failure paths and their handling also understandable?
- Does each function have one primary responsibility, or a clear orchestration
  role with visible sequencing?
- Are authorization and input validation clearly visible where applicable?
- Are external side effects isolated or coordinated clearly and visibly?
- Are transaction, ordering, response, and retry requirements preserved?
- Does every compound condition have a clear name or simple structure?
- Are errors actionable and safe for their audience?
- Are multiline objects and calls expanded where this improves inspection?
- Is any line dense enough that a reviewer must mentally parse several rules?
- Would extracting a meaningful block clarify a contract, or merely add indirection?
- Are mutation, units, coordinate spaces, and state transitions clear where used?
- Did formatting hide complexity rather than remove it?
- Is the changed behavior connected to the actual workflow?
- Were relevant checks executed and their limitations reported accurately?

## Instructions for AI Coding Agents

When modifying code:

1. Preserve existing behavior unless the task explicitly requests a behavior
   change or a correctness issue requires a disclosed change.
2. Improve readability while making the requested change; do not make code
   denser merely to reduce line count.
3. Extract helpers for distinct responsibilities when that makes the code easier
   to inspect, rather than creating one large function or excessive indirection.
4. Avoid refactoring unrelated code unless required for correctness,
   readability, or testability of the requested change. Keep such changes scoped.
5. After editing, inspect changed code for long lines, dense conditions, mixed
   responsibilities, unclear names, and hidden side effects.
6. State trade-offs or behavior changes explicitly in the implementation note.
7. Do not claim code is readable only because it passes tests or linting. Tests
   provide evidence about behavior; readability still requires human inspection.

## Problem History

Record significant problems in the relevant domain docs, or
[PROBLEM_HISTORY.md](PROBLEM_HISTORY.md) when no better record exists.

Use short, direct sentences and common words, in the spirit of ASD-STE100 style.
This instruction does not claim formal ASD-STE100 compliance.

State what failed, what you tried, the observed or measured result, and what
still does not work. Separate test results from possible causes. Update the
record when a new test changes the result. Do not delete a meaningful failed
trial from the history only because the code was removed.

Do not record every transient debugging step. Preserve the findings that explain
a decision, establish a limitation, or prevent repeated failed work.
