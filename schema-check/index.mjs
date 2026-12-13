// scripts/schema-check/index.mjs
import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

// site-cloudflare/app/_lib/crypto.ts
function arrayBuffer(bytes) {
  return Uint8Array.from(bytes).buffer;
}
async function sha256Bytes(value) {
  const bytes = typeof value === "string" ? new TextEncoder().encode(value) : value;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", arrayBuffer(bytes)));
}
async function sha256(value) {
  return Array.from(await sha256Bytes(value), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// site-cloudflare/app/_lib/report-utils.ts
function record(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function canonicalJson(value, maxBytes = 128 * 1024) {
  let nodes = 0;
  function visit(item, depth) {
    if (++nodes > 2e4 || depth > 24) throw new Error("document_too_complex");
    if (item === null || typeof item === "string" || typeof item === "boolean") return item;
    if (typeof item === "number" && Number.isFinite(item)) return item;
    if (Array.isArray(item)) return item.map((child) => visit(child, depth + 1));
    const obj = record(item);
    if (!obj || ![Object.prototype, null].includes(Object.getPrototypeOf(obj))) throw new Error("json_required");
    return Object.fromEntries(Object.keys(obj).sort().map((key) => [key, visit(obj[key], depth + 1)]));
  }
  const text = JSON.stringify(visit(value, 0));
  if (new TextEncoder().encode(text).byteLength > maxBytes) throw new Error("document_too_large");
  return text;
}
var pointerPart = (key) => key.replaceAll("~", "~0").replaceAll("/", "~1");
async function finishReport(inputJson, report) {
  const result = { version: 1, inputSha256: await sha256(inputJson), ...report };
  const reportSha256 = await sha256(canonicalJson(result, 240 * 1024));
  return { ...result, reportSha256 };
}

// site-cloudflare/app/_lib/agent-engines.ts
var reject = () => {
  throw new Error("input_rejected");
};
var onlyKeys = (args, allowed) => {
  if (Object.keys(args).some((k) => !allowed.includes(k))) reject();
};
var NAME = /^[a-zA-Z0-9_-]{1,64}$/;
var MCP_NAME = /^[a-zA-Z0-9_.-]{1,128}$/;
function normalizeTool(raw, index) {
  const item = record(raw) ?? reject();
  const fn = item.type === "function" && record(item.function) ? item.function : item;
  const schema = fn.inputSchema ?? fn.parameters ?? fn.input_schema;
  const format = fn.inputSchema !== void 0 ? "mcp" : fn.input_schema !== void 0 ? "anthropic" : "openai";
  return {
    name: typeof fn.name === "string" ? fn.name : `#${index}`,
    rawName: fn.name,
    description: fn.description,
    schema,
    format,
    strict: fn.strict === true
  };
}
function readinessInput(value) {
  if (Array.isArray(value)) return { tools: value };
  const body = record(value);
  const result = record(body?.result) ?? body;
  return result && Array.isArray(result.tools) ? { tools: result.tools } : value;
}
async function lintAgentTools(input) {
  const inputJson = canonicalJson(input), args = record(input) ?? reject();
  onlyKeys(args, ["tools"]);
  if (!Array.isArray(args.tools) || args.tools.length < 1 || args.tools.length > 128) reject();
  const findings = [], seen = /* @__PURE__ */ new Map();
  const tools = args.tools.map(normalizeTool);
  for (const tool of tools) {
    const add = (severity, code, path, message) => findings.push({ tool: tool.name, severity, code, path, message });
    if (typeof tool.rawName === "string" && !NAME.test(tool.rawName) && tool.format === "mcp" && MCP_NAME.test(tool.rawName)) add("warning", "non_portable_name", "/name", "Valid MCP name, but OpenAI and Anthropic function names allow only 1\u201364 letters, digits, underscores or hyphens; some clients rename or hide this tool.");
    else if (typeof tool.rawName !== "string" || !NAME.test(tool.rawName)) add("error", "invalid_name", "/name", tool.format === "mcp" ? "MCP tool names use 1\u2013128 letters, digits, underscores, hyphens or dots." : "Use 1\u201364 letters, digits, underscores or hyphens; the provider API rejects other names.");
    seen.set(tool.name, (seen.get(tool.name) ?? 0) + 1);
    if (typeof tool.description !== "string" || !tool.description.trim()) add("error", "missing_description", "/description", "Models choose tools by description. Say when to use it, what it returns and what it does not do.");
    else if (tool.description.trim().length < 40) add("warning", "short_description", "/description", "Descriptions under 40 characters rarely tell a model when to pick this tool over another.");
    else if (tool.description.length > 1024) add("warning", "long_description", "/description", "Over 1,024 characters: some clients truncate, and every call pays for the tokens.");
    const schema = record(tool.schema);
    if (!schema) {
      add("error", "missing_schema", "/inputSchema", "Provide a JSON Schema object for the arguments.");
      continue;
    }
    if (schema.type !== "object") add("error", "root_not_object", "/inputSchema/type", 'Tool arguments must be a JSON object schema (type: "object").');
    let nodes = 0;
    const walk = (node, path, depth) => {
      if (++nodes > 2e3) return;
      if (depth > 5) {
        add("warning", "deep_nesting", path, "More than five nested levels: models fill deep arguments less reliably. Flatten where possible.");
        return;
      }
      for (const key of ["$ref", "allOf", "not", "if", "patternProperties", "dependentSchemas"]) if (key in node) add("warning", "complex_keyword", `${path}/${key}`, `"${key}" is unevenly supported across model providers; prefer plain properties.`);
      const typed = "type" in node || "enum" in node || "const" in node || "anyOf" in node || "oneOf" in node || "$ref" in node;
      if (!typed && depth > 0) add("warning", "untyped_value", path, "No type, enum or const: the model has to guess the value shape.");
      if (Array.isArray(node.enum) && node.enum.length > 200) add("warning", "large_enum", `${path}/enum`, "Enums over 200 values inflate every prompt; consider a free string plus validation.");
      if (node.type === "array" && !record(node.items) && depth >= 0) add("warning", "array_without_items", path, "Describe array items so the model knows what to put inside.");
      const props = record(node.properties);
      if (node.type === "object" || props) {
        const required = Array.isArray(node.required) ? node.required.filter((k) => typeof k === "string") : [];
        for (const key of required) if (!props || !Object.hasOwn(props, key)) add("error", "required_not_defined", `${path}/required`, `"${key}" is required but has no property definition.`);
        if (props) {
          if (node.additionalProperties !== false) add(tool.strict ? "error" : "info", "open_object", path, "additionalProperties is not false; OpenAI strict mode requires it, and closed objects stop invented arguments.");
          if (tool.strict) {
            for (const key of Object.keys(props)) if (!required.includes(key)) add("error", "strict_optional_property", `${path}/properties/${pointerPart(key)}`, 'OpenAI strict mode requires every property in "required"; express optional values as a union with null.');
          }
          for (const [key, child] of Object.entries(props)) {
            const childPath = `${path}/properties/${pointerPart(key)}`;
            const childSchema = record(child);
            if (!childSchema) {
              add("error", "invalid_property_schema", childPath, "Each property must be a schema object.");
              continue;
            }
            if (typeof childSchema.description !== "string" || !childSchema.description.trim()) add(depth === 0 ? "warning" : "info", "undocumented_property", childPath, "Add a description: units, format and an example value help the model fill it correctly.");
            walk(childSchema, childPath, depth + 1);
          }
        }
      }
      if (record(node.items)) walk(node.items, `${path}/items`, depth + 1);
    };
    walk(schema, "/inputSchema", 0);
  }
  for (const [name, count] of seen) if (count > 1) findings.push({ tool: name, severity: "error", code: "duplicate_name", path: "/name", message: `${count} tools share this name; clients reject or shadow duplicates.` });
  const totals = { error: 0, warning: 0, info: 0 };
  for (const f of findings) totals[f.severity]++;
  const perTool = tools.map((tool) => {
    const own = findings.filter((f) => f.tool === tool.name);
    const score = Math.max(0, 100 - 25 * own.filter((f) => f.severity === "error").length - 8 * own.filter((f) => f.severity === "warning").length - 1 * own.filter((f) => f.severity === "info").length);
    return { name: tool.name, format: tool.format, score, errors: own.filter((f) => f.severity === "error").length };
  });
  return finishReport(inputJson, {
    engine: "agent-tool-lint-v1",
    toolCount: tools.length,
    totals,
    tools: perTool,
    findings: findings.slice(0, 500),
    truncated: findings.length > 500,
    limitations: ["Static checks of names, descriptions and schema shape; it does not call or test the tools.", "Provider rules change; strict-mode checks follow OpenAI structured outputs as documented, other clients may differ.", "Scores are heuristics for prioritising fixes, not a compatibility guarantee."]
  });
}

// site-cloudflare/app/_lib/openapi-security.ts
var METHODS = /* @__PURE__ */ new Set(["get", "post", "put", "patch", "delete", "head", "options", "trace"]);
var MUTATING = /* @__PURE__ */ new Set(["post", "put", "patch", "delete"]);
var MAX_PATHS = 100;
var MAX_OPERATIONS = 200;
var MAX_FINDINGS = 500;
function record2(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value : null;
}
function location(value) {
  return value.length > 200 ? `${value.slice(0, 197)}...` : value.replace(/[\u0000-\u001f\u007f]/g, "?");
}
function authOptional(value) {
  if (!Array.isArray(value)) return true;
  return value.length === 0 || value.some((item) => {
    const requirement = record2(item);
    return requirement === null || Object.keys(requirement).length === 0;
  });
}
function analyzeOpenApiSecurity(input) {
  const document2 = record2(input);
  if (!document2 || typeof document2.openapi !== "string" || !/^3\.(0|1)\.\d+$/.test(document2.openapi)) {
    throw new Error("openapi_3_required");
  }
  const paths = record2(document2.paths);
  if (!paths || Object.keys(paths).length > MAX_PATHS) throw new Error("paths_invalid_or_too_many");
  const findings = [];
  let operations2 = 0;
  let truncated = false;
  const add = (code, severity, at, message) => {
    if (findings.length < MAX_FINDINGS) findings.push({ code, severity, location: location(at), message });
    else truncated = true;
  };
  const schemes = record2(record2(document2.components)?.securitySchemes) ?? {};
  for (const [name, raw] of Object.entries(schemes)) {
    const scheme = record2(raw);
    if (!scheme) continue;
    const at = `components.securitySchemes.${name}`;
    if (scheme.type === "apiKey" && scheme.in === "query") {
      add("api_key_in_query", "high", at, "API keys in URLs can leak through logs, history, and referrers. Use a header.");
    }
    if (scheme.type === "http" && scheme.scheme === "basic") {
      add("http_basic_auth", "medium", at, "Basic authentication sends reusable credentials on every request.");
    }
  }
  const inspectServers = (raw, at) => {
    if (!Array.isArray(raw)) return;
    for (let index = 0; index < Math.min(raw.length, 20); index++) {
      const server = record2(raw[index]);
      const url = server?.url;
      if (typeof url === "string" && /^http:\/\//i.test(url)) {
        add("insecure_server", "high", `${at}[${index}]`, "The declared server uses unencrypted HTTP.");
      }
    }
  };
  inspectServers(document2.servers, "servers");
  for (const [path, rawPath] of Object.entries(paths)) {
    const pathItem = record2(rawPath);
    if (!pathItem || path.length > 256 || !path.startsWith("/")) throw new Error("path_invalid");
    inspectServers(pathItem.servers, `paths.${path}.servers`);
    for (const [method, rawOperation] of Object.entries(pathItem)) {
      if (!METHODS.has(method)) continue;
      const operation = record2(rawOperation);
      if (!operation) throw new Error("operation_invalid");
      operations2++;
      if (operations2 > MAX_OPERATIONS) throw new Error("too_many_operations");
      const at = `${method.toUpperCase()} ${path}`;
      inspectServers(operation.servers, `${at}.servers`);
      const security = Object.hasOwn(operation, "security") ? operation.security : document2.security;
      if (authOptional(security)) {
        add(
          "authentication_optional",
          MUTATING.has(method) ? "high" : "medium",
          at,
          "The operation permits an unauthenticated request according to this document."
        );
      } else if (Array.isArray(security)) {
        for (const requirement of security) {
          const named = record2(requirement);
          if (!named) continue;
          for (const schemeName of Object.keys(named)) {
            if (!Object.hasOwn(schemes, schemeName)) {
              add(
                "security_scheme_missing",
                "medium",
                at,
                `A referenced security scheme is not defined: ${location(schemeName)}.`
              );
            }
          }
        }
      }
      if (!record2(operation.responses)) {
        add("responses_missing", "low", at, "The operation has no declared response map, so its result contract cannot be checked.");
      }
    }
  }
  if (operations2 === 0) throw new Error("no_operations");
  findings.sort((a, b) => ({ high: 0, medium: 1, low: 2 })[a.severity] - { high: 0, medium: 1, low: 2 }[b.severity] || a.location.localeCompare(b.location) || a.code.localeCompare(b.code));
  return {
    version: 1,
    summary: {
      operations: operations2,
      high: findings.filter((item) => item.severity === "high").length,
      medium: findings.filter((item) => item.severity === "medium").length,
      low: findings.filter((item) => item.severity === "low").length
    },
    findings,
    truncated,
    limitations: [
      "Static checks of the supplied OpenAPI document only; no endpoint is contacted.",
      "References, server variables, runtime authorization, and implementation behavior are not verified.",
      "A clean report is not a security audit or a guarantee that an API is safe."
    ]
  };
}

// site-cloudflare/app/_lib/openapi-change-review.ts
var METHODS2 = /* @__PURE__ */ new Set(["get", "post", "put", "patch", "delete", "head", "options", "trace"]);
var equal = (a, b) => canonicalJson(a ?? null) === canonicalJson(b ?? null);
var names = (value) => Array.isArray(value) ? value.filter((v) => typeof v === "string") : [];
function operations(document2) {
  try {
    analyzeOpenApiSecurity(document2);
  } catch (error) {
    if (!(error instanceof Error) || error.message !== "no_operations") throw error;
  }
  const result = /* @__PURE__ */ new Map();
  for (const [path, raw] of Object.entries(record(document2.paths))) {
    const pathItem = record(raw);
    for (const [method, value] of Object.entries(pathItem)) if (METHODS2.has(method)) {
      result.set(`${method.toUpperCase()} ${path}`, {
        value: record(value),
        pathItem,
        pointer: `/paths/${pointerPart(path)}/${method}`
      });
    }
  }
  return result;
}
async function reviewOpenApiChanges(input) {
  const inputJson = canonicalJson(input);
  const args = record(input);
  if (!args || Object.keys(args).some((k) => !["before", "after"].includes(k))) throw new Error("input_rejected");
  const before = record(args.before), after = record(args.after);
  if (!before || !after) throw new Error("input_rejected");
  const oldOps = operations(before), newOps = operations(after);
  const findings = [];
  const totals = { breaking: 0, review: 0, info: 0 };
  let truncated = false;
  const add = (code, level, location2, action) => {
    totals[level]++;
    if (findings.length < 300) findings.push({ code, level, location: location2.slice(0, 600), action });
    else truncated = true;
  };
  function schemaDiff(oldRaw, newRaw, at, direction, depth = 0) {
    if (equal(oldRaw, newRaw)) return;
    if (depth > 12) {
      add("schema_depth_review", "review", at, "Review nested schema changes manually.");
      return;
    }
    const old = record(oldRaw), next = record(newRaw);
    if (!old || !next || old.$ref || next.$ref) {
      add("schema_review", "review", at, "Review schema presence, boolean schemas or referenced definitions manually.");
      return;
    }
    const oldRequired = names(old.required), nextRequired = names(next.required);
    for (const name of direction === "request" ? nextRequired : oldRequired) {
      if (!(direction === "request" ? oldRequired : nextRequired).includes(name)) {
        add(
          direction === "request" ? "request_property_required" : "response_required_removed",
          "breaking",
          `${at}/required/${(direction === "request" ? next.required : old.required).indexOf(name)}`,
          direction === "request" ? "Keep the field optional or migrate callers before requiring it." : "Keep returning the previously guaranteed field or version the response."
        );
      }
    }
    const types = (schema) => {
      const t = typeof schema.type === "string" ? [schema.type] : names(schema.type);
      return schema.nullable === true && t.length ? [.../* @__PURE__ */ new Set([...t, "null"])] : t;
    };
    const oldTypes = types(old), newTypes = types(next);
    if (!equal(oldTypes.slice().sort(), newTypes.slice().sort())) {
      const accepts = (allowed, type) => allowed.includes(type) || type === "integer" && allowed.includes("number");
      const breaking = direction === "request" ? newTypes.length > 0 && (oldTypes.length === 0 || oldTypes.some((t) => !accepts(newTypes, t))) : oldTypes.length > 0 && (newTypes.length === 0 || newTypes.some((t) => !accepts(oldTypes, t)));
      add("schema_type_changed", breaking ? "breaking" : "review", `${at}/type`, "Check generated clients and accepted value types for this field.");
    }
    if (!equal(old.enum, next.enum)) {
      const oldEnum = Array.isArray(old.enum) ? old.enum : null, newEnum = Array.isArray(next.enum) ? next.enum : null;
      const source = direction === "request" ? oldEnum : newEnum;
      const target = direction === "request" ? newEnum : oldEnum;
      const allowed = target === null ? null : new Set(target.map((value) => canonicalJson(value)));
      const breaking = allowed !== null && (source === null || source.some((value) => !allowed.has(canonicalJson(value))));
      add("schema_enum_changed", breaking ? "breaking" : "review", `${at}/enum`, "Migrate consumers before restricting requests or adding possible response enum values.");
    }
    for (const key of ["minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems"]) {
      if (equal(old[key], next[key])) continue;
      const lowBound = key.startsWith("min");
      const was = typeof old[key] === "number" ? old[key] : lowBound ? -Infinity : Infinity;
      const now = typeof next[key] === "number" ? next[key] : lowBound ? -Infinity : Infinity;
      const narrower = lowBound ? now > was : now < was;
      add(
        "schema_bound_changed",
        (direction === "request" ? narrower : !narrower) ? "breaking" : "review",
        `${at}/${key}`,
        "Check client boundary values and retain the old contract during migration."
      );
    }
    if (!equal(old.additionalProperties, next.additionalProperties)) {
      const breaking = direction === "request" ? next.additionalProperties === false && old.additionalProperties !== false : old.additionalProperties === false && next.additionalProperties !== false;
      add("additional_properties_changed", breaking ? "breaking" : "review", `${at}/additionalProperties`, "Review handling of unrecognised object fields.");
    }
    const oldProps = record(old.properties) ?? {}, newProps = record(next.properties) ?? {};
    for (const name of [.../* @__PURE__ */ new Set([...Object.keys(oldProps), ...Object.keys(newProps)])].sort()) {
      const path = `${at}/properties/${pointerPart(name)}`;
      if (Object.hasOwn(oldProps, name) && !Object.hasOwn(newProps, name)) {
        add(
          "property_removed",
          direction === "response" && oldRequired.includes(name) ? "breaking" : "review",
          path,
          "Check clients using this field; retain an alias or document a migration."
        );
      } else if (!Object.hasOwn(oldProps, name)) {
        add("property_added", "review", path, "Check the new field and any constraints applied to previously accepted values.");
      } else schemaDiff(oldProps[name], newProps[name], path, direction, depth + 1);
    }
    if (!equal(old.items, next.items)) schemaDiff(old.items, next.items, `${at}/items`, direction, depth + 1);
  }
  function parameters(op) {
    const result = /* @__PURE__ */ new Map();
    for (const [source, at] of [
      [op.pathItem.parameters, op.pointer.slice(0, op.pointer.lastIndexOf("/"))],
      [op.value.parameters, op.pointer]
    ]) {
      if (source === void 0) continue;
      if (!Array.isArray(source) || source.length > 64) throw new Error("parameters_invalid");
      const seen = /* @__PURE__ */ new Set();
      for (const [index, raw] of source.entries()) {
        const item = record(raw);
        if (!item) throw new Error("parameters_invalid");
        if (typeof item.$ref === "string") continue;
        if (typeof item.name !== "string" || !["query", "header", "path", "cookie"].includes(String(item.in))) throw new Error("parameters_invalid");
        const key = `${item.in}:${item.name}`;
        if (seen.has(key)) throw new Error("duplicate_parameter");
        seen.add(key);
        result.set(key, { value: item, pointer: `${at}/parameters/${index}` });
      }
    }
    return result;
  }
  function contentDiff(oldRaw, newRaw, at, direction) {
    const old = record(record(oldRaw)?.content) ?? {}, next = record(record(newRaw)?.content) ?? {};
    for (const media of Object.keys(old).sort()) {
      if (!Object.hasOwn(next, media)) add("media_type_removed", "breaking", `${at}/content/${pointerPart(media)}`, "Retain the previous media type until consumers migrate.");
      else schemaDiff(record(old[media])?.schema, record(next[media])?.schema, `${at}/content/${pointerPart(media)}/schema`, direction);
    }
    for (const media of Object.keys(next).sort()) if (!Object.hasOwn(old, media)) {
      add("media_type_added", "review", `${at}/content/${pointerPart(media)}`, "Check content negotiation and consumers for the new representation.");
    }
  }
  const oldParameters = new Map([...oldOps].map(([key, op]) => [key, parameters(op)]));
  const newParameters = new Map([...newOps].map(([key, op]) => [key, parameters(op)]));
  for (const key of [...oldOps.keys()].sort()) {
    const old = oldOps.get(key), next = newOps.get(key);
    if (!next) {
      add("operation_removed", "breaking", old.pointer, "Restore the operation or publish a versioned migration path.");
      continue;
    }
    const a = old.value, b = next.value, at = next.pointer;
    if (!equal(a.operationId, b.operationId)) add("operation_id_changed", "review", `${at}/operationId`, "Regenerate clients and update integrations that refer to operationId.");
    const oldParams = oldParameters.get(key), newParams = newParameters.get(key);
    for (const [name, parameter] of newParams) {
      const value = parameter.value, previous = oldParams.get(name)?.value, paramAt = parameter.pointer;
      if (value.required === true && previous?.required !== true) add("parameter_required", "breaking", paramAt, "Keep the parameter optional until all callers supply it.");
      if (previous) schemaDiff(previous.schema, value.schema, `${paramAt}/schema`, "request");
    }
    for (const [name, parameter] of oldParams) if (!newParams.has(name)) add("parameter_removed", "review", parameter.pointer, "Check whether existing clients may still send this parameter.");
    if (record(b.requestBody)?.required === true && record(a.requestBody)?.required !== true) add("request_body_required", "breaking", `${at}/requestBody`, "Retain support for requests without a body during migration.");
    contentDiff(a.requestBody, b.requestBody, `${at}/requestBody`, "request");
    const oldResponses = record(a.responses) ?? {}, newResponses = record(b.responses) ?? {};
    for (const status of Object.keys(oldResponses).sort()) {
      if (!Object.hasOwn(newResponses, status)) add("response_removed", "review", `${at}/responses/${pointerPart(status)}`, "Check generated clients and replacement response status codes.");
      else contentDiff(oldResponses[status], newResponses[status], `${at}/responses/${pointerPart(status)}`, "response");
    }
    for (const status of Object.keys(newResponses).sort()) if (!Object.hasOwn(oldResponses, status)) add("response_added", "review", `${at}/responses/${pointerPart(status)}`, "Handle the new possible response status in consumers.");
    const pathConfig = (item) => Object.fromEntries(Object.entries(item).filter(([name]) => !METHODS2.has(name)));
    if (!equal(a, b) || !equal(pathConfig(old.pathItem), pathConfig(next.pathItem))) {
      add("operation_changed_review", "review", at, "Review the complete operation diff: this bounded checker does not cover every OpenAPI keyword.");
    }
  }
  for (const key of [...newOps.keys()].sort()) if (!oldOps.has(key)) add("operation_added", "info", newOps.get(key).pointer, "Document and test the new operation.");
  if (!equal(before.openapi, after.openapi)) add("dialect_changed", "review", "/openapi", "Review OpenAPI dialect differences; no cross-dialect equivalence is inferred.");
  for (const key of ["components", "security", "servers", "webhooks", "jsonSchemaDialect"]) {
    if (!equal(before[key], after[key])) add("shared_contract_changed", "review", `/${key}`, "Review shared definitions, authentication and server configuration; references are not expanded.");
  }
  const coverageWarnings = [];
  const inspect = (value) => {
    if (Array.isArray(value)) {
      value.forEach(inspect);
      return;
    }
    const obj = record(value);
    if (!obj) return;
    if (typeof obj.$ref === "string" && !coverageWarnings.includes("references_not_expanded")) coverageWarnings.push("references_not_expanded");
    if (["allOf", "anyOf", "oneOf", "not", "if", "then", "else"].some((k) => Object.hasOwn(obj, k)) && !coverageWarnings.includes("composition_not_evaluated")) coverageWarnings.push("composition_not_evaluated");
    Object.values(obj).forEach(inspect);
  };
  inspect(before);
  inspect(after);
  if (truncated) coverageWarnings.push("findings_truncated");
  findings.sort((a, b) => ({ breaking: 0, review: 1, info: 2 })[a.level] - { breaking: 0, review: 1, info: 2 }[b.level] || a.location.localeCompare(b.location) || a.code.localeCompare(b.code));
  return finishReport(inputJson, {
    product: "openapi-change-review",
    verdict: totals.breaking ? "breaking_changes_detected" : totals.review || coverageWarnings.length ? "review_required" : "no_covered_breaking_changes",
    summary: { beforeOperations: oldOps.size, afterOperations: newOps.size, ...totals },
    findings,
    truncated,
    coverage: "partial",
    coverageWarnings: coverageWarnings.sort(),
    checklist: [...new Set(findings.filter((f) => f.level !== "info").map((f) => f.action))].slice(0, 20),
    limitations: [
      "OpenAPI 3.0/3.1 JSON only, at most 100 paths and 200 operations per document; combined input at most 128 KiB.",
      "Partial static comparison, not a complete compatibility verdict. No covered breaking changes does not mean safe to deploy.",
      "References are not resolved; composition, serialization and behavioral compatibility require manual review. Documentation-only edits may require review.",
      "No URL is fetched and no API is called. No source documents or field values are returned in findings."
    ]
  });
}

// scripts/schema-check/index.mjs
var workspace = realpathSync(process.env.GITHUB_WORKSPACE || process.cwd());
function document(name) {
  if (!name || isAbsolute(name) || !name.endsWith(".json")) throw Error();
  const file = realpathSync(resolve(workspace, name));
  const path = relative(workspace, file);
  if (isAbsolute(path) || path.split(sep).some((part) => part === ".." || part.startsWith(".")) || !path.endsWith(".json")) throw Error();
  const stats = statSync(file);
  if (!stats.isFile() || stats.size > 128 * 1024) throw Error();
  return JSON.parse(readFileSync(file, "utf8"));
}
try {
  const input = process.env.INPUT_FILE;
  const before = process.env.INPUT_BASELINE;
  const strict = process.env.INPUT_STRICT ?? "false";
  if (!["true", "false"].includes(strict)) throw Error();
  if (before) {
    const report = await reviewOpenApiChanges({ before: document(before), after: document(input) });
    const { breaking, review } = report.summary;
    console.log(`OpenAPI partial comparison | breaking ${breaking} | review ${review} | coverage warnings ${report.coverageWarnings.length}`);
    if (breaking || report.truncated || strict === "true" && (review || report.coverageWarnings.length)) process.exitCode = 1;
  } else {
    const source = document(input);
    if (source?.nextCursor != null || source?.result?.nextCursor != null) throw Error();
    const report = await lintAgentTools(readinessInput(source));
    const { error, warning } = report.totals;
    console.log(`Tool schemas ${report.toolCount} | errors ${error} | warnings ${warning}`);
    if (error || report.truncated || strict === "true" && warning) process.exitCode = 1;
  }
} catch {
  console.error("Cannot check input. Use complete workspace JSON files within the 128 KiB limit.");
  process.exitCode = 2;
}
