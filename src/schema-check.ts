import { Ajv, type ValidateFunction } from "ajv/dist/ajv.js";
import { WorkflowInputError } from "./errors.js";
import type { JsonSchema } from "./types.js";

const validators = new Map<string, ValidateFunction>();

/** Reject a schema no agent could satisfy before any tokens are spent on it. */
export function compileAgentSchema(schema: unknown): ValidateFunction {
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) {
    throw new WorkflowInputError("agent schema must be a JSON Schema object");
  }
  assertRequiredDeclared(schema as JsonSchema, "schema");
  const key = JSON.stringify(schema);
  const known = validators.get(key);
  if (known) return known;
  try {
    // A separate instance per schema, because one instance rejects a second schema with the same $id.
    const validate = new Ajv({ allErrors: true, strict: false }).compile(schema);
    validators.set(key, validate);
    return validate;
  } catch (error) {
    throw new WorkflowInputError(`agent schema is invalid: ${error instanceof Error ? error.message : String(error)}`);
  }
}

function assertRequiredDeclared(schema: JsonSchema, where: string): void {
  const properties = schema.properties;
  // A schema-valued additionalProperties can legitimately supply a required key.
  const open = schema.additionalProperties !== null && typeof schema.additionalProperties === "object";
  if (Array.isArray(schema.required) && properties && !open) {
    const missing = schema.required.filter((key) => !Object.hasOwn(properties, key));
    if (missing.length) {
      throw new WorkflowInputError(`agent schema is invalid: ${where} requires undeclared properties: ${missing.join(", ")}`);
    }
  }
  for (const [key, child] of Object.entries(properties ?? {})) {
    if (child && typeof child === "object") assertRequiredDeclared(child, `${where}.${key}`);
  }
  if (schema.items && !Array.isArray(schema.items)) assertRequiredDeclared(schema.items, `${where}[]`);
}

export function describeSchemaErrors(errors: ValidateFunction["errors"]): string {
  return (errors ?? []).map((error) => `data${error.instancePath} ${error.message ?? "is invalid"}`).join(", ") || "No errors";
}
