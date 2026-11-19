#!/usr/bin/env node
/**
 * deploy-lambda.js — Lambda function & layer diff + deploy script
 *
 * Compares local code against AWS $LATEST, then optionally commits and deploys.
 *
 * Usage:
 *   node deploy-lambda.js                    # deploy after confirmation
 *   node deploy-lambda.js --dry-run          # check diff only
 *   node deploy-lambda.js --deploy           # deploy without prompt
 *   node deploy-lambda.js --yes              # auto-confirm deploy
 *   node deploy-lambda.js --commit           # git commit changed files
 *   node deploy-lambda.js --commit --deploy  # commit then deploy
 *   node deploy-lambda.js --function NAME    # scope to one function
 *   node deploy-lambda.js --layer NAME       # scope to one layer
 *   node deploy-lambda.js --all              # include layers (excluded by default)
 *
 * Environment:
 *   Reads .env and supports standard AWS env vars / profile.
 *   Optional SITE-prefixed vars are supported: SITE_AWS_ACCESS_KEY_ID,
 *   SITE_AWS_SECRET_ACCESS_KEY, SITE_AWS_SESSION_TOKEN,
 *   SITE_AWS_REGION / SITE_AWS_DEFAULT_REGION, SITE_AWS_PROFILE.
 *   If SITE_AWS_ACCOUNT_ID is set, source AWS_* credentials are used to
 *   assume a role in that account.
 */

import { readFileSync, readdirSync, existsSync, mkdirSync, rmSync, writeFileSync } from "fs";
import { execSync } from "child_process";
import { tmpdir } from "os";
import { dirname, join, relative, resolve } from "path";
import { randomUUID } from "crypto";
import readline from "readline";
import { parseLambdaManifest, parseLayerManifest } from "./yaml-helper.mjs";

// ── Config ──────────────────────────────────────────────────────────────────

const TOOLKIT_ROOT = new URL(".", import.meta.url).pathname;
const ROOT = process.env.AWS_ARCHITECTURE_ROOT
  ? resolve(process.env.AWS_ARCHITECTURE_ROOT)
  : resolve(TOOLKIT_ROOT, "../..");
const LAMBDA_YAML = join(ROOT, "aws-iac/lambda.yaml");
const LAYERS_YAML = join(ROOT, "aws-iac/layers.yaml");
const ENV_FILE = join(ROOT, ".env");
const DEPLOY_CONFIG = join(ROOT, "deploy.config.json");
const LAMBDA_SOURCE_ROOT = dirname(LAMBDA_YAML);
const LAMBDA_FUNCTIONS_DIR = join(LAMBDA_SOURCE_ROOT, "lambda_functions");
const LAYER_SOURCE_ROOT = dirname(LAYERS_YAML);
const earlyArgs = process.argv.slice(2);

function readArgValueFrom(argsList, flag) {
  const equalsArg = argsList.find((arg) => arg.startsWith(`${flag}=`));
  if (equalsArg) return equalsArg.slice(flag.length + 1);

  const flagIndex = argsList.indexOf(flag);
  if (flagIndex === -1) return undefined;
  const value = argsList[flagIndex + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

const EARLY_DRY_RUN = earlyArgs.includes("--dry-run");
const EARLY_HELP = earlyArgs.includes("--help") || earlyArgs.includes("-h");
const EARLY_DELETE_FUNCTION = readArgValueFrom(earlyArgs, "--delete-function");
const EARLY_DELETE_LAYER = readArgValueFrom(earlyArgs, "--delete-layer");
const EARLY_DELETE_REMOVED = earlyArgs.includes("--delete-removed");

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

  if (env.AWS_ARCHITECTURE_SKIP_ENV_FILE !== "1" && existsSync(ENV_FILE)) {
    for (const line of readFileSync(ENV_FILE, "utf8").split("\n")) {
      const parsed = parseEnvLine(line);
      if (parsed && env[parsed.key] == null) env[parsed.key] = parsed.value;
    }
  }

  if (EARLY_HELP || (EARLY_DRY_RUN && (EARLY_DELETE_FUNCTION || EARLY_DELETE_LAYER) && !EARLY_DELETE_REMOVED)) {
    return env;
  }

  const assumeSiteRole = () => {
    const accountId = env.SITE_AWS_ACCOUNT_ID?.trim();
    if (!accountId || env.SITE_AWS_ACCESS_KEY_ID) return;

    const roleArn = env.SITE_AWS_ROLE_ARN || `arn:aws:iam::${accountId}:role/${env.SITE_AWS_ROLE_NAME}`;
    const sessionName = env.SITE_AWS_ROLE_SESSION_NAME || `site-deploy-${Date.now()}`;
    const duration = env.SITE_AWS_ROLE_DURATION_SECONDS || "3600";
    const externalIdArg = env.SITE_AWS_EXTERNAL_ID
      ? ` --external-id "${env.SITE_AWS_EXTERNAL_ID}"`
      : "";
    const profileArg = env.AWS_PROFILE ? ` --profile "${env.AWS_PROFILE}"` : "";

    const assumeCmd =
      `aws sts assume-role${profileArg} --role-arn "${roleArn}"` +
      ` --role-session-name "${sessionName}"` +
      ` --duration-seconds ${duration}` +
      `${externalIdArg} --output json 2>/dev/null`;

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
    env.AWS_DEFAULT_REGION =
      env.SITE_AWS_DEFAULT_REGION || env.SITE_AWS_REGION || env.AWS_DEFAULT_REGION || env.AWS_REGION;
  } else if (!env.AWS_PROFILE && env.SITE_AWS_PROFILE) {
    env.AWS_PROFILE = env.SITE_AWS_PROFILE;
    if (!env.AWS_DEFAULT_REGION) {
      env.AWS_DEFAULT_REGION = env.SITE_AWS_DEFAULT_REGION || env.SITE_AWS_REGION || env.AWS_REGION;
    }
  }

  assumeSiteRole();

  if (env.SITE_AWS_ACCOUNT_ID) {
    env.AWS_DEFAULT_REGION =
      env.SITE_AWS_DEFAULT_REGION || env.SITE_AWS_REGION || env.AWS_DEFAULT_REGION || env.AWS_REGION;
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
    stdio: ["pipe", "pipe", "pipe"],
    maxBuffer: 50 * 1024 * 1024,
    ...opts,
  }).trim();
}

function shAllowDiffExit(cmd, opts = {}) {
  try {
    return execSync(cmd, {
      encoding: "utf8",
      cwd: ROOT,
      env: awsEnv,
      maxBuffer: 50 * 1024 * 1024,
      ...opts,
    });
  } catch (error) {
    if (error?.status === 1 && typeof error?.stdout === "string") return error.stdout;
    throw error;
  }
}

function shellQuote(value) {
  return `"${String(value).replace(/(["\\$`])/g, "\\$1")}"`;
}

function verboseLog(message) {
  if (VERBOSE) console.log(`[verbose] ${message}`);
}

function sampleFiles(files, limit = 8) {
  if (!files.length) return "none";
  const sample = files.slice(0, limit).join(", ");
  return files.length > limit ? `${sample}, ...` : sample;
}

function isResourceNotFound(error) {
  const message = `${error?.stderr || ""}\n${error?.message || ""}`;
  return message.includes("ResourceNotFoundException") || message.includes("ResourceNotFound");
}

// ── Deploy config ───────────────────────────────────────────────────────────

function loadDeployConfig() {
  if (!existsSync(DEPLOY_CONFIG)) {
    return {
      s3Bucket: `${process.env.SITE_AWS_ACCOUNT_ID}-lambda-code`,
      s3Prefix: "lambda-functions",
      layerStrategy: "download",
    };
  }
  return JSON.parse(readFileSync(DEPLOY_CONFIG, "utf8"));
}

// ── Comparison ──────────────────────────────────────────────────────────────

function listSourceFiles(dir) {
  return sh(`find "${dir}" -type f -not -path "*/node_modules/*" -not -name "*.zip" -not -name ".DS_Store"`)
    .split("\n")
    .filter(Boolean);
}

function findUndeclaredFunctionDirs(functions) {
  if (!existsSync(LAMBDA_FUNCTIONS_DIR)) return [];

  const declaredPaths = new Set(
    Object.values(functions).map(({ sourcePath }) => resolve(sourcePath))
  );
  return readdirSync(LAMBDA_FUNCTIONS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ name: entry.name, sourcePath: join(LAMBDA_FUNCTIONS_DIR, entry.name) }))
    .filter(({ sourcePath }) => !declaredPaths.has(resolve(sourcePath)));
}

function diffDirs(localDir, awsDir) {
  const localFiles = new Map();
  for (const f of listSourceFiles(localDir)) localFiles.set(relative(localDir, f), f);
  const awsFiles = new Map();
  for (const f of listSourceFiles(awsDir)) awsFiles.set(relative(awsDir, f), f);

  verboseLog(`Comparing local directory ${localDir}`);
  verboseLog(`Comparing AWS directory ${awsDir}`);
  verboseLog(`Local files (${localFiles.size}): ${sampleFiles([...localFiles.keys()])}`);
  verboseLog(`AWS files (${awsFiles.size}): ${sampleFiles([...awsFiles.keys()])}`);

  const added = [], removed = [], modified = [];
  for (const [rel, abs] of localFiles) {
    if (!awsFiles.has(rel)) added.push(rel);
    else if (readFileSync(abs, "utf8") !== readFileSync(awsFiles.get(rel), "utf8")) modified.push(rel);
  }
  for (const rel of awsFiles.keys()) {
    if (!localFiles.has(rel)) removed.push(rel);
  }

  verboseLog(`Diff added (${added.length}): ${sampleFiles(added)}`);
  verboseLog(`Diff removed (${removed.length}): ${sampleFiles(removed)}`);
  verboseLog(`Diff modified (${modified.length}): ${sampleFiles(modified)}`);

  return { added, removed, modified };
}

function diffSummary(name, diff) {
  const parts = [];
  if (diff.added.length) parts.push(`+${diff.added.length}`);
  if (diff.removed.length) parts.push(`-${diff.removed.length}`);
  if (diff.modified.length) parts.push(`~${diff.modified.length}`);
  if (!parts.length) return `  ${name}: No changes`;
  const sample = [...diff.added.slice(0, 2), ...diff.modified.slice(0, 2)].join(", ");
  return `  ${name}: ${parts.join(", ")} (${sample})`;
}

function printLineDiffs(title, diff, localDir, awsDir) {
  const ordered = [
    ...diff.added.map((rel) => ({ rel, type: "added" })),
    ...diff.removed.map((rel) => ({ rel, type: "removed" })),
    ...diff.modified.map((rel) => ({ rel, type: "modified" })),
  ];

  if (!ordered.length) return;

  console.log(`\n  ${title} line diff:`);

  for (const item of ordered) {
    const localFile = join(localDir, item.rel);
    const awsFile = join(awsDir, item.rel);

    const oldPath = item.type === "added" ? "/dev/null" : awsFile;
    const newPath = item.type === "removed" ? "/dev/null" : localFile;

    const patch = shAllowDiffExit(
      `git --no-pager diff --no-index --color=always --src-prefix=a/ --dst-prefix=b/ -- ${shellQuote(oldPath)} ${shellQuote(newPath)}`
    ).trim();

    if (patch) {
      console.log(`\n  [${item.type}] ${item.rel}`);
      console.log(patch);
    }
  }
}

function confirmPrompt(question) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
    rl.question(question, (answer) => {
      rl.close();
      const normalized = answer.trim().toLowerCase();
      resolve(normalized === "y" || normalized === "yes");
    });
  });
}

function downloadLambdaCode(functionName, targetDir) {
  mkdirSync(targetDir, { recursive: true });
  verboseLog(`Resolving Lambda code location for ${functionName}`);
  const url = sh(
    `aws lambda get-function --function-name "${functionName}" --query "Code.Location" --output text`
  );
  const zipPath = join(targetDir, "code.zip");
  verboseLog(`Downloading Lambda zip to ${zipPath}`);
  sh(`curl -sL -o "${zipPath}" "${url}"`);
  const zipEntries = sh(`unzip -Z1 "${zipPath}"`).split("\n").filter(Boolean);
  verboseLog(`Zip entries (${zipEntries.length}): ${sampleFiles(zipEntries)}`);
  sh(`unzip -qo "${zipPath}" -d "${targetDir}"`);
  const extractedFiles = listSourceFiles(targetDir).map((file) => relative(targetDir, file));
  verboseLog(`Extracted files (${extractedFiles.length}): ${sampleFiles(extractedFiles)}`);
  rmSync(zipPath);
}

function downloadLayerCode(layerName, version, targetDir) {
  mkdirSync(targetDir, { recursive: true });
  verboseLog(`Resolving layer code location for ${layerName}:${version}`);
  const url = sh(
    `aws lambda get-layer-version --layer-name "${layerName}" --version-number "${version}" --query "Content.Location" --output text`
  );
  const zipPath = join(targetDir, "layer.zip");
  verboseLog(`Downloading layer zip to ${zipPath}`);
  sh(`curl -sL -o "${zipPath}" "${url}"`);
  const zipEntries = sh(`unzip -Z1 "${zipPath}"`).split("\n").filter(Boolean);
  verboseLog(`Layer zip entries (${zipEntries.length}): ${sampleFiles(zipEntries)}`);
  sh(`unzip -qo "${zipPath}" -d "${targetDir}"`);
  const extractedFiles = listSourceFiles(targetDir).map((file) => relative(targetDir, file));
  verboseLog(`Extracted layer files (${extractedFiles.length}): ${sampleFiles(extractedFiles)}`);
  rmSync(zipPath);
}

function getLatestLayerVersion(layerName) {
  const raw = sh(
    `aws lambda list-layer-versions --layer-name "${layerName}" --query "LayerVersions[0].Version" --output text 2>/dev/null || echo "none"`
  );
  return raw === "none" ? null : parseInt(raw, 10);
}

function layerNameFromArn(layerArn) {
  const parts = layerArn.split(":");
  const layerMarkerIndex = parts.indexOf("layer");
  return layerMarkerIndex >= 0 ? parts[layerMarkerIndex + 1] : null;
}

function awsTextList(command) {
  const output = sh(`${command} --output text 2>/dev/null || true`);
  return output.split(/\s+/).filter((value) => value && value !== "None");
}

function findRemovedFunctions(functions, config) {
  const localFunctionNames = new Set(
    Object.values(functions)
      .filter(({ sourcePath }) => existsSync(sourcePath))
      .map(({ functionName }) => functionName)
  );
  const managedNames = new Set(config.managedFunctions || []);

  for (const { functionName, sourcePath } of Object.values(functions)) {
    if (!existsSync(sourcePath)) managedNames.add(functionName);
  }

  for (const prefix of config.managedFunctionPrefixes || []) {
    for (const functionName of awsTextList(`aws lambda list-functions --query "Functions[?starts_with(FunctionName, '${prefix}')].FunctionName"`)) {
      managedNames.add(functionName);
    }
  }

  return [...managedNames].filter((functionName) => !localFunctionNames.has(functionName));
}

function findRemovedLayers(layers, config) {
  const localLayerNames = new Set(Object.values(layers).map(({ layerName }) => layerName));
  const managedNames = new Set(config.managedLayers || []);

  for (const prefix of config.managedLayerPrefixes || []) {
    for (const layerName of awsTextList(`aws lambda list-layers --query "Layers[?starts_with(LayerName, '${prefix}')].LayerName"`)) {
      managedNames.add(layerName);
    }
  }

  return [...managedNames].filter((layerName) => !localLayerNames.has(layerName));
}

// ── Deploy ──────────────────────────────────────────────────────────────────

function zipDir(sourceDir) {
  const zipPath = join(tmpdir(), `${randomUUID()}.zip`);
  sh(`cd "${sourceDir}" && zip -rq "${zipPath}" .`);
  return zipPath;
}

function packageFunction(fn) {
  const packageScriptPath = join(fn.sourcePath, "package-function.mjs");
  if (existsSync(packageScriptPath)) {
    sh(`${shellQuote(process.execPath)} ${shellQuote(packageScriptPath)}`);
    const artifactPath = sh(`find "${join(fn.sourcePath, "dist")}" -maxdepth 1 -type f -name "*.zip" -print | head -n 1`);
    if (!artifactPath) {
      throw new Error(`Expected package-function.mjs to create a zip artifact under ${join(fn.sourcePath, "dist")}`);
    }
    return artifactPath;
  }

  const packageJsonPath = join(fn.sourcePath, "package.json");
  if (!existsSync(packageJsonPath)) return zipDir(fn.sourcePath);

  const packageJson = JSON.parse(readFileSync(packageJsonPath, "utf8"));
  if (!packageJson.scripts?.["package:function"]) return zipDir(fn.sourcePath);

  sh(`cd "${fn.sourcePath}" && npm run package:function`);
  const artifactPath = sh(`find "${join(fn.sourcePath, "dist")}" -maxdepth 1 -type f -name "*.zip" -print | head -n 1`);
  if (!artifactPath) {
    throw new Error(`Expected package:function to create a zip artifact under ${join(fn.sourcePath, "dist")}`);
  }
  return artifactPath;
}

function extractLocalFunctionCode(fn, targetDir) {
  const zipPath = packageFunction(fn);
  mkdirSync(targetDir, { recursive: true });
  sh(`unzip -qo "${zipPath}" -d "${targetDir}"`);
  if (zipPath.startsWith(tmpdir())) rmSync(zipPath, { force: true });
}

function writeJsonTemp(prefix, value) {
  const path = join(tmpdir(), `${prefix}-${randomUUID()}.json`);
  writeFileSync(path, JSON.stringify(value));
  return path;
}

function withUpdatedLayerArns(fn, publishedLayers) {
  if (!fn.layers?.length || !publishedLayers.size) return fn;
  return {
    ...fn,
    layers: fn.layers.map((arn) => {
      for (const [layerName, layerArn] of publishedLayers) {
        if (arn.includes(`:layer:${layerName}:`)) return layerArn;
      }
      return arn;
    }),
  };
}

const MANAGED_BY_TAG_KEY = "aws-architecture-toolkit:managed-by";
const MANAGED_BY_TAG_VALUE = "deploy-lambda";
const FUNCTION_NAME_TAG_KEY = "aws-architecture-toolkit:function-name";
const LAMBDA_BASIC_EXECUTION_POLICY = "arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole";

function getRoleNameFromArn(roleArn) {
  const match = roleArn?.match(/^arn:[^:]+:iam::\d+:role\/(?:.+\/)?([^/]+)$/);
  return match?.[1] || null;
}

function getServiceRoleName(fn) {
  return getRoleNameFromArn(fn.role) || `${fn.functionName}-role`;
}

function getIamRole(roleName) {
  try {
    return JSON.parse(sh(`aws iam get-role --role-name ${shellQuote(roleName)} --output json`)).Role;
  } catch (error) {
    if (isResourceNotFound(error) || /NoSuchEntity/.test(`${error?.stderr || ""}\n${error?.message || ""}`)) return null;
    throw error;
  }
}

function ensureFunctionServiceRole(fn) {
  if (getRoleNameFromArn(fn.role) === null && fn.role?.startsWith("arn:")) return fn.role;

  const roleName = getServiceRoleName(fn);
  const existingRole = getIamRole(roleName);
  if (existingRole) return existingRole.Arn;

  console.log(`  Creating service role ${roleName}...`);
  const trustPolicyPath = writeJsonTemp("lambda-trust-policy", {
    Version: "2012-10-17",
    Statement: [{ Effect: "Allow", Principal: { Service: "lambda.amazonaws.com" }, Action: "sts:AssumeRole" }],
  });
  try {
    const role = JSON.parse(sh(
      `aws iam create-role --role-name ${shellQuote(roleName)}` +
      ` --assume-role-policy-document ${shellQuote(`file://${trustPolicyPath}`)}` +
      ` --tags Key=${shellQuote(MANAGED_BY_TAG_KEY)},Value=${shellQuote(MANAGED_BY_TAG_VALUE)}` +
      ` Key=${shellQuote(FUNCTION_NAME_TAG_KEY)},Value=${shellQuote(fn.functionName)} --output json`
    )).Role;
    sh(`aws iam attach-role-policy --role-name ${shellQuote(roleName)} --policy-arn ${shellQuote(LAMBDA_BASIC_EXECUTION_POLICY)}`);
    return role.Arn;
  } finally {
    rmSync(trustPolicyPath, { force: true });
  }
}

function ensureFunctionLogGroup(functionName) {
  const logGroupName = `/aws/lambda/${functionName}`;
  const existing = awsTextList(
    `aws logs describe-log-groups --log-group-name-prefix ${shellQuote(logGroupName)} --query "logGroups[?logGroupName=='${logGroupName}'].logGroupName"`
  );
  if (existing.includes(logGroupName)) return;

  console.log(`  Creating log group ${logGroupName}...`);
  sh(
    `aws logs create-log-group --log-group-name ${shellQuote(logGroupName)}` +
    ` --tags ${shellQuote(`${MANAGED_BY_TAG_KEY}=${MANAGED_BY_TAG_VALUE},${FUNCTION_NAME_TAG_KEY}=${functionName}`)}`
  );
}

function createFunction(fn, zipPath) {
  const roleArn = ensureFunctionServiceRole(fn);
  ensureFunctionLogGroup(fn.functionName);
  const args = [
    `--function-name ${shellQuote(fn.functionName)}`,
    `--runtime ${shellQuote(fn.runtime)}`,
    `--role ${shellQuote(roleArn)}`,
    `--handler ${shellQuote(fn.handler)}`,
    `--zip-file ${shellQuote(`fileb://${zipPath}`)}`,
    "--publish",
  ];

  if (fn.memorySize) args.push(`--memory-size ${fn.memorySize}`);
  if (fn.timeout) args.push(`--timeout ${fn.timeout}`);
  if (fn.architectures?.length) args.push(`--architectures ${fn.architectures.map(shellQuote).join(" ")}`);
  if (fn.layers?.length) args.push(`--layers ${fn.layers.map(shellQuote).join(" ")}`);
  if (fn.tracingMode) args.push(`--tracing-config ${shellQuote(`Mode=${fn.tracingMode}`)}`);

  let envPath = null;
  try {
    if (fn.environmentVariables) {
      envPath = writeJsonTemp("lambda-env", { Variables: fn.environmentVariables });
      args.push(`--environment ${shellQuote(`file://${envPath}`)}`);
    }
    sh(`aws lambda create-function ${args.join(" ")}`);
  } finally {
    if (envPath) rmSync(envPath, { force: true });
  }
}

function deployFunction(fn, publishedLayers = new Map()) {
  const deployFn = withUpdatedLayerArns(fn, publishedLayers);
  console.log(`  Deploying ${fn.functionName}...`);
  const distPath = join(deployFn.sourcePath, "dist");
  const shouldCleanupDist = !existsSync(distPath);
  let zipPath;
  try {
    zipPath = packageFunction(deployFn);
    sh(
      `aws lambda update-function-code --function-name "${deployFn.functionName}" --zip-file "fileb://${zipPath}" --publish`
    );
  } catch (error) {
    if (!isResourceNotFound(error)) throw error;
    createFunction(deployFn, zipPath);
  } finally {
    if (zipPath?.startsWith(tmpdir())) rmSync(zipPath, { force: true });
    if (shouldCleanupDist) rmSync(distPath, { recursive: true, force: true });
  }
  console.log(`  ${fn.functionName} deployed ✓`);
}

function publishLayerFromZip(layerName, zipPath) {
  return JSON.parse(sh(
    `aws lambda publish-layer-version --layer-name "${layerName}" --zip-file "fileb://${zipPath}" --output json`
  )).LayerVersionArn;
}

function deployLayer(layer, strategy) {
  console.log(`  Deploying ${layer.layerName}...`);

  if (strategy === "download") {
    const ver = getLatestLayerVersion(layer.layerName);
    if (ver) {
      const tmpDir = join(tmpdir(), `layer-${randomUUID()}`);
      downloadLayerCode(layer.layerName, ver, tmpDir);
      const zipPath = join(tmpdir(), `${layer.layerName}.zip`);
      sh(`cd "${tmpDir}" && zip -rq "${zipPath}" .`);
      const layerVersionArn = publishLayerFromZip(layer.layerName, zipPath);
      rmSync(zipPath);
      rmSync(tmpDir, { recursive: true });
      console.log(`  ${layer.layerName} deployed (downloaded from AWS) ✓`);
      return layerVersionArn;
    }
  }

  if (strategy === "docker") {
    const nodejsDir = join(layer.sourcePath, "nodejs");
    const installDir = existsSync(nodejsDir) ? nodejsDir : layer.sourcePath;
    sh(
      `docker run --rm -v "${installDir}:/work" -w /work node:22-alpine sh -c "npm install --production"`
    );
  } else {
    const nodejsDir = join(layer.sourcePath, "nodejs");
    const installDir = existsSync(nodejsDir) ? nodejsDir : layer.sourcePath;
    const installCommand = existsSync(join(installDir, "package-lock.json"))
      ? "npm ci --omit=dev"
      : "npm install --production";
    sh(`cd "${installDir}" && ${installCommand}`);
  }

  const zipPath = zipDir(layer.sourcePath);
  const layerVersionArn = publishLayerFromZip(layer.layerName, zipPath);
  rmSync(zipPath);
  console.log(`  ${layer.layerName} deployed (built locally) ✓`);
  return layerVersionArn;
}

function replaceFunctionLayers(functions, publishedLayers) {
  if (!publishedLayers.size) return;

  for (const fn of Object.values(functions)) {
    if (!fn.layers?.some((arn) => [...publishedLayers.keys()].some((layerName) => arn.includes(`:layer:${layerName}:`)))) {
      continue;
    }

    const layerArns = withUpdatedLayerArns(fn, publishedLayers).layers;
    try {
      sh(
        `aws lambda update-function-configuration --function-name "${fn.functionName}" --layers ${layerArns.map(shellQuote).join(" ")}`
      );
      console.log(`  ${fn.functionName} layer configuration updated ✓`);
    } catch (error) {
      if (!isResourceNotFound(error)) throw error;
    }
  }
}

function deleteFunction(functionName) {
  console.log(`  Deleting function ${functionName}...`);
  try {
    sh(`aws lambda delete-function --function-name ${shellQuote(functionName)} 2>/dev/null`);
    console.log(`  ${functionName} deleted ✓`);
  } catch (error) {
    if (isResourceNotFound(error)) {
      console.log(`  ${functionName}: Already deleted`);
    } else {
      throw error;
    }
  }

  deleteManagedFunctionLogGroup(functionName);
  deleteManagedFunctionServiceRole(functionName);
}

function hasManagedFunctionTags(tags, functionName) {
  return tags?.some((tag) => tag.Key === MANAGED_BY_TAG_KEY && tag.Value === MANAGED_BY_TAG_VALUE) &&
    tags.some((tag) => tag.Key === FUNCTION_NAME_TAG_KEY && tag.Value === functionName);
}

function deleteManagedFunctionLogGroup(functionName) {
  const logGroupName = `/aws/lambda/${functionName}`;
  let tags;
  try {
    tags = JSON.parse(sh(`aws logs list-tags-log-group --log-group-name ${shellQuote(logGroupName)} --output json`)).tags;
  } catch (error) {
    if (isResourceNotFound(error)) return;
    throw error;
  }
  if (!hasManagedFunctionTags(Object.entries(tags || {}).map(([Key, Value]) => ({ Key, Value })), functionName)) return;

  sh(`aws logs delete-log-group --log-group-name ${shellQuote(logGroupName)}`);
  console.log(`  ${logGroupName} deleted ✓`);
}

function deleteManagedFunctionServiceRole(functionName) {
  const roleNames = awsTextList('aws iam list-roles --query "Roles[].RoleName"');
  for (const roleName of roleNames) {
    const tags = JSON.parse(sh(`aws iam list-role-tags --role-name ${shellQuote(roleName)} --output json`)).Tags;
    if (!hasManagedFunctionTags(tags, functionName)) continue;

    for (const policyArn of awsTextList(`aws iam list-attached-role-policies --role-name ${shellQuote(roleName)} --query "AttachedPolicies[].PolicyArn"`)) {
      sh(`aws iam detach-role-policy --role-name ${shellQuote(roleName)} --policy-arn ${shellQuote(policyArn)}`);
    }
    for (const policyName of awsTextList(`aws iam list-role-policies --role-name ${shellQuote(roleName)} --query "PolicyNames[]"`)) {
      sh(`aws iam delete-role-policy --role-name ${shellQuote(roleName)} --policy-name ${shellQuote(policyName)}`);
    }
    sh(`aws iam delete-role --role-name ${shellQuote(roleName)}`);
    console.log(`  ${roleName} service role deleted ✓`);
  }
}

function deleteLayerVersions(layerName) {
  console.log(`  Deleting layer ${layerName} versions...`);
  const versions = sh(
    `aws lambda list-layer-versions --layer-name ${shellQuote(layerName)} --query "LayerVersions[].Version" --output text 2>/dev/null || true`
  ).split(/\s+/).filter(Boolean);

  if (!versions.length || versions[0] === "None") {
    console.log(`  ${layerName}: Already deleted`);
    return;
  }

  for (const version of versions) {
    sh(`aws lambda delete-layer-version --layer-name ${shellQuote(layerName)} --version-number ${version}`);
  }
  console.log(`  ${layerName} versions deleted ✓`);
}

// ── Args ────────────────────────────────────────────────────────────────────

const args = process.argv.slice(2);
const DRY_RUN = args.includes("--dry-run");
const COMMIT = args.includes("--commit");
const ASSUME_YES = args.includes("--yes") || args.includes("-y");
const SHOW_LAYERS = args.includes("--all");
const VERBOSE = args.includes("--verbose");

function readArgValue(flag) {
  return readArgValueFrom(args, flag);
}

const FN_FILTER = readArgValue("--function");
const LAYER_FILTER = readArgValue("--layer");
const DELETE_FUNCTION = readArgValue("--delete-function");
const DELETE_LAYER = readArgValue("--delete-layer");
const NO_ARGS = args.length === 0;

if (DRY_RUN && args.includes("--deploy")) {
  console.error("Use either --dry-run or --deploy, not both.");
  process.exit(1);
}

if (args.includes("--help") || args.includes("-h")) {
  console.log(`
Lambda & Layer Deploy Script

Usage:
  node deploy-lambda.js                    # deploy after confirmation
  node deploy-lambda.js --dry-run          # check diff (functions only)
  node deploy-lambda.js --deploy           # deploy without prompt
  node deploy-lambda.js --yes              # auto-confirm deploy prompt
  node deploy-lambda.js --commit           # git commit changed files
  node deploy-lambda.js --commit --deploy  # commit then deploy
  node deploy-lambda.js --function NAME    # scope to one function
  node deploy-lambda.js --layer NAME       # scope to one layer
  node deploy-lambda.js --delete-function NAME  # delete one Lambda function
  node deploy-lambda.js --delete-layer NAME     # delete all versions of one layer
  node deploy-lambda.js --delete-removed        # delete managed functions/layers absent from manifests
  node deploy-lambda.js --all              # include layers in diff check

Options:
  --commit    Git commit changed files before deploy
  --dry-run   Compare local vs AWS without deploying
  --deploy    Deploy without interactive confirmation
  --yes, -y   Assume yes for deploy confirmation prompt
  --all       Include layers in diff (default: functions only)
  --function  Scope to a single Lambda function by logical ID or name
  --layer     Scope to a single layer by logical ID or name
  --delete-function Delete one Lambda function by name
  --delete-layer Delete all versions of one Lambda layer by name
  --delete-removed Delete functions/layers absent from manifests or declared source folders
  --verbose   Show download, unzip, and diff details
  --help      Show this help

Environment:
  Reads .env and standard AWS env vars / profile.
  Optional: SITE_AWS_* vars map into AWS_*.
  If SITE_AWS_ACCOUNT_ID is set, source AWS_* credentials assume role in that account.
`);
  process.exit(0);
}

// ── Main ────────────────────────────────────────────────────────────────────

const config = loadDeployConfig();

if (DELETE_FUNCTION || DELETE_LAYER) {
  console.log("\n=== Delete ===\n");
  if (DRY_RUN) {
    if (DELETE_FUNCTION) console.log(`  Would delete function ${DELETE_FUNCTION}`);
    if (DELETE_LAYER) console.log(`  Would delete all versions of layer ${DELETE_LAYER}`);
    console.log("\nDry run complete.");
    process.exit(0);
  }

  if (!ASSUME_YES && !args.includes("--deploy")) {
    if (!process.stdin.isTTY || !process.stdout.isTTY) {
      console.error("Refusing delete without confirmation in non-interactive mode. Use --deploy, --yes, or --dry-run.");
      process.exit(1);
    }
    const deleteTargets = [DELETE_FUNCTION && `function ${DELETE_FUNCTION}`, DELETE_LAYER && `layer ${DELETE_LAYER}`]
      .filter(Boolean)
      .join(" and ");
    const confirmed = await confirmPrompt(`\nDelete ${deleteTargets} from AWS? [y/N] `);
    if (!confirmed) {
      console.log("Delete canceled.");
      process.exit(0);
    }
  }

  if (DELETE_FUNCTION) deleteFunction(DELETE_FUNCTION);
  if (DELETE_LAYER) deleteLayerVersions(DELETE_LAYER);
  console.log("\nDelete complete ✓");
  process.exit(0);
}

// Lambda functions
console.log("\n=== Lambda Functions ===\n");
const rawFunctions = parseLambdaManifest(LAMBDA_YAML);
const functions = {};
for (const [name, info] of Object.entries(rawFunctions)) {
  functions[name] = { ...info, sourcePath: join(LAMBDA_SOURCE_ROOT, info.sourcePath) };
}
const missingFunctionSources = Object.values(functions).filter(({ sourcePath }) => !existsSync(sourcePath));
const undeclaredFunctionDirs = findUndeclaredFunctionDirs(functions);
for (const { name, sourcePath } of undeclaredFunctionDirs) {
  console.log(`  ${name}: New source folder (not declared in lambda.yaml)`);
  functions[`folder:${name}`] = {
    functionName: name,
    logicalId: null,
    sourcePath,
    isUndeclared: true,
  };
}
const fnKeys = FN_FILTER
  ? Object.keys(functions).filter((n) => functions[n].functionName === FN_FILTER || n === FN_FILTER)
  : LAYER_FILTER
    ? []
    : Object.keys(functions);

const changedFns = [];
const unconfiguredNewFunctions = [];
for (const name of fnKeys) {
  const fn = functions[name];
  if (!existsSync(fn.sourcePath)) {
    console.log(`  ${fn.functionName}: Source folder removed`);
    continue;
  }

  const tmpDir = join(tmpdir(), `aws-${name}-${randomUUID()}`);
  const localTmpDir = join(tmpdir(), `local-${name}-${randomUUID()}`);
  try {
    downloadLambdaCode(fn.functionName, tmpDir);
    extractLocalFunctionCode(fn, localTmpDir);
    const diff = diffDirs(localTmpDir, tmpDir);
    console.log(diffSummary(fn.functionName, diff));
    if (diff.added.length || diff.removed.length || diff.modified.length) {
      printLineDiffs(fn.functionName, diff, localTmpDir, tmpDir);
      changedFns.push({ name, fn, diff });
    }
  } catch (e) {
    if (isResourceNotFound(e)) {
      if (fn.isUndeclared) {
        console.log(`  ${fn.functionName}: New function requires lambda.yaml configuration`);
        unconfiguredNewFunctions.push(fn.functionName);
        changedFns.push({ name, fn, isNew: true });
      } else {
        console.log(`  ${fn.functionName}: New function`);
        changedFns.push({ name, fn, isNew: true });
      }
    } else {
      console.log(`  ${fn.functionName}: Failed (${e.message.split("\n")[0]})`);
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
    rmSync(localTmpDir, { recursive: true, force: true });
  }
}

const rawLayers = existsSync(LAYERS_YAML) ? parseLayerManifest(LAYERS_YAML) : {};
const layers = {};
for (const [name, info] of Object.entries(rawLayers)) {
  layers[name] = { ...info, sourcePath: join(LAYER_SOURCE_ROOT, info.sourcePath) };
}

const removedFunctions = args.includes("--delete-removed") && !LAYER_FILTER
  ? findRemovedFunctions(functions, config).filter((functionName) => !FN_FILTER || functionName === FN_FILTER)
  : [];
const removedLayers = args.includes("--delete-removed") && !FN_FILTER
  ? findRemovedLayers(layers, config).filter((layerName) => !LAYER_FILTER || layerName === LAYER_FILTER)
  : [];
for (const functionName of removedFunctions) console.log(`  ${functionName}: Removed function`);
for (const layerName of removedLayers) console.log(`  ${layerName}: Removed layer`);

// Lambda layers (opt-in, plus missing layers referenced by changed functions)
let changedLayers = [];
if (SHOW_LAYERS || LAYER_FILTER) {
  console.log("\n=== Lambda Layers ===\n");
  const layerKeys = LAYER_FILTER
    ? Object.keys(layers).filter((n) => layers[n].layerName === LAYER_FILTER || n === LAYER_FILTER)
    : Object.keys(layers);

  for (const name of layerKeys) {
    const layer = layers[name];
    const ver = getLatestLayerVersion(layer.layerName);
    if (!ver) {
      console.log(`  ${layer.layerName}: Not found in AWS`);
      changedLayers.push({ name, layer, isNew: true });
      continue;
    }

    const tmpDir = join(tmpdir(), `aws-layer-${name}-${randomUUID()}`);
    try {
      downloadLayerCode(layer.layerName, ver, tmpDir);
      const diff = diffDirs(layer.sourcePath, tmpDir);
      console.log(diffSummary(layer.layerName, diff));
      if (diff.added.length || diff.removed.length || diff.modified.length) {
        printLineDiffs(layer.layerName, diff, layer.sourcePath, tmpDir);
        changedLayers.push({ name, layer, diff, version: ver });
      }
    } catch (e) {
      console.log(`  ${layer.layerName}: Failed (${e.message.split("\n")[0]})`);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
}

const changedLayerNames = new Set(changedLayers.map(({ layer }) => layer.layerName));
for (const { fn } of changedFns) {
  for (const layerArn of fn.layers || []) {
    const referencedLayerName = layerNameFromArn(layerArn);
    if (!referencedLayerName || changedLayerNames.has(referencedLayerName) || getLatestLayerVersion(referencedLayerName)) {
      continue;
    }

    const layerEntry = Object.entries(layers).find(([, layer]) => layer.layerName === referencedLayerName);
    if (layerEntry) {
      const [name, layer] = layerEntry;
      console.log(`  ${referencedLayerName}: New referenced layer`);
      changedLayers.push({ name, layer, isNew: true });
      changedLayerNames.add(referencedLayerName);
    }
  }
}

// Summary
console.log("\n=== Summary ===\n");
console.log(`Functions changed: ${changedFns.length}`);
console.log(`Layers changed: ${changedLayers.length}`);
console.log(`Functions removed: ${removedFunctions.length}`);
console.log(`Layers removed: ${removedLayers.length}`);
console.log(`Function source folders missing: ${missingFunctionSources.length}`);
console.log(`Function source folders undeclared: ${undeclaredFunctionDirs.length}`);

if (missingFunctionSources.length && !args.includes("--delete-removed")) {
  console.error("\nUse --delete-removed to delete functions whose declared source folders were removed.");
  process.exit(1);
}

if (!changedFns.length && !changedLayers.length && !removedFunctions.length && !removedLayers.length) {
  console.log("\nNo changes to deploy.");
  process.exit(0);
}

// Commit
if (COMMIT) {
  console.log("\n=== Committing ===\n");
  const paths = [
    ...changedFns.map((c) => c.fn.sourcePath),
    ...changedLayers.map((c) => c.layer.sourcePath),
  ].map((p) => `"${p}"`).join(" ");

  try {
    sh(`git add ${paths}`);
    const status = sh("git status --short");
    if (status) {
      const names = [...changedFns.map((c) => c.name), ...changedLayers.map((c) => c.name)].join(", ");
      sh(`git commit -m "Update Lambda code: ${names}"`);
      console.log("Changes committed ✓");
    } else {
      console.log("No changes to commit.");
    }
  } catch (e) {
    console.error(`Commit failed: ${e.message}`);
    process.exit(1);
  }
}

// Deploy
if (DRY_RUN) {
  console.log("\nDry run complete.");
  process.exit(0);
}

if (!ASSUME_YES && !args.includes("--deploy")) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    console.error("Refusing deploy without confirmation in non-interactive mode. Use --deploy, --yes, or --dry-run.");
    process.exit(1);
  }
  const scope = NO_ARGS ? "all detected changes" : "detected changes for the current filters";
  const confirmed = await confirmPrompt(`\nDeploy ${scope} to AWS? [y/N] `);
  if (!confirmed) {
    console.log("Deploy canceled.");
    process.exit(0);
  }
}

if (unconfiguredNewFunctions.length) {
  console.error(`\nCannot create ${unconfiguredNewFunctions.join(", ")}: add its Runtime, Handler, and Role to aws-iac/lambda.yaml.`);
  process.exit(1);
}

console.log("\n=== Deploying ===\n");

const publishedLayers = new Map();
for (const { layer } of changedLayers) {
  const layerVersionArn = deployLayer(layer, config.layerStrategy || "download");
  if (layerVersionArn) publishedLayers.set(layer.layerName, layerVersionArn);
}
for (const { fn } of changedFns) deployFunction(fn, publishedLayers);
replaceFunctionLayers(functions, publishedLayers);
for (const functionName of removedFunctions) deleteFunction(functionName);
for (const layerName of removedLayers) deleteLayerVersions(layerName);

console.log("\nDeploy complete ✓");
