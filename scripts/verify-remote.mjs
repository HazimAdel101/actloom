import { pathToFileURL } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const verify = (valid, message) => { if (!valid) throw new Error(message); };
export async function verifyRemote(value, token, writeSmoke = false) {
  const origin = new URL(value).origin;
  verify(origin.startsWith("https://"), "Remote deployment must be HTTPS.");
  const get = (path, init = {}) => fetch(origin + path, { ...init, redirect: "error", signal: AbortSignal.timeout(15000) });
  const health = await get("/health");
  verify(health.ok && (await health.json()).status === "ok", "Worker or D1 health check failed.");
  const protectedResource = await get("/.well-known/oauth-protected-resource/mcp");
  const resource = await protectedResource.json();
  verify(protectedResource.ok && resource.resource === origin + "/mcp" &&
    resource.authorization_servers.includes(origin), "MCP protected-resource discovery failed.");
  const discovery = await get("/.well-known/oauth-authorization-server");
  const oauth = await discovery.json();
  verify(discovery.ok && oauth.issuer === origin && oauth.code_challenge_methods_supported.includes("S256") &&
    oauth.authorization_endpoint === origin + "/authorize" && oauth.registration_endpoint, "OAuth discovery failed.");
  const denied = await get("/mcp", { method: "POST", headers: {
    Accept: "application/json, text/event-stream", "Content-Type": "application/json",
  }, body: JSON.stringify({ jsonrpc: "2.0", method: "tools/list", id: 1 }) });
  verify(denied.status === 401 && denied.headers.get("www-authenticate")?.includes("resource_metadata="), "Private MCP endpoint was not protected.");
  console.log("Verified HTTPS, D1 health, OAuth discovery, and unauthenticated MCP rejection.");
  if (!token) {
    console.log("Authenticated checks require TASK_API_TOKEN or a connection from MCP Inspector.");
    return;
  }
  const headers = { Authorization: "Bearer " + token };
  const client = new Client({ name: "actloom-smoke", title: "Actloom deployment check", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(new URL(origin + "/mcp"), { requestInit: { headers } });
  const call = async (name, args) => {
    const result = await client.callTool({ name, arguments: args }, undefined, { timeout: 15000 });
    verify(!result.isError && result.structuredContent?.ok === true, "Tool call failed: " + name);
    return result.structuredContent.data;
  };
  try {
    await client.connect(transport, { timeout: 15000 });
    const { tools } = await client.listTools();
    verify(tools.some(tool => tool.name === "create_task"), "MCP did not discover the create_task tool.");
    await call("get_account_information", {});
    if (writeSmoke) {
      const { id } = await call("create_task", {
        task: { title: "Temporary Actloom deployment check" }, idempotencyKey: crypto.randomUUID(),
      });
      try {
        const stored = await get("/mcp/api/v1/tasks/" + id, { headers });
        verify(stored.ok && (await stored.json()).data.id === id, "REST did not retrieve the MCP task.");
        await call("complete_task", { task: { id } });
        verify((await call("get_task", { id })).status === "Completed", "Completed task was not persisted.");
      } finally {
        await call("delete_task", { task: { id }, confirm: true });
      }
    }
    console.log("Verified authenticated SDK initialization, discovery and tool invocation" +
      (writeSmoke ? ", including persistent MCP and REST writes." : "."));
  } finally {
    await client.close();
  }
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const url = process.argv.slice(2).find(value => !value.startsWith("--")) ?? process.env.TASK_SERVICE_URL;
  if (!url) {
    console.error("Usage: npm run verify:remote -- https://your-worker.workers.dev [--write-smoke]");
    process.exitCode = 1;
  } else {
    const writes = process.argv.includes("--write-smoke");
    if (writes && !process.env.TASK_API_TOKEN) {
      console.error("--write-smoke requires TASK_API_TOKEN.");
      process.exitCode = 1;
    } else await verifyRemote(url, process.env.TASK_API_TOKEN, writes).catch(error => {
      console.error(error.message);
      process.exitCode = 1;
    });
  }
}
