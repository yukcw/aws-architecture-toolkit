#!/usr/bin/env node
/**
 * sync-from-aws.js — Pull current AWS resource state into local YAML files.
 *
 * Fetches live resources from AWS and writes them into aws-iac/ YAML files,
 * keeping the project in sync with the actual cloud state.
 *
 * Usage:
 *   node sync-from-aws.js                    # sync all resource types
 *   node sync-from-aws.js --type lambda      # sync only Lambda functions
 *   node sync-from-aws.js --type dynamodb    # sync only DynamoDB tables
 *   node sync-from-aws.js --type ec2         # sync only EC2 instances
 *   node sync-from-aws.js --type iam         # sync only IAM roles
 *   node sync-from-aws.js --type sqs         # sync only SQS queues
 *   node sync-from-aws.js --type sns         # sync only SNS topics
 *   node sync-from-aws.js --type apigateway  # sync only API Gateway
 *   node sync-from-aws.js --type scheduler   # sync only EventBridge Scheduler schedules
 *   node sync-from-aws.js --type iot         # sync only IoT Core rules
 *   node sync-from-aws.js --dry-run          # show what would change (no write)
 *   node sync-from-aws.js --help
 *   node sync-from-aws.js --ec2-name-prefix PUDU
 *   node sync-from-aws.js --iam-role-regex '(Lambda|Robot)'
 *   node sync-from-aws.js --iam-role-path-prefix /service-role/
 *
 * Environment:
 *   Reads .env and supports standard AWS env vars / profile.
 *   Optional SITE-prefixed vars are supported: SITE_AWS_ACCESS_KEY_ID,
 *   SITE_AWS_SECRET_ACCESS_KEY, SITE_AWS_SESSION_TOKEN,
 *   SITE_AWS_REGION / SITE_AWS_DEFAULT_REGION, SITE_AWS_PROFILE.
 *   If SITE_AWS_ACCOUNT_ID is set, source AWS_* credentials are used to
 *   assume a role in that account.
 */

import { readFileSync, writeFileSync, existsSync, mkdirSync, rmSync } from "fs";
import { execSync } from "child_process";
import { join, resolve } from "path";

// ── Config ──────────────────────────────────────────────────────────────────

const TOOLKIT_ROOT = new URL(".", import.meta.url).pathname;
const ROOT = process.env.AWS_ARCHITECTURE_ROOT
  ? resolve(process.env.AWS_ARCHITECTURE_ROOT)
  : resolve(TOOLKIT_ROOT, "../..");
const IAC_DIR = join(ROOT, "aws-iac");
const ENV_FILE = join(ROOT, ".env");
const LAMBDA_FUNCTIONS_DIR = join(IAC_DIR, "lambda_functions");
const LAMBDA_LAYERS_DIR = join(IAC_DIR, "lambda_layers");

// CLI args are read once and reused by fetchers/generators.
const args = process.argv.slice(2);

function readArgValue(flag) {
  const eqArg = args.find((a) => a.startsWith(`${flag}=`));
  if (eqArg) return eqArg.slice(flag.length + 1);

  const idx = args.indexOf(flag);
  if (idx === -1) return undefined;
  const next = args[idx + 1];
  if (!next || next.startsWith("--")) return undefined;
  return next;
}

const options = {
  typeFilter: readArgValue("--type"),
  dryRun: args.includes("--dry-run"),
  ec2NamePrefix: readArgValue("--ec2-name-prefix") || process.env.SYNC_EC2_NAME_PREFIX,
  iamRoleRegex: readArgValue("--iam-role-regex") || process.env.SYNC_IAM_ROLE_REGEX,
  iamRolePathPrefix: readArgValue("--iam-role-path-prefix") || process.env.SYNC_IAM_ROLE_PATH_PREFIX,
};

// ── AWS credential setup ────────────────────────────────────────────────────

function loadAwsEnv() {
  const env = { ...process.env };

  const parseEnvLine = (line) => {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) return null;
    const m = trimmed.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (!m) return null;

    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    return { key: m[1], value };
  };

  if (existsSync(ENV_FILE)) {
    for (const line of readFileSync(ENV_FILE, "utf8").split("\n")) {
      const parsed = parseEnvLine(line);
      if (parsed && env[parsed.key] == null) env[parsed.key] = parsed.value;
    }
  }

  const assumeSiteRole = () => {
    const accountId = env.SITE_AWS_ACCOUNT_ID?.trim();
    if (!accountId || env.SITE_AWS_ACCESS_KEY_ID) return;

    const roleArn = env.SITE_AWS_ROLE_ARN || `arn:aws:iam::${accountId}:role/${env.SITE_AWS_ROLE_NAME}`;
    const sessionName = env.SITE_AWS_ROLE_SESSION_NAME || `site-sync-${Date.now()}`;
    const duration = env.SITE_AWS_ROLE_DURATION_SECONDS || "3600";
    const externalIdArg = env.SITE_AWS_EXTERNAL_ID
      ? ` --external-id "${env.SITE_AWS_EXTERNAL_ID}"`
      : "";

    const assumeCmd =
      `aws sts assume-role --role-arn "${roleArn}"` +
      ` --role-session-name "${sessionName}"` +
      ` --duration-seconds ${duration}` +
      `${externalIdArg} --output json`;

    let response;
    try {
      response = execSync(assumeCmd, {
        encoding: "utf8",
        cwd: ROOT,
        env,
        maxBuffer: 10 * 1024 * 1024,
      }).trim();
    } catch (error) {
      const firstLine = (error?.stderr || error?.message || "Failed to assume SITE role")
        .toString()
        .split("\n")[0];
      throw new Error(`Unable to assume role for SITE_AWS_ACCOUNT_ID (${accountId}): ${firstLine}`, { cause: error });
    }

    const creds = JSON.parse(response).Credentials;
    env.AWS_ACCESS_KEY_ID = creds.AccessKeyId;
    env.AWS_SECRET_ACCESS_KEY = creds.SecretAccessKey;
    env.AWS_SESSION_TOKEN = creds.SessionToken;
    delete env.AWS_PROFILE;
  };

  if (env.SITE_AWS_ACCESS_KEY_ID) {
    env.AWS_ACCESS_KEY_ID = env.SITE_AWS_ACCESS_KEY_ID;
    env.AWS_SECRET_ACCESS_KEY = env.SITE_AWS_SECRET_ACCESS_KEY || "";
    if (env.SITE_AWS_SESSION_TOKEN) {
      env.AWS_SESSION_TOKEN = env.SITE_AWS_SESSION_TOKEN;
    } else {
      delete env.AWS_SESSION_TOKEN;
    }
    if (env.SITE_AWS_PROFILE) {
      env.AWS_PROFILE = env.SITE_AWS_PROFILE;
    } else {
      delete env.AWS_PROFILE;
    }
    env.AWS_DEFAULT_REGION = env.SITE_AWS_DEFAULT_REGION || env.SITE_AWS_REGION || env.AWS_DEFAULT_REGION || env.AWS_REGION;
  } else if (!env.AWS_PROFILE && env.SITE_AWS_PROFILE) {
    env.AWS_PROFILE = env.SITE_AWS_PROFILE;
    if (!env.AWS_DEFAULT_REGION) {
      env.AWS_DEFAULT_REGION = env.SITE_AWS_DEFAULT_REGION || env.SITE_AWS_REGION || env.AWS_REGION;
    }
  }

  assumeSiteRole();

  if (env.SITE_AWS_ACCOUNT_ID) {
    env.AWS_DEFAULT_REGION = env.SITE_AWS_DEFAULT_REGION || env.SITE_AWS_REGION || env.AWS_DEFAULT_REGION || env.AWS_REGION;
  }

  if (!env.AWS_DEFAULT_REGION && env.AWS_REGION) {
    env.AWS_DEFAULT_REGION = env.AWS_REGION;
  }

  return env;
}

const awsEnv = loadAwsEnv();

// ── Shell helper ────────────────────────────────────────────────────────────

function sh(cmd, opts = {}) {
  return execSync(cmd, {
    encoding: "utf8",
    cwd: ROOT,
    env: awsEnv,
    maxBuffer: 50 * 1024 * 1024,
    ...opts,
  }).trim();
}

function awsJson(serviceCmd) {
  const raw = sh(`aws ${serviceCmd} --output json`);
  return JSON.parse(raw);
}

// ── YAML generation helpers ─────────────────────────────────────────────────

// ── Fetchers ────────────────────────────────────────────────────────────────

function fetchLambdaFunctions() {
  console.log("  Fetching Lambda functions...");
  const fns = awsJson("lambda list-functions --query 'Functions[].{FunctionName:FunctionName,Runtime:Runtime,MemorySize:MemorySize,Timeout:Timeout,Handler:Handler,Role:Role,Description:Description,Environment:Environment,Layers:Layers,Architectures:Architectures,TracingConfig:TracingConfig}'");

  return fns.map((fn) => ({
    logicalId: toLogicalId(fn.FunctionName),
    functionName: fn.FunctionName,
    runtime: fn.Runtime || "nodejs22.x",
    memorySize: fn.MemorySize || 128,
    timeout: fn.Timeout || 30,
    handler: fn.Handler || "index.handler",
    roleArn: fn.Role,
    description: fn.Description || "",
    environment: fn.Environment?.Variables || {},
    layers: fn.Layers?.map((l) => l.Arn) || [],
    architectures: fn.Architectures || ["x86_64"],
    tracingConfig: fn.TracingConfig?.Mode || "PassThrough",
  }));
}

function fetchDynamoDBTables() {
  console.log("  Fetching DynamoDB tables...");
  const tables = awsJson("dynamodb list-tables --query 'TableNames[]'");

  return tables.map((tableName) => {
    const desc = awsJson(`dynamodb describe-table --table-name "${tableName}" --query 'Table'`);
    return {
      tableName,
      attributes: desc.AttributeDefinitions || [],
      keySchema: desc.KeySchema || [],
      billingMode: desc.BillingModeSummary?.BillingMode || "PAY_PER_REQUEST",
      gsIs: desc.GlobalSecondaryIndexes || [],
      lsIs: desc.LocalSecondaryIndexes || [],
    };
  });
}

function fetchEC2Instances() {
  console.log("  Fetching EC2 instances...");
  let command = "ec2 describe-instances";
  if (options.ec2NamePrefix) {
    command += ` --filters 'Name=tag:Name,Values=${options.ec2NamePrefix}*'`;
  }
  command +=
    " --query 'Reservations[].Instances[].{InstanceId:InstanceId,InstanceType:InstanceType,ImageId:ImageId,SubnetId:SubnetId,SecurityGroupIds:SecurityGroups[].GroupId,KeyName:KeyName,Tags:Tags}'";
  const instances = awsJson(command);

  return instances.map((inst) => {
    const nameTag = inst.Tags?.find((t) => t.Key === "Name")?.Value || "";
    return {
      logicalId: toLogicalId(nameTag),
      instanceType: inst.InstanceType,
      imageId: inst.ImageId,
      subnetRef: inferSubnetRef(inst.SubnetId),
      securityGroupRefs: inst.SecurityGroupIds?.map(inferSgRef) || [],
      keyName: inst.KeyName || "",
      nameTag: nameTag,
    };
  });
}

function fetchIAMRoles() {
  console.log("  Fetching IAM roles...");
  const roles = awsJson(
    "iam list-roles --query 'Roles[].{RoleName:RoleName,Path:Path,AssumeRolePolicyDocument:AssumeRolePolicyDocument,Description:Description}'"
  );

  let filteredRoles = roles;

  if (options.iamRolePathPrefix) {
    filteredRoles = filteredRoles.filter((r) => r.Path?.startsWith(options.iamRolePathPrefix));
  }

  if (options.iamRoleRegex) {
    const roleRegex = new RegExp(options.iamRoleRegex, "i");
    filteredRoles = filteredRoles.filter((r) => roleRegex.test(r.RoleName));
  }

  return filteredRoles.map((r) => ({
    logicalId: toLogicalId(r.RoleName),
    roleName: r.RoleName,
    assumeRolePolicy: r.AssumeRolePolicyDocument,
    description: r.Description || "",
  }));
}

function fetchSQSQueues() {
  console.log("  Fetching SQS queues...");
  const queueUrls = awsJson("sqs list-queues --query 'QueueUrls[]'");
  if (!queueUrls?.length) return [];

  return queueUrls.map((url) => {
    const name = url.split("/").pop();
    const attrs = awsJson(`sqs get-queue-attributes --queue-url "${url}" --attribute-names All --query 'Attributes'`);
    return {
      logicalId: toLogicalId(name),
      queueName: name,
      fifo: name.endsWith(".fifo"),
      visibilityTimeout: parseInt(attrs.VisibilityTimeout) || 30,
      messageRetentionPeriod: parseInt(attrs.MessageRetentionPeriod) || 345600,
      delaySeconds: parseInt(attrs.DelaySeconds) || 0,
      maxMessageSize: parseInt(attrs.MaximumMessageSize) || 262144,
      receiveMessageWaitTimeSeconds: parseInt(attrs.ReceiveMessageWaitTimeSeconds) || 0,
    };
  });
}

function fetchSNSTopics() {
  console.log("  Fetching SNS topics...");
  const topics = awsJson("sns list-topics --query 'Topics[].TopicArn'");
  if (!topics?.length) return [];

  return topics.map((arn) => {
    const name = arn.split(":").pop();
    const attrs = awsJson(`sns get-topic-attributes --topic-arn "${arn}" --query 'Attributes'`);
    return {
      logicalId: toLogicalId(name),
      topicName: name,
      fifo: name.endsWith(".fifo"),
      displayName: attrs.DisplayName || "",
    };
  });
}

function fetchAPIGateway() {
  console.log("  Fetching API Gateway APIs...");
  const apis = awsJson("apigateway get-rest-apis --query 'items[].{id:id,name:name,description:description,endpointConfiguration:endpointConfiguration}'");

  return (apis || []).map((api) => {
    // Get resources
    const resources = awsJson(`apigateway get-resources --rest-api-id "${api.id}" --query 'items[].{id:id,path:path}'`);
    // Get stages
    const stages = awsJson(`apigateway get-stages --rest-api-id "${api.id}" --query 'item'`);

    return {
      logicalId: toLogicalId(api.name),
      apiId: api.id,
      name: api.name,
      description: api.description || "",
      endpointType: api.endpointConfiguration?.types?.[0] || "REGIONAL",
      resources: resources || [],
      stages: stages || [],
    };
  });
}

function fetchEventBridgeSchedules() {
  console.log("  Fetching EventBridge Scheduler schedules...");
  const schedules = awsJson("scheduler list-schedules --query 'Schedules[].{Name:Name,GroupName:GroupName}'");

  return (schedules || []).map(({ Name: name, GroupName: groupName }) => {
    const schedule = awsJson(
      `scheduler get-schedule --name "${name}" --group-name "${groupName}"`
    );
    return {
      logicalId: toLogicalId(`${groupName}-${name}`),
      name,
      groupName,
      description: schedule.Description || "",
      flexibleTimeWindow: schedule.FlexibleTimeWindow,
      scheduleExpression: schedule.ScheduleExpression,
      scheduleExpressionTimezone: schedule.ScheduleExpressionTimezone,
      startDate: schedule.StartDate,
      endDate: schedule.EndDate,
      state: schedule.State,
      target: schedule.Target,
    };
  });
}

function fetchIoTTopicRules() {
  console.log("  Fetching IoT Core topic rules...");
  const rules = awsJson("iot list-topic-rules --query 'rules[].ruleName'");
  if (!rules?.length) return [];

  return rules.map((ruleName) => {
    const rule = awsJson(`iot get-topic-rule --rule-name "${ruleName}" --query 'rule'`);
    return {
      logicalId: toLogicalId(ruleName),
      ruleName,
      sql: rule.sql,
      description: rule.description || "",
      enabled: rule.ruleDisabled === false,
      actions: rule.actions || [],
      errorAction: rule.errorAction || null,
    };
  });
}

function getLayerNameFromArn(arn) {
  const match = arn.match(/^arn:[^:]+:lambda:[^:]+:[^:]+:layer:([^:]+):\d+$/);
  return match ? match[1] : null;
}

function extractZipFromUrl(url, targetDir) {
  const zipPath = join(ROOT, `.sync-${Date.now()}-${Math.random().toString(36).slice(2)}.zip`);
  rmSync(targetDir, { recursive: true, force: true });
  mkdirSync(targetDir, { recursive: true });
  sh(`curl -sL -o "${zipPath}" "${url}"`);
  sh(`unzip -qo "${zipPath}" -d "${targetDir}"`);
  rmSync(zipPath, { force: true });
}

function syncLambdaFunctionSources(functions) {
  console.log("  Syncing Lambda function source to aws-iac/lambda_functions/...");
  mkdirSync(LAMBDA_FUNCTIONS_DIR, { recursive: true });

  for (const fn of functions) {
    const targetDir = join(LAMBDA_FUNCTIONS_DIR, fn.functionName);
    try {
      const codeUrl = sh(
        `aws lambda get-function --function-name "${fn.functionName}" --query "Code.Location" --output text`
      );
      extractZipFromUrl(codeUrl, targetDir);
    } catch (error) {
      const firstLine = (error?.message || "Failed to download Lambda source").toString().split("\n")[0];
      console.log(`    ${fn.functionName}: failed (${firstLine})`);
    }
  }
}

function syncLambdaLayerSources(functions) {
  console.log("  Syncing Lambda layer source to aws-iac/lambda_layers/...");
  mkdirSync(LAMBDA_LAYERS_DIR, { recursive: true });

  const layerArns = [...new Set(functions.flatMap((fn) => fn.layers || []))];

  for (const layerArn of layerArns) {
    const layerName = getLayerNameFromArn(layerArn);
    if (!layerName) continue;

    const targetDir = join(LAMBDA_LAYERS_DIR, layerName);
    try {
      const contentUrl = sh(
        `aws lambda get-layer-version-by-arn --arn "${layerArn}" --query "Content.Location" --output text`
      );
      extractZipFromUrl(contentUrl, targetDir);
    } catch (error) {
      const firstLine = (error?.message || "Failed to download layer source").toString().split("\n")[0];
      console.log(`    ${layerName}: failed (${firstLine})`);
    }
  }
}

// ── YAML generators ─────────────────────────────────────────────────────────

function generateIAMRolesYaml(roles) {
  const resources = roles
    .map(
      (r) => `
  ${r.logicalId}:
    Type: AWS::IAM::Role
    Properties:
      RoleName: "${r.roleName}"${r.description ? `\n      Description: "${r.description}"` : ""}
      AssumeRolePolicyDocument: ${JSON.stringify(r.assumeRolePolicy, null, 6).replace(/^/gm, "      ").trimStart()}
      ManagedPolicyArns:
        - !Sub "arn:\${AWS::Partition}:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole"`
    )
    .join("\n");

  return `AWSTemplateFormatVersion: '2010-09-09'
Description: IAM roles for Lambda functions and IoT Core logging

Resources:
${resources}
`;
}

function generateDynamoDBYaml(tables) {
  const resources = tables
    .map(
      (t) => `
  ${toLogicalId(t.tableName)}:
    Type: AWS::DynamoDB::Table
    Properties:
      TableName: "${t.tableName}"
      AttributeDefinitions:
${t.attributes.map((a) => `        - AttributeName: "${a.AttributeName}"\n          AttributeType: "${a.AttributeType}"`).join("\n")}
      KeySchema:
${t.keySchema.map((k) => `        - AttributeName: "${k.AttributeName}"\n          KeyType: "${k.KeyType}"`).join("\n")}
      BillingMode: "${t.billingMode}"${
        t.gsIs.length
          ? `\n      GlobalSecondaryIndexes:\n${t.gsIs
              .map(
                (gsi) => `        - IndexName: "${gsi.IndexName}"\n          KeySchema:\n${gsi.KeySchema.map(
                  (k) => `            - AttributeName: "${k.AttributeName}"\n              KeyType: "${k.KeyType}"`
                ).join("\n")}\n          Projection:\n            ProjectionType: ${gsi.Projection?.ProjectionType || "ALL"}`
              )
              .join("\n")}`
          : ""
      }`
    )
    .join("\n");

  const outputs = tables.map((t) => `  ${toLogicalId(t.tableName)}Arn:\n    Value: !GetAtt ${toLogicalId(t.tableName)}.Arn`).join("\n");

  return `AWSTemplateFormatVersion: '2010-09-09'
Description: DynamoDB tables for robot task management and device integration

Resources:
${resources}

Outputs:
${outputs}
`;
}

function generateEC2Yaml(instances) {
  const resources = instances
    .map(
      (inst) => `
  ${inst.logicalId}:
    Type: AWS::EC2::Instance
    Properties:
      InstanceType: "${inst.instanceType}"
      ImageId: "${inst.imageId}"
      SubnetId: ${inst.subnetRef}
      SecurityGroupIds:
${inst.securityGroupRefs.map((sg) => `        - ${sg}`).join("\n")}${inst.keyName ? `\n      KeyName: "${inst.keyName}"` : ""}
      Tags:
        - Key: Name
          Value: "${inst.nameTag}"`
    )
    .join("\n");

  const outputs = instances.map((i) => `  ${i.logicalId}Id:\n    Value: !Ref ${i.logicalId}`).join("\n");

  return `AWSTemplateFormatVersion: '2010-09-09'
Description: EC2 instances for PUDU robot integration

Parameters:
  OutboundVpcId:
    Type: String
    Description: VPC ID for the outbound VPC

  SshSecurityGroupId:
    Type: String
    Description: Security group ID allowing SSH access

  PuduSdkSubnetId:
    Type: String
    Description: Subnet ID for PUDU SDK Server

  PuduMiddlewareSubnetId:
    Type: String
    Description: Subnet ID for PUDU Middleware

Resources:
${resources}

Outputs:
${outputs}
`;
}

function generateLambdaYaml(functions) {
  const params = `  CodeBucket:\n    Type: String\n    Description: S3 bucket for Lambda code deployment\n  CodePrefix:\n    Type: String\n    Default: lambda-functions\n    Description: S3 key prefix for Lambda zips`;

  const resources = functions
    .map(
      (fn) => `
  ${fn.logicalId}:
    Type: AWS::Lambda::Function
    Metadata:
      SourcePath: lambda_functions/${fn.functionName}
    Properties:
      FunctionName: "${fn.functionName}"
      Runtime: "${fn.runtime}"
      Handler: "${fn.handler}"
      MemorySize: ${fn.memorySize}
      Timeout: ${fn.timeout}
      Role: "${fn.roleArn}"
      Architectures:
        - "${fn.architectures[0]}"${fn.description ? `\n      Description: "${fn.description}"` : ""}
      TracingConfig:
        Mode: "${fn.tracingConfig}"${
          Object.keys(fn.environment).length
            ? `\n      Environment:
        Variables:
${Object.entries(fn.environment).map(([k, v]) => `          ${k}: "${v}"`).join("\n")}`
            : ""
        }${
          fn.layers.length
            ? `\n      Layers:
${fn.layers.map((l) => `        - "${l}"`).join("\n")}`
            : ""
        }
      Code:
        S3Bucket: !Ref CodeBucket
        S3Key: !Sub \${CodePrefix}/${fn.functionName}.zip`
    )
    .join("\n");

  return `AWSTemplateFormatVersion: '2010-09-09'
Description: Lambda functions for robot task management (manifest format)

Parameters:
${params}

Resources:
${resources}
`;
}

function generateSQSYaml(queues) {
  const resources = queues
    .map(
      (q) => `
  ${q.logicalId}:
    Type: AWS::SQS::Queue
    Properties:
      QueueName: "${q.queueName}"${q.fifo ? "\n      FifoQueue: true" : ""}
      VisibilityTimeout: ${q.visibilityTimeout}
      MessageRetentionPeriod: ${q.messageRetentionPeriod}
      DelaySeconds: ${q.delaySeconds}
      MaximumMessageSize: ${q.maxMessageSize}
      ReceiveMessageWaitTimeSeconds: ${q.receiveMessageWaitTimeSeconds}`
    )
    .join("\n");

  const outputs = queues.map((q) => `  ${q.logicalId}Arn:\n    Value: !GetAtt ${q.logicalId}.Arn`).join("\n");

  return `AWSTemplateFormatVersion: '2010-09-09'
Description: SQS queues for robot task messaging

Resources:
${resources}

Outputs:
${outputs}
`;
}

function generateSNSYaml(topics) {
  const resources = topics
    .map(
      (t) => `
  ${t.logicalId}:
    Type: AWS::SNS::Topic
    Properties:
      TopicName: "${t.topicName}"${t.fifo ? "\n      FifoTopic: true" : ""}${t.displayName ? `\n      DisplayName: "${t.displayName}"` : ""}`
    )
    .join("\n");

  const outputs = topics.map((t) => `  ${t.logicalId}Arn:\n    Value: !Ref ${t.logicalId}`).join("\n");

  return `AWSTemplateFormatVersion: '2010-09-09'
Description: SNS topics for robot monitoring and alerts

Resources:
${resources}

Outputs:
${outputs}
`;
}

function generateAPIGatewayYaml(apis) {
  const resources = apis
    .map(
      (api) => `
  ${api.logicalId}:
    Type: AWS::ApiGateway::RestApi
    Properties:
      Name: "${api.name}"
      Description: "${api.description}"
      EndpointConfiguration:
        Types:
          - "${api.endpointType}"`
    )
    .join("\n");

  const outputs = apis.map((a) => `  ${a.logicalId}Id:\n    Value: !Ref ${a.logicalId}`).join("\n");

  return `AWSTemplateFormatVersion: '2010-09-09'
Description: API Gateway REST APIs

Resources:
${resources}

Outputs:
${outputs}
`;
}

function generateSchedulerYaml(schedules) {
  const renderTarget = (target) => {
    const properties = [
      `        Arn: "${target.Arn}"`,
      `        RoleArn: "${target.RoleArn}"`,
    ];
    if (target.Input !== undefined) properties.push(`        Input: ${JSON.stringify(target.Input)}`);
    if (target.DeadLetterConfig?.Arn) properties.push(`        DeadLetterConfig:\n          Arn: "${target.DeadLetterConfig.Arn}"`);
    if (target.RetryPolicy) {
      const retryPolicy = Object.entries(target.RetryPolicy)
        .map(([key, value]) => `          ${key}: ${value}`)
        .join("\n");
      properties.push(`        RetryPolicy:\n${retryPolicy}`);
    }
    return properties.join("\n");
  };

  const resources = schedules
    .map(
      (schedule) => `
  ${schedule.logicalId}:
    Type: AWS::Scheduler::Schedule
    Properties:
      Name: "${schedule.name}"
      GroupName: "${schedule.groupName}"
      FlexibleTimeWindow:
        Mode: "${schedule.flexibleTimeWindow?.Mode || "OFF"}"${schedule.flexibleTimeWindow?.MaximumWindowInMinutes ? `\n        MaximumWindowInMinutes: ${schedule.flexibleTimeWindow.MaximumWindowInMinutes}` : ""}
      ScheduleExpression: ${JSON.stringify(schedule.scheduleExpression)}${schedule.scheduleExpressionTimezone ? `\n      ScheduleExpressionTimezone: "${schedule.scheduleExpressionTimezone}"` : ""}${schedule.startDate ? `\n      StartDate: "${schedule.startDate}"` : ""}${schedule.endDate ? `\n      EndDate: "${schedule.endDate}"` : ""}${schedule.description ? `\n      Description: ${JSON.stringify(schedule.description)}` : ""}
      State: "${schedule.state}"
      Target:
${renderTarget(schedule.target)}`
    )
    .join("\n");

  return `AWSTemplateFormatVersion: '2010-09-09'
Description: EventBridge Scheduler schedules

Resources:
${resources}
`;
}

function generateIoTCoreYaml(rules) {
  const actionKeyMap = {
    lambda: "Lambda",
    cloudwatchLogs: "CloudwatchLogs",
  };

  const payloadKeyMap = {
    functionArn: "FunctionArn",
    roleArn: "RoleArn",
    logGroupName: "LogGroupName",
    batchMode: "BatchMode",
  };

  const mapKey = (key, mapping) => mapping[key] || key.charAt(0).toUpperCase() + key.slice(1);

  const renderScalar = (value) => {
    if (value === null || value === undefined) return "null";
    if (typeof value === "boolean" || typeof value === "number") return String(value);
    return JSON.stringify(String(value));
  };

  const renderBlock = (text, indent) => text.split("\n").map((line) => `${indent}${line}`).join("\n");

  const renderAction = (action, indent) => {
    const entries = Object.entries(action || {});
    if (!entries.length) return `${indent}- {}`;

    const [actionType, payload] = entries[0];
    const yamlType = mapKey(actionType, actionKeyMap);
    const payloadEntries = Object.entries(payload || {});

    if (!payloadEntries.length) return `${indent}- ${yamlType}: {}`;

    return [
      `${indent}- ${yamlType}:`,
      ...payloadEntries.map(([key, value]) => `${indent}    ${mapKey(key, payloadKeyMap)}: ${renderScalar(value)}`),
    ].join("\n");
  };

  const renderSql = (sql, indent) => {
    const block = `${indent}Sql: |-\n${renderBlock(sql, `${indent}  `)}`;
    return block;
  };

  const resources = rules
    .map(
      (r) => `
  ${r.logicalId}:
    Type: AWS::IoT::TopicRule
    Properties:
      RuleName: "${r.ruleName}"${r.description ? `\n      Description: "${r.description}"` : ""}
      TopicRulePayload:
        RuleDisabled: ${!r.enabled}
${renderSql(r.sql, "        ")}
        Actions:
${r.actions.map((a) => renderAction(a, "          ")).join("\n")}`
    )
    .join("\n");

  return `AWSTemplateFormatVersion: '2010-09-09'
Description: IoT Core topic rules for device message routing

Resources:
${resources}
`;
}

// ── Utility ─────────────────────────────────────────────────────────────────

function toLogicalId(name) {
  return name
    .replace(/[^a-zA-Z0-9]/g, " ")
    .split(" ")
    .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
    .join("");
}

function inferSubnetRef(subnetId) {
  return subnetId ? `"${subnetId}"` : '""';
}

function inferSgRef(sgId) {
  return sgId ? `"${sgId}"` : '""';
}

// ── Main sync logic ─────────────────────────────────────────────────────────

const SYNC_TYPES = {
  iam: { file: "iam-roles.yaml", fetch: fetchIAMRoles, generate: generateIAMRolesYaml },
  dynamodb: { file: "dynamodb.yaml", fetch: fetchDynamoDBTables, generate: generateDynamoDBYaml },
  ec2: { file: "compute.yaml", fetch: fetchEC2Instances, generate: generateEC2Yaml },
  lambda: { file: "lambda.yaml", fetch: fetchLambdaFunctions, generate: generateLambdaYaml },
  sqs: { file: "sqs.yaml", fetch: fetchSQSQueues, generate: generateSQSYaml },
  sns: { file: "messaging.yaml", fetch: fetchSNSTopics, generate: generateSNSYaml },
  apigateway: { file: "api-gateway.yaml", fetch: fetchAPIGateway, generate: generateAPIGatewayYaml },
  scheduler: { file: "scheduler.yaml", fetch: fetchEventBridgeSchedules, generate: generateSchedulerYaml },
  iot: { file: "iot.yaml", fetch: fetchIoTTopicRules, generate: generateIoTCoreYaml },
};

if (args.includes("--help") || args.includes("-h")) {
  console.log(`
Sync from AWS — Pull live resource state into local YAML files.

Usage:
  node sync-from-aws.js                    # sync all resource types
  node sync-from-aws.js --type lambda      # sync only Lambda functions
  node sync-from-aws.js --type dynamodb    # sync only DynamoDB tables
  node sync-from-aws.js --type ec2         # sync only EC2 instances
  node sync-from-aws.js --type iam         # sync only IAM roles
  node sync-from-aws.js --type sqs         # sync only SQS queues
  node sync-from-aws.js --type sns         # sync only SNS topics
  node sync-from-aws.js --type apigateway  # sync only API Gateway
  node sync-from-aws.js --type scheduler   # sync only EventBridge Scheduler schedules
  node sync-from-aws.js --type iot         # sync only IoT Core rules
  node sync-from-aws.js --dry-run          # show what would change (no write)
  node sync-from-aws.js --ec2-name-prefix PUDU
  node sync-from-aws.js --iam-role-regex '(Lambda|Robot)'
  node sync-from-aws.js --iam-role-path-prefix /service-role/

Options:
  --type      Resource type to sync (default: all)
  --dry-run   Show changes without writing files
  --ec2-name-prefix        Optional EC2 Name tag prefix filter (matches <prefix>*)
  --iam-role-regex         Optional regex filter for IAM role names
  --iam-role-path-prefix   Optional IAM role path prefix filter

Environment:
  Reads .env and standard AWS env vars / profile.
  Optional: SITE_AWS_* vars map into AWS_*.
  If SITE_AWS_ACCOUNT_ID is set, source AWS_* credentials assume role in that account.
`);
  process.exit(0);
}

const typesToSync = options.typeFilter ? [options.typeFilter] : Object.keys(SYNC_TYPES);

console.log("\n=== Syncing from AWS ===\n");

mkdirSync(IAC_DIR, { recursive: true });

for (const type of typesToSync) {
  const syncer = SYNC_TYPES[type];
  if (!syncer) {
    console.log(`  Unknown type: ${type}`);
    continue;
  }

  try {
    const data = syncer.fetch();
    const yaml = syncer.generate(data);

    const filePath = join(IAC_DIR, syncer.file);
    const existing = existsSync(filePath) ? readFileSync(filePath, "utf8") : null;

    if (existing === yaml) {
      console.log(`  ${type}: No changes (${syncer.file})`);
    } else if (options.dryRun) {
      console.log(`  ${type}: Would update ${syncer.file}`);
    } else {
      writeFileSync(filePath, yaml, "utf8");
      console.log(`  ${type}: Updated ${syncer.file} (${data.length} resources)`);
    }

    if (type === "lambda") {
      if (options.dryRun) {
        console.log("  lambda: Would sync Lambda function/layer source into aws-iac/");
      } else {
        syncLambdaFunctionSources(data);
        syncLambdaLayerSources(data);
      }
    }
  } catch (e) {
    console.log(`  ${type}: Failed — ${e.message.split("\n")[0]}`);
  }
}

if (options.dryRun) {
  console.log("\nDry run complete. Remove --dry-run to write changes.");
} else {
  console.log("\nSync complete ✓");
}
