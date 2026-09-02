#!/usr/bin/env node
/**
 * yaml-helper.mjs — Shared CloudFormation YAML text extraction utilities.
 *
 * Both merge.js and deploy-lambda.js use these. No YAML parser dependency —
 * works with raw text so CloudFormation intrinsics are handled natively.
 */

import { readFileSync } from "fs";

function cleanScalar(value) {
  if (value == null) return null;
  return String(value).trim().replace(/^["']|["']$/g, "");
}

function findResourceBlock(resourcesText, resourceName) {
  const lines = resourcesText.split("\n");
  const start = lines.findIndex((line) => line.match(new RegExp(`^ {2}${resourceName}:\\s*$`)));
  if (start === -1) return [];

  let end = lines.length;
  for (let index = start + 1; index < lines.length; index += 1) {
    if (lines[index].match(/^ {2}[A-Za-z][A-Za-z0-9]+:\s*$/)) {
      end = index;
      break;
    }
  }
  return lines.slice(start, end);
}

function getIndentedScalar(lines, prop) {
  const line = lines.find((entry) => entry.match(new RegExp(`^\\s+${prop}:\\s*.+$`)));
  return line ? cleanScalar(getProp(line, prop)) : null;
}

function getIndentedList(lines, prop) {
  const start = lines.findIndex((line) => line.match(new RegExp(`^\\s+${prop}:\\s*$`)));
  if (start === -1) return [];
  const baseIndent = lines[start].match(/^\s*/)[0].length;
  const values = [];

  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    const indent = line.match(/^\s*/)[0].length;
    if (indent <= baseIndent) break;
    const item = line.match(/^\s*-\s*(.+)$/);
    if (item) values.push(cleanScalar(item[1]));
  }
  return values;
}

function getEnvironmentVariables(lines) {
  const start = lines.findIndex((line) => line.match(/^\s+Variables:\s*$/));
  if (start === -1) return null;
  const baseIndent = lines[start].match(/^\s*/)[0].length;
  const variables = {};

  for (let index = start + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (!line.trim()) continue;
    const indent = line.match(/^\s*/)[0].length;
    if (indent <= baseIndent) break;
    const match = line.match(/^\s+([A-Za-z_][A-Za-z0-9_]*):\s*(.+)$/);
    if (match) variables[match[1]] = cleanScalar(match[2]);
  }
  return Object.keys(variables).length ? variables : null;
}

// Extract text between a top-level key and the next top-level key (or EOF).
// Top-level keys start at column 0 with no leading whitespace.
export function extractBlock(text, key) {
  const keyRegex = new RegExp(`^${key}:\\n`, "m");
  const match = keyRegex.exec(text);
  if (!match) return "";
  const start = match.index + match[0].length;
  const remaining = text.slice(start);
  const endMatch = remaining.match(/^[A-Za-z]/m);
  const end = endMatch ? endMatch.index : remaining.length;
  return remaining.slice(0, end);
}

// Extract a property value from an indented YAML line.
export function getProp(line, prop) {
  const m = line.match(new RegExp(`^\\s+${prop}:\\s*(.+)$`));
  return m ? m[1].trim() : null;
}

// Parse a manifest YAML (lambda.yaml or layers.yaml) and return resource info.
// Each resource must have Type, Metadata.SourcePath, and optional properties.
export function parseManifest(filePath, typeFilter) {
  const text = readFileSync(filePath, "utf8");
  const resourcesText = extractBlock(text, "Resources");
  const resources = {};
  const lines = resourcesText.split("\n");
  let current = null;

  for (const line of lines) {
    const resourceMatch = line.match(/^ {2}([A-Za-z][A-Za-z0-9]+):\s*$/);
    if (resourceMatch) {
      current = resourceMatch[1];
      resources[current] = { _type: null, _sourcePath: null };
      continue;
    }
    if (!current) continue;

    const type = getProp(line, "Type");
    if (type) resources[current]._type = type;

    const sourcePath = getProp(line, "SourcePath");
    if (sourcePath) resources[current]._sourcePath = sourcePath;
  }

  const result = {};
  for (const [name, info] of Object.entries(resources)) {
    if (info._type === typeFilter && info._sourcePath) {
      result[name] = {
        logicalId: name,
        sourcePath: info._sourcePath,
      };
    }
  }
  return result;
}

// Parse lambda.yaml specifically — extracts function-specific properties.
export function parseLambdaManifest(filePath) {
  const text = readFileSync(filePath, "utf8");
  const resourcesText = extractBlock(text, "Resources");
  const fns = {};
  const lines = resourcesText.split("\n");
  let current = null;

  for (const line of lines) {
    const resourceMatch = line.match(/^ {2}([A-Za-z][A-Za-z0-9]+):\s*$/);
    if (resourceMatch) {
      current = resourceMatch[1];
      fns[current] = {
        _type: null,
        _sourcePath: null,
        _functionName: null,
        _runtime: "nodejs22.x",
      };
      continue;
    }
    if (!current) continue;

    const type = getProp(line, "Type");
    if (type) fns[current]._type = type;

    const sourcePath = getProp(line, "SourcePath");
    if (sourcePath) fns[current]._sourcePath = sourcePath;

    const functionName = getProp(line, "FunctionName");
    if (functionName) fns[current]._functionName = functionName.replace(/^["']|["']$/g, "");

    const runtime = getProp(line, "Runtime");
    if (runtime) fns[current]._runtime = runtime;
  }

  const result = {};
  for (const [name, info] of Object.entries(fns)) {
    if (info._type === "AWS::Lambda::Function" && info._sourcePath) {
      const resourceLines = findResourceBlock(resourcesText, name);
      result[name] = {
        logicalId: name,
        functionName: info._functionName || name,
        sourcePath: info._sourcePath,
        runtime: cleanScalar(info._runtime),
        handler: getIndentedScalar(resourceLines, "Handler"),
        role: getIndentedScalar(resourceLines, "Role"),
        memorySize: getIndentedScalar(resourceLines, "MemorySize"),
        timeout: getIndentedScalar(resourceLines, "Timeout"),
        architectures: getIndentedList(resourceLines, "Architectures"),
        layers: getIndentedList(resourceLines, "Layers"),
        tracingMode: getIndentedScalar(resourceLines, "Mode"),
        environmentVariables: getEnvironmentVariables(resourceLines),
      };
    }
  }
  return result;
}

// Parse layers.yaml specifically — extracts layer-specific properties.
export function parseLayerManifest(filePath) {
  const text = readFileSync(filePath, "utf8");
  const resourcesText = extractBlock(text, "Resources");
  const layers = {};
  const lines = resourcesText.split("\n");
  let current = null;

  for (const line of lines) {
    const resourceMatch = line.match(/^ {2}([A-Za-z][A-Za-z0-9]+):\s*$/);
    if (resourceMatch) {
      current = resourceMatch[1];
      layers[current] = { _type: null, _sourcePath: null, _layerName: null };
      continue;
    }
    if (!current) continue;

    const type = getProp(line, "Type");
    if (type) layers[current]._type = type;

    const sourcePath = getProp(line, "SourcePath");
    if (sourcePath) layers[current]._sourcePath = sourcePath;

    const layerName = getProp(line, "LayerName");
    if (layerName) layers[current]._layerName = layerName.replace(/^["']|["']$/g, "");
  }

  const result = {};
  for (const [name, info] of Object.entries(layers)) {
    if (info._type === "AWS::Lambda::LayerVersion" && info._sourcePath) {
      result[name] = {
        logicalId: name,
        layerName: info._layerName || name,
        sourcePath: info._sourcePath,
      };
    }
  }
  return result;
}

// Replace cross-file parameter references in a text block.
// Handles: !Ref ParamName, !GetAtt ParamName.Arn, ${ParamName} in !Sub strings
export function resolveRefs(text, resolvedParams) {
  let result = text;
  for (const [param, replacement] of Object.entries(resolvedParams)) {
    result = result.replace(
      new RegExp(`!Ref ${param}(?![\\w.])`, "g"),
      replacement
    );
    result = result.replace(
      new RegExp(`!GetAtt ${param}\\.Arn`, "g"),
      replacement
    );
    const subVarRegex = new RegExp(`\\$\\{${param}\\}`, "g");
    if (subVarRegex.test(result)) {
      result = result.replace(
        /(^[ \t]*[^:\n]+:\s*)(!Sub\s+)(["'])([^\n]*?)\3|(^[ \t]*[^:\n]+:\s*)(!Sub\s+)([^\n]+)/gm,
        (match, qKeyPrefix, _qPrefix, quote, qSubStr, uKeyPrefix, _uPrefix, uSubStr) => {
          const keyPrefix = qKeyPrefix || uKeyPrefix || "";
          const subStr = qSubStr || uSubStr;
          const hasQuote = !!quote;
          if (!subStr.includes(`\${${param}}`)) return match;
          if (subStr.includes("\n")) return match;
          const quoted = hasQuote ? subStr : `"${subStr}"`;
          const baseIndent = (keyPrefix.match(/^[ \t]*/) || [""])[0];
          const nestedIndent = `${baseIndent}  `;
          return `${keyPrefix}!Sub\n${nestedIndent}- ${quoted}\n${nestedIndent}- { ${param}: ${replacement} }`;
        }
      );
    }
  }
  return result;
}
