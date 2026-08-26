#!/usr/bin/env node
// Merge standalone CloudFormation YAML templates into one deployable template.
// Usage: node merge.js [config-file]
//
// Loads project-specific settings from merge.config.json (or a named file).
// Each template file is a complete CF template; the script extracts Resources,
// merges Parameters, resolves cross-file parameter references, and deduplicates.

import { readFileSync, writeFileSync, existsSync, mkdirSync } from "fs";
import { join, resolve } from "path";
import { extractBlock, resolveRefs } from "./yaml-helper.mjs";

const DEFAULT_CONFIG = {
  templatesDir: "aws-iac",
  outputFile: "merged.yaml",
  description: "Merged CloudFormation template",
  templateFiles: [],
  keptParams: [],
  resolvedParams: {},
};

function loadDotEnv(filePath) {
  const env = {};
  if (!existsSync(filePath)) return env;

  for (const line of readFileSync(filePath, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const m = trimmed.match(/^([A-Z_][A-Z0-9_]*)=(.*)$/);
    if (!m) continue;

    let value = m[2].trim();
    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1);
    }
    env[m[1]] = value;
  }

  return env;
}

function loadConfig(argv) {
  const toolkitRoot = new URL(".", import.meta.url).pathname;
  const root = process.env.AWS_ARCHITECTURE_ROOT
    ? resolve(process.env.AWS_ARCHITECTURE_ROOT)
    : resolve(toolkitRoot, "../..");
  const configFile = argv[2] || join(root, "merge.config.json");
  const dotEnv = loadDotEnv(join(root, ".env"));
  const runtimeEnv = { ...dotEnv, ...process.env };
  let fileConfig = {};
  if (existsSync(configFile)) {
    fileConfig = JSON.parse(readFileSync(configFile, "utf-8"));
    console.log(`Config: ${configFile}`);
  } else if (argv[2]) {
    console.error(`Config file not found: ${configFile}`);
    process.exit(1);
  }
  const config = { ...DEFAULT_CONFIG, ...fileConfig };
  if (runtimeEnv.MERGE_TEMPLATES_DIR) config.templatesDir = runtimeEnv.MERGE_TEMPLATES_DIR;
  if (runtimeEnv.MERGE_OUTPUT_FILE) config.outputFile = runtimeEnv.MERGE_OUTPUT_FILE;
  if (runtimeEnv.MERGE_DESCRIPTION) config.description = runtimeEnv.MERGE_DESCRIPTION;
  return config;
}

function deduplicateResources(section, seen) {
  const lines = section.split("\n");
  const filtered = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^ {2}([A-Za-z][A-Za-z0-9]+):\s*$/);
    if (!m) {
      filtered.push(line);
      continue;
    }

    const logicalId = m[1];
    let j = i + 1;
    while (j < lines.length && !/^ {2}[A-Za-z][A-Za-z0-9]+:\s*$/.test(lines[j])) {
      j++;
    }

    const block = lines.slice(i, j);
    const firstNonEmptyInBlock = block.slice(1).find((l) => l.trim() !== "");
    const isResourceBlock = !!firstNonEmptyInBlock && firstNonEmptyInBlock.trim().startsWith("Type:");

    if (isResourceBlock) {
      if (!seen.has(logicalId)) {
        seen.add(logicalId);
        filtered.push(...block);
      }
      i = j - 1;
      continue;
    }

    filtered.push(...block);
    i = j - 1;
  }
  return filtered.join("\n");
}

function deduplicateOutputs(section, seen) {
  const lines = section.split("\n");
  const filtered = [];
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(/^ {2}([A-Za-z][A-Za-z0-9]+):\s*$/);
    if (!m) {
      filtered.push(line);
      continue;
    }

    const name = m[1];
    let j = i + 1;
    while (j < lines.length && !/^ {2}[A-Za-z][A-Za-z0-9]+:\s*$/.test(lines[j])) {
      j++;
    }

    const block = lines.slice(i, j);
    const firstNonEmptyInBlock = block.slice(1).find((l) => l.trim() !== "");
    const isOutputBlock = !!firstNonEmptyInBlock && firstNonEmptyInBlock.trim().startsWith("Value:");

    if (isOutputBlock) {
      if (!seen.has(name)) {
        seen.add(name);
        filtered.push(...block);
      }
      i = j - 1;
      continue;
    }

    filtered.push(...block);
    i = j - 1;
  }
  return filtered.join("\n");
}

function main() {
  const config = loadConfig(process.argv);
  const toolkitRoot = new URL(".", import.meta.url).pathname;
  const ROOT = process.env.AWS_ARCHITECTURE_ROOT
    ? resolve(process.env.AWS_ARCHITECTURE_ROOT)
    : resolve(toolkitRoot, "../..");
  const templatesDir = join(ROOT, config.templatesDir);
  const outputFile = join(ROOT, config.outputFile);
  const keptParams = new Set(config.keptParams);
  const resolvedParams = config.resolvedParams;

  const allParams = new Map();
  let resources = "";
  let outputs = "";
  const seenResources = new Set();
  const seenOutputs = new Set();

  for (const file of config.templateFiles) {
    const filePath = join(templatesDir, file);
    if (!existsSync(filePath)) {
      console.warn(`Warning: ${file} not found, skipping`);
      continue;
    }

    const text = readFileSync(filePath, "utf-8");
    const paramsText = extractBlock(text, "Parameters");
    const resourcesText = extractBlock(text, "Resources");
    const outputsText = extractBlock(text, "Outputs");

    if (paramsText.trim()) {
      const paramRegex = /^ {2}(\w+):\n((?: {4}.*\n)*)/gm;
      let m;
      while ((m = paramRegex.exec(paramsText)) !== null) {
        const paramName = m[1];
        const paramBody = m[2];
        if (keptParams.has(paramName) && !allParams.has(paramName)) {
          allParams.set(paramName, paramBody);
        }
      }
    }

    if (resourcesText.trim()) {
      const resolved = resolveRefs(resourcesText, resolvedParams);
      resources += deduplicateResources(resolved, seenResources);
    }

    if (outputsText.trim()) {
      const resolved = resolveRefs(outputsText, resolvedParams);
      outputs += deduplicateOutputs(resolved, seenOutputs);
    }
  }

  let paramsYaml = "";
  for (const [name, body] of allParams) {
    paramsYaml += `  ${name}:\n${body}`;
  }

  const header = `AWSTemplateFormatVersion: '2010-09-09'
Description: ${config.description}

Parameters:
${paramsYaml}
Resources:
`;

  const footer = outputs.trim() ? "\nOutputs:\n" + outputs : "";

  mkdirSync(join(outputFile, ".."), { recursive: true });
  writeFileSync(outputFile, header + resources + footer, "utf-8");
  console.log(`Merged ${config.templateFiles.length} files -> ${outputFile}`);
}

main();
