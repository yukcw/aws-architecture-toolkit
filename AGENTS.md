# AWS Architecture Toolkit

This repository is a reusable Git submodule for recording an AWS account's architecture as CloudFormation YAML and extracted Lambda/layer source.

The toolkit contains only reusable scripts. A consuming project owns all account-specific state:

- `aws-iac/`: synced resource templates and extracted Lambda/layer source
- `merged.yaml`: generated merged template
- `merge.config.json`: project-specific template order and reference resolution
- `deploy.config.json`: project-specific Lambda deployment settings
- `.env`: local AWS credentials and sync filters

When installed at `tools/aws-architecture`, commands automatically use the consuming project root (`../..` from the submodule). Set `AWS_ARCHITECTURE_ROOT` only for a nonstandard submodule location. This prevents sync output from modifying the submodule.

## End-to-end flow

1. Pull current cloud state into the consuming project's local templates.
2. Merge split templates into one file when a project has a merge configuration.
3. Diff and publish Lambda/layer artifacts when a project has deployment configuration.

## Commands from a consuming project

```bash
node tools/aws-architecture/sync-from-aws.js --dry-run
node tools/aws-architecture/sync-from-aws.js --type lambda --dry-run
node tools/aws-architecture/sync-from-aws.js --type iam --iam-role-regex '(Lambda|Robot)' --dry-run

node tools/aws-architecture/merge.js
node tools/aws-architecture/deploy-lambda.js --dry-run
```

`sync-from-aws.js` calls AWS APIs and regenerates `aws-iac/*.yaml`. It retains Lambda and layer source locations in `Metadata.SourcePath` while keeping S3-backed deployment references in generated templates.

`merge.js` reads `merge.config.json`, merges `aws-iac` templates into `merged.yaml`, and resolves configured cross-template references.

`deploy-lambda.js` compares extracted Lambda/layer code with AWS and can package, upload, and update artifacts. It does not deploy CloudFormation stacks.

## Credentials

Commands read the consuming project's `.env` and accept standard `AWS_*` variables or `SITE_AWS_*` aliases. If `SITE_AWS_ACCESS_KEY_ID` is set, those aliases are used directly. If `SITE_AWS_ACCOUNT_ID` is set without `SITE_AWS_ACCESS_KEY_ID`, source `AWS_*` credentials assume the configured target role.

Use one style consistently:

- Direct credentials: `SITE_AWS_ACCESS_KEY_ID`, `SITE_AWS_SECRET_ACCESS_KEY`, optional `SITE_AWS_SESSION_TOKEN`, and `SITE_AWS_REGION` or `SITE_AWS_DEFAULT_REGION`.
- Assume role: source `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, optional `AWS_SESSION_TOKEN`, plus `SITE_AWS_ACCOUNT_ID`, optional `SITE_AWS_ROLE_NAME` or `SITE_AWS_ROLE_ARN`, and `SITE_AWS_REGION` or `SITE_AWS_DEFAULT_REGION`.
- Standard AWS CLI: `AWS_PROFILE` and/or standard `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN`, `AWS_REGION`, and `AWS_DEFAULT_REGION`.

Common failures: set a region when one is missing, refresh expired temporary credentials, and grant the calling identity the required AWS actions.