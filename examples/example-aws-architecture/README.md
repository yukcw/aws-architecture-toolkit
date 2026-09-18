# Example AWS Architecture Project

This is a sanitized, minimal layout for a project that consumes the toolkit as `tools/aws-architecture`.

```text
example-aws-architecture/
  .env.example
  .gitignore
  deploy.config.json
  merge.config.json
  package.json
  aws-iac/
    lambda.yaml
    layers.yaml
    sqs.yaml
    scheduler.yaml
    lambda_functions/example-handler/index.js
    lambda_layers/example-dependencies/nodejs/package.json
  .github/workflows/lambda-deploy.yml  # copy to the consuming project to enable CI/CD
  tools/aws-architecture/       # Git submodule, added by the consuming project
```

Create a real project, add the submodule, and then adapt the placeholder manifests to its AWS account:

```bash
git submodule add https://github.com/ccn-cloud-and-app/aws-architecture-toolkit.git tools/aws-architecture
cp .env.example .env
mkdir -p .github/workflows
cp tools/aws-architecture/examples/example-aws-architecture/.github/workflows/lambda-deploy.yml .github/workflows/lambda-deploy.yml
npm run sync -- --dry-run
```

The `aws-iac` files are intentionally short examples. A normal sync replaces them with the live account state.