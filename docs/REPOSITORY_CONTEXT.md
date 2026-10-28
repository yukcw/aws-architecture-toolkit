# Repository Context

## Status

Project purpose, setup, and command options are documented in
[README.md](../README.md). This context records verified toolkit boundaries and
checks; the consuming architecture project owns AWS account-specific state.

## Project identity and entry points

This repository provides reusable Node.js tools for syncing AWS architecture to
CloudFormation YAML, merging configured templates, and deploying Lambda/layer
artifacts. It is designed to be included as `tools/aws-architecture` in a
consuming project. Do not put consuming-project configuration or account state
in this repository.

## Commands and verification

Run commands from this repository root unless a task specifically tests the
toolkit as a submodule in a consuming project.

| Task | Command | Prerequisites / side effects | Evidence |
| --- | --- | --- | --- |
| Lint | `npm run lint` | Node.js dependencies installed; checks the toolkit JavaScript with ESLint. | `package.json` |
| Sync preview | `npm run sync -- --dry-run` | AWS credentials and read permissions; reads AWS and reports changes without writing architecture files. | `sync-from-aws.js` |
| Sync architecture | `npm run sync` | Reads AWS and writes YAML under the consuming project's `aws-iac/`. Review the consuming project's diff. | `sync-from-aws.js` and README.md |
| Merge templates | `npm run merge` | Reads consuming-project merge configuration and templates; writes its generated `merged.yaml`. | `merge.js` and README.md |
| Lambda deployment preview | `npm run deploy -- --dry-run` | AWS credentials and read permissions; compares consuming-project artifacts with AWS. | `deploy-lambda.js` and README.md |
| Lambda deployment | `npm run deploy` | Can package, upload, create or update Lambda/layer resources in AWS. Obtain explicit authorization before running. | `deploy-lambda.js` and README.md |

The toolkit does not deploy CloudFormation stacks. Sync, merge, and deployment
operate on consuming-project state; confirm `AWS_ARCHITECTURE_ROOT` and the
working directory before running commands. Dry-run sync and deployment still
make AWS read calls.

No test script is configured in this repository's `package.json`.

## Credential precedence

Commands read the consuming project's `.env` and support standard AWS variables
and `SITE_AWS_*` aliases. Use one credential style consistently:

- If `SITE_AWS_ACCESS_KEY_ID` is set, the `SITE_AWS_*` direct credentials are
  used.
- If `SITE_AWS_ACCOUNT_ID` is set without `SITE_AWS_ACCESS_KEY_ID`, source
  `AWS_*` credentials assume the configured target role.
- Otherwise, use a standard AWS CLI profile or standard `AWS_*` credentials.

Set a region, refresh expired temporary credentials, and grant the calling
identity the required AWS actions when a command fails authentication.

## Task-specific reading routes

| Before changing | Read first | Ownership / verification requirement |
| --- | --- | --- |
| Sync, merge, deployment, or credential behavior | [README.md](../README.md) and the affected toolkit source | Preserve the consuming-project boundary. Verify command side effects and dry-run behavior in the source. |
| GitHub Actions example | The example workflow under `examples/example-aws-architecture/.github/workflows/` and its README | Keep example values sanitized; consuming projects must configure their own roles and secrets. |
| A consuming project's templates or deployment settings | That project's `aws-iac/`, `merge.config.json`, `deploy.config.json`, and context | These files belong in the consuming project, not this toolkit. |

## Source-of-truth boundaries

- This repository owns reusable toolkit implementation and sanitized examples.
- The consuming project owns `.env`, AWS account-specific YAML, merge and
  deployment configuration, and generated architecture outputs.
- The consuming project must review sync and merge outputs before accepting
  changes.

## Approval and environment boundaries

- Do not commit credentials, `.env`, or account-specific consuming-project
  configuration.
- Do not run real AWS sync or deployment without explicit authorization. A
  dry-run still requires AWS read access.
- Do not treat the toolkit as a CloudFormation deployment tool.

## Durable findings

Record significant, evidence-backed failures and decisions in
[PROBLEM_HISTORY.md](PROBLEM_HISTORY.md), unless a more specific document is the
better home.
