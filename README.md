# AWS Architecture Toolkit

Reusable AWS architecture sync, template merge, and Lambda/layer deployment utilities. Install this repository as a Git submodule; keep all AWS account-specific files in the consuming project.

## Add to a project

After this toolkit's initial commit has been pushed to GitLab, create a dedicated architecture repository for a project. This example uses `acme-aws-architecture`:

```bash
mkdir acme-aws-architecture
cd acme-aws-architecture
git init
git submodule add https://gitlab.com/ccn-cloud-and-app/aws-architecture-toolkit.git tools/aws-architecture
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
```

When installed at `tools/aws-architecture`, commands automatically use the project root (`../..` from the submodule). Set `AWS_ARCHITECTURE_ROOT` only when the submodule is installed elsewhere. The toolkit's `.gitignore` protects `.env` and `node_modules`; add those entries to the consuming project's existing `.gitignore` instead of replacing it. Track `aws-iac/` and the generated templates in the consuming project because they describe that project's account.

Edit the copied consuming-project `.env` with either an AWS profile or credentials:

```dotenv
AWS_PROFILE=my-account
AWS_REGION=ap-southeast-1
```

Or use the `SITE_AWS_*` variables in the copied `.env.example` and [CLAUDE.md](CLAUDE.md). The AWS CLI must be installed and authenticated. Run the dry run before every first sync or credential change.

## Optional merge and deployment

Only projects that need these workflows create their own `merge.config.json` and `deploy.config.json`. These files remain outside the submodule because they contain project and account choices.

```bash
node tools/aws-architecture/merge.js
node tools/aws-architecture/deploy-lambda.js --dry-run
```

When deployment creates a function that has no existing IAM role, it creates a `${functionName}-role` service role with the AWS managed `AWSLambdaBasicExecutionRole` policy and a `/aws/lambda/${functionName}` log group. The toolkit tags these resources and removes only tagged resources when that function is deleted with `--delete-function` or `--delete-removed`; pre-existing roles and log groups are never removed.

See [CLAUDE.md](CLAUDE.md) for command behavior and credential precedence.