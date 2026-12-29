import { z } from "zod";
import { productDescription, productName, tagline } from "./brand";
import { operationByName, operations } from "./operations";
import { restRoutes, tokenInput } from "./rest";

function jsonSchema(schema: z.ZodType) {
  const { $schema, ...result } = z.toJSONSchema(schema, { target: "draft-2020-12", io: "input" });
  return result;
}
const bearer = [{ bearerAuth: [] }];
const output = { $ref: "#/components/schemas/Result" };
const error = { $ref: "#/components/schemas/Error" };
const json = (schema: object) => ({ "application/json": { schema } });
const response = (description: string, schema: object) => ({ description, content: json(schema) });
const requestBody = (schema: object) => ({ required: true, content: json(schema) });
const responses = (success = 200) => ({
  [success]: response("Database operation confirmed", output),
  "400": response("Invalid input", error), "401": { description: "Authenticate with OAuth or a personal access token" },
  "404": response("Record not found", error), "409": response("Ambiguous or conflicting change", error),
  "429": response("Rate limited", error), "503": response("Service capacity unavailable", error),
});
export function openApi(origin = "https://actloom.example.workers.dev") {
  const paths: Record<string, Record<string, object>> = {
    "/health": { get: { operationId: "health", summary: "Check database access", security: [],
      responses: { "200": response("Healthy", { type: "object", properties: { status: { const: "ok" } } }) } } },
    "/mcp/api/v1/tokens": {
      get: { operationId: "listPersonalTokens", summary: "List active personal tokens without their secret values", responses: responses() },
      post: { operationId: "createPersonalToken", summary: "Issue a personal token using an OAuth access token",
        requestBody: requestBody(jsonSchema(tokenInput)), responses: responses(201) },
    },
    "/mcp/api/v1/tokens/{id}": { delete: {
      operationId: "revokePersonalToken", summary: "Revoke a personal token",
      parameters: [{ in: "path", name: "id", required: true, schema: { type: "string", format: "uuid" } }], responses: responses(),
    } },
  };
  const schemas: Record<string, object> = {
    Result: { type: "object", required: ["ok", "data"], properties: { ok: { const: true }, data: {} } },
    Error: { type: "object", required: ["ok", "error"], properties: { ok: { const: false }, error: {
      type: "object", required: ["code", "message"], properties: { code: { type: "string" }, message: { type: "string" }, details: {} },
    } } },
  };
  for (const operation of operations) {
    schemas[operation.name] = jsonSchema(operation.schema);
    paths["/mcp/api/v1/actions/" + operation.name] = { post: {
      operationId: operation.name, description: operation.description,
      requestBody: requestBody({ $ref: "#/components/schemas/" + operation.name }),
      responses: responses(),
    } };
  }
  for (const route of restRoutes) {
    const operation = operationByName.get(route.operation)!;
    const schema = jsonSchema(operation.schema);
    const properties = { ...(schema.properties as Record<string, object>) };
    const required = (schema.required as string[] | undefined) ?? [];
    const property = route.map === "task" ? "task" : "id";
    if (route.map) delete properties[property];
    const parameters: object[] = route.map ? [{ in: "path", name: "id", required: true, schema: { type: "string", format: "uuid" } }] : [];
    if (route.method === "get") for (const [name, schema] of Object.entries(properties)) {
      parameters.push({ in: "query", name, schema });
    }
    const path = "/mcp/api/v1" + route.path.replace(":id", "{id}");
    paths[path] ??= {};
    paths[path][route.method] = {
      operationId: "resource_" + route.operation, description: operation.description,
      ...(parameters.length ? { parameters } : {}),
      ...(route.method !== "get" && { requestBody: requestBody({ ...schema, properties, required: required.filter(name => !route.map || name !== property) }) }),
      responses: responses(route.method === "post" && ["create_task","create_tasks","create_project","create_reminder"].includes(route.operation) ? 201 : 200),
    };
  }
  return {
    openapi: "3.1.0",
    info: {
      title: `${productName} API`, version: "1.0.0", summary: tagline,
      description: `${productDescription} Use the REST API to work with the same records as the MCP connector. Authenticate with OAuth credentials for the /mcp resource or a personal access token.`,
    },
    servers: [{ url: origin, description: `${productName} Worker` }], security: bearer, paths,
    components: { securitySchemes: { bearerAuth: { type: "http", scheme: "bearer" } }, schemas },
  };
}
