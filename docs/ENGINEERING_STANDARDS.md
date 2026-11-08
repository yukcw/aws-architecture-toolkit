# General Code Readability Standard

## Quick checklist

- Meet every explicit outcome; do not substitute an easier proxy.
- Keep happy paths, failure paths, and side effects visible.
- Keep functions focused, or make orchestration and sequencing clear.
- Validate untrusted input; handle errors explicitly; never hide invalid data with a fallback.
- Name consequential decisions and assumptions.
- Make units and state transitions clear where they matter.
- Preserve caller data and required order, transaction, and retry behavior.
- Make I/O, resource ownership, and concurrency visible and bounded.
- Explain why in comments; state consequential limits and revisit conditions.
- Follow formatter and linter configuration as the source of truth.
- Map each requirement to its implementation and falsifiable evidence.
- Put measurable size and complexity limits in lint configuration.
- Inspect the change and report checks, results, and gaps.

## Detailed guidance (read when relevant)

### Purpose

Code should be easy to inspect for correctness, security, failure modes, and
business-rule changes. Working code is not enough; do not minimize line count at
the cost of understanding.

This standard applies to JavaScript and TypeScript. Apply the general principles
to other languages while following their established project conventions.

### Formatting and layout

The project's formatter and lint configuration are the source of truth. Do not
add a conflicting prose specification or unrelated formatting churn.

For new JavaScript or TypeScript code without an established style, use these
defaults until the project defines otherwise:

- Use 2 spaces for indentation, semicolons, and trailing commas in multiline
  constructs where supported.
- Aim for a maximum line length of 100 characters, but do not obscure clear code
  to meet it.
- Put one statement per line and one property per line in multiline objects.
- Expand long conditions and calls when this makes grouping or arguments easier
  to inspect.
- Use parentheses to show meaningful grouping, not only because a line wraps.
- Separate logical stages with one blank line; do not add blank lines for
  padding.

### Control flow and responsibilities

Do not combine validation, mutation, and branching in a dense expression.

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

A short guard is fine when its condition is self-evident. Do not introduce a
named boolean just to expand an obvious condition. Keep assignments out of
conditions.

A function should have one primary responsibility, or a clear orchestration
role. Consider extracting a helper when it names a business rule or meaningful
boundary, clarifies a failure path, isolates a side effect, or makes a contract
independently testable. These are prompts, not automatic extraction rules. Do
not hide transaction ownership or sequencing behind unnecessary helpers.

For an input-processing handler, show only the stages the actual workflow
needs: parsing, validation, authentication or authorization, normalization,
dependency and resource resolution, domain rules, idempotency, persistence, and
response construction. Keep dependent stages in order and validate before
using input.

```js
export const handler = async (event) => {
  const parsedRequest = parseRequest(event.body);
  const request = validateRequest(parsedRequest);
  const record = await saveRequest(request);

  return {
    statusCode: 201,
    body: JSON.stringify(record),
  };
};
```

### Decisions, validation, and errors

Name important business decisions, security checks, and non-obvious predicates.
Prefer positive predicate names and avoid double negatives. Do not use truthiness
when zero or an empty value can be valid. Validate each external field according
to its actual contract.

For example, use a check like this only when an identifier must be a non-empty
string:

```js
const hasRequestId =
  typeof request.requestId === "string"
  && request.requestId.trim().length > 0;

if (!hasRequestId) {
  throw new Error("Missing request ID");
}
```

If zero, an empty string, or another type is valid, use the contract's actual
absence rule instead. Naming a predicate does not validate its semantics.

- Throw close to the rule that failed, and describe the violated rule.
- Preserve useful internal diagnostic context, but do not expose stack traces,
  secrets, database details, or sensitive identifiers to external callers.
- Do not silently substitute invalid values.
- Catch errors at a boundary only when the response, logging, retry, and
  propagation behavior are explicit.
- Distinguish expected domain errors from unexpected failures when the
  application needs different handling.

### Data, asynchronous work, and collections

Do not mutate externally supplied objects unless the contract requires it.

```js
const normalizedRequest = {
  ...request,
  timestamp: normalizeTimestamp(request.timestamp),
};
```

This is a shallow copy; nested objects remain shared unless separately copied.
Mutation can be appropriate for tightly scoped local objects when it improves
clarity and cannot affect callers.

Make asynchronous side effects visible with `await`. Avoid sequential I/O when
independent operations can safely run in bounded parallel, but do not parallelize
dependent operations or use unbounded concurrency. Keep `try` blocks narrow
enough to identify the failure stage.

Use `map`, `filter`, `sort`, and `reduce` chains only when each callback is short
and clear. Split multiple business rules or non-trivial callbacks into named
stages. Remember that `sort` mutates its array; copy first when the input must
remain unchanged.

Use named comparators for domain ordering:

```js
const comparePriority = (firstRecord, secondRecord) => {
  const firstPriority = firstRecord.priority ?? 0;
  const secondPriority = secondRecord.priority ?? 0;

  return secondPriority - firstPriority;
};
```

This treats missing priorities as zero. Choose fallback behavior from the data
contract.

### Comments and names

Comments should explain why a decision exists, not repeat what the code does.
If a comment must explain a block, consider whether a well-named helper would
make it clearer; do not extract a helper that adds only indirection.

For a deliberate simplification with a consequential limitation, document the
assumption or ceiling and the condition that requires revisiting it. Do not
invent a limit, benchmark, or upgrade plan.

Use domain names instead of generic names such as `data`, `result`, `item`, or
`temp` when their meaning is not obvious. Use verbs for functions and nouns for
values. Name values for what they represent, such as `normalizedRequest` or
`selectedResource`.

### Mechanical limits

Put measurable size and complexity limits in lint configuration, not only in
prose. Relevant ESLint rules include `max-lines`, `max-lines-per-function`, and
`complexity`. Choose thresholds based on the codebase; prose is guidance, not
enforcement.

### Requirement and evidence

Before completion, list each requested outcome, where it is implemented, and a
check that could fail if the outcome is missing. The evidence must test the
requested behavior, not a proxy such as the existence of a helper or a passing
unrelated test. Report outcomes that could not be verified and why.

### Problem history

Record significant problems in the relevant domain document, or
[PROBLEM_HISTORY.md](PROBLEM_HISTORY.md) when no better record exists. Use short,
direct sentences and common words; this is guidance, not a claim of formal
ASD-STE100 compliance.

Record what failed, what you tried, the observed result, and what remains
unresolved. Separate test results from possible causes. Update the record when
new evidence changes the result. Keep findings that explain a decision or prevent repeated failure; do not remove
meaningful failed trials just because code changed. Omit transient debugging
steps.
