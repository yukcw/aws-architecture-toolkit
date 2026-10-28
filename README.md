# AWS Architecture Toolkit

Reusable AWS architecture sync, template merge, and Lambda/layer deployment utilities. Install this repository as a Git submodule; keep all AWS account-specific files in the consuming project.

## Add to a project

After this toolkit's initial commit has been pushed to GitHub, create a dedicated architecture repository for a project. This example uses `acme-aws-architecture`:

```bash
mkdir acme-aws-architecture
cd acme-aws-architecture
git init
git submodule add https://github.com/ccn-cloud-and-app/aws-architecture-toolkit.git tools/aws-architecture
mkdir -p aws-iac
cp tools/aws-architecture/.env.example .env
```

`git submodule add` creates the `tools/aws-architecture` directory; do not create it yourself. Add `.env` and `node_modules/` to the consuming repository's existing `.gitignore`, then commit the resulting `.gitmodules` file, submodule reference, `.env.example`, and architecture files.

The consuming repository should look like this:

```text
acme-aws-architecture/
	.env                  # local credentials; ignored
	.env.example          # safe project-specific template; tracked
	.gitmodules
	aws-iac/              # synced account architecture; tracked
	tools/
		aws-architecture/   # Git submodule
```

For a compact, sanitized reference layout with dummy Lambda, layer, SQS, and EventBridge Scheduler resources, see [examples/example-aws-architecture](examples/example-aws-architecture/README.md). Do not copy its placeholder AWS account IDs or resource names into a deployed project.

Clone users initialize the toolkit with:

```bash
git clone --recurse-submodules <project-repository-url>
```

For an existing clone:

```bash
git submodule update --init --recursive
```

## Initialize architecture sync

From the consuming project root:

```bash
node tools/aws-architecture/sync-from-aws.js --dry-run
node tools/aws-architecture/sync-from-aws.js
node tools/aws-architecture/sync-from-aws.js --type scheduler
```

When installed at `tools/aws-architecture`, commands automatically use the project root (`../..` from the submodule). Set `AWS_ARCHITECTURE_ROOT` only when the submodule is installed elsewhere. The toolkit's `.gitignore` protects `.env` and `node_modules`; add those entries to the consuming project's existing `.gitignore` instead of replacing it. Track `aws-iac/` and the generated templates in the consuming project because they describe that project's account.

Edit the copied consuming-project `.env` with either an AWS profile or credentials:

```dotenv
AWS_PROFILE=my-account
AWS_REGION=ap-southeast-1
```

Or use the `SITE_AWS_*` variables in the copied `.env.example` and [AGENTS.md](AGENTS.md). The AWS CLI must be installed and authenticated. Run the dry run before every first sync or credential change.

## GitHub Actions for Lambda deployments

Projects that deploy Lambda code with this toolkit can copy the [GitHub Actions example](examples/example-aws-architecture/.github/workflows/lambda-deploy.yml) into the consuming project's `.github/workflows/` directory after adding the submodule:

```bash
mkdir -p .github/workflows
cp tools/aws-architecture/examples/example-aws-architecture/.github/workflows/lambda-deploy.yml .github/workflows/lambda-deploy.yml
```

The workflow checks out `tools/aws-architecture` recursively, compares local source against AWS for pull requests, and deploys detected function and layer changes after a push to the default branch. It only runs when Lambda, layer, deployment configuration, or toolkit files change.

Configure GitHub Actions secrets using AWS IAM OIDC roles; do not commit a production `.env` file:

- `AWS_VERIFY_ROLE_ARN`: read-only role used by pull request checks
- `AWS_DEPLOY_ROLE_ARN`: deployment role used by the default branch
- `SUBMODULE_TOKEN`: optional fine-grained token that can read a private toolkit submodule; omit it when `github.token` has access

The IAM trust policy should allow the consuming repository's GitHub Actions OIDC provider. Grant the verify role read-only Lambda, layer, CloudWatch Logs, and IAM permissions, and grant the deploy role the permissions required by the selected manifests. The initial deploy may create a missing Lambda service role and log group as described below.

## Optional merge and deployment

Only projects that need these workflows create their own `merge.config.json` and `deploy.config.json`. These files remain outside the submodule because they contain project and account choices.

```bash
node tools/aws-architecture/merge.js
node tools/aws-architecture/deploy-lambda.js --dry-run
```

When deployment creates a function that has no existing IAM role, it creates a `${functionName}-role` service role with the AWS managed `AWSLambdaBasicExecutionRole` policy and a `/aws/lambda/${functionName}` log group. The toolkit tags these resources and removes only tagged resources when that function is deleted with `--delete-function` or `--delete-removed`; pre-existing roles and log groups are never removed.

SQS queues are synchronized to `aws-iac/sqs.yaml`; SNS topics remain in `aws-iac/messaging.yaml`. EventBridge Scheduler schedules are synchronized to `aws-iac/scheduler.yaml`.

See [repository context](docs/REPOSITORY_CONTEXT.md) for command behavior,
credential precedence, toolkit ownership boundaries, and task routes. Human
contributors and coding agents also follow the shared
[engineering standards](docs/ENGINEERING_STANDARDS.md) and [AGENTS.md](AGENTS.md).