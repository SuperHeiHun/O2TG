import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  CtxOpenCodePort,
  defaultServiceFile,
  isAlreadySettledError,
  isSessionBusyError,
  OpenCodeFormsClient,
  OpenCodeHttpError,
  type PluginCtxLike,
} from "../src/opencode.ts";

interface RecordedRequest {
  url: string;
  method: string;
  authorization: string | undefined;
  body: unknown;
}

function makeFormsClient(
  handler: (request: RecordedRequest, attempt: number) => Response | Promise<Response>,
  options: { url?: string; password?: string; serviceFile?: string } = {},
) {
  const requests: RecordedRequest[] = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const headers = (init?.headers ?? {}) as Record<string, string>;
    const request: RecordedRequest = {
      url: String(input),
      method: init?.method ?? "GET",
      authorization: headers.authorization,
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
    };
    requests.push(request);
    return handler(request, requests.length);
  }) as typeof fetch;
  const client = new OpenCodeFormsClient({ fetchImpl, ...options });
  return { client, requests };
}

function basic(password: string): string {
  return `Basic ${Buffer.from(`opencode:${password}`, "utf8").toString("base64")}`;
}

test("workspace agents exclude hidden and subagent modes; switch prefers SDK with HTTP fallback", async () => {
  const { client, requests } = makeFormsClient(() => Response.json({ data: [
    { id: "build", mode: "primary" }, { id: "plan", name: "Plan", mode: "all" },
    { id: "title", mode: "all", hidden: true }, { id: "explore", mode: "subagent" },
  ] }), { url: "http://localhost:1234", password: "pw" });
  const ctx: PluginCtxLike = { session: {
    get: async input => ({ id: input.sessionID }), interrupt: async () => undefined, prompt: async () => undefined,
  }, permission: { list: async () => [], reply: async () => undefined } };
  const port = new CtxOpenCodePort(ctx, client);
  assert.deepEqual(await port.listAgents("D:/my project"), [{ id: "build", name: "build" }, { id: "plan", name: "Plan" }]);
  const url = new URL(requests[0]!.url);
  assert.equal(url.pathname, "/api/agent");
  assert.equal(url.searchParams.get("location[directory]"), "D:/my project");
  await port.switchAgent("root", "plan");
  assert.equal(requests[1]!.method, "POST");
  assert.equal(new URL(requests[1]!.url).pathname, "/api/session/root/agent");
  assert.deepEqual(requests[1]!.body, { agent: "plan" });
  let call: unknown;
  ctx.session.switchAgent = async input => { call = input; };
  await port.switchAgent("root", "build");
  assert.deepEqual(call, { sessionID: "root", agent: "build" });
  assert.equal(requests.length, 2);
});

test("defaultServiceFile honours XDG_STATE_HOME", () => {
  const withXdg = defaultServiceFile({ XDG_STATE_HOME: "D:/state" } as NodeJS.ProcessEnv);
  assert.equal(withXdg, path.join("D:/state", "opencode", "service.json"));
  const fallback = defaultServiceFile({} as NodeJS.ProcessEnv);
  assert.equal(fallback, path.join(os.homedir(), ".local", "state", "opencode", "service.json"));
});

test("forms client discovers url/password from the service file and maps endpoints", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oc-svc-"));
  const serviceFile = path.join(dir, "service.json");
  writeFileSync(serviceFile, JSON.stringify({ url: "http://127.0.0.1:9999/", password: "pw1" }), "utf8");

  const { client, requests } = makeFormsClient(
    (request) => {
      if (request.url.endsWith("/api/session/active")) {
        return new Response(JSON.stringify({ data: { ses_a: { type: "running" }, ses_b: { type: "running" } } }), { status: 200 });
      }
      if (request.url.includes("/form") && request.method === "GET") {
        return new Response(JSON.stringify({ data: [{ id: "f1", sessionID: "ses_a", fields: [] }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ data: true }), { status: 200 });
    },
    { serviceFile },
  );

  assert.deepEqual(await client.listActiveSessionIDs(), ["ses_a", "ses_b"]);
  const forms = await client.listForms("ses_a");
  assert.equal(forms[0]!.id, "f1");
  await client.replyForm("ses_a", "f1", { choice: "x" });
  await client.cancelForm("ses_a", "f1", "user cancelled");

  assert.equal(requests[0]!.url, "http://127.0.0.1:9999/api/session/active");
  assert.equal(requests[0]!.authorization, basic("pw1"));
  assert.equal(requests[1]!.url, "http://127.0.0.1:9999/api/session/ses_a/form");
  assert.equal(requests[2]!.method, "POST");
  assert.equal(requests[2]!.url, "http://127.0.0.1:9999/api/session/ses_a/form/f1/reply");
  assert.deepEqual(requests[2]!.body, { answer: { choice: "x" } });
  assert.equal(requests[3]!.method, "DELETE");
  assert.equal(requests[3]!.url, "http://127.0.0.1:9999/api/session/ses_a/form/f1?message=user+cancelled");
});

test("forms client refreshes credentials from the service file once after 401", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "oc-svc-"));
  const serviceFile = path.join(dir, "service.json");
  writeFileSync(serviceFile, JSON.stringify({ url: "http://127.0.0.1:9999", password: "old" }), "utf8");

  const { client, requests } = makeFormsClient(
    (request) => {
      if (request.authorization === basic("new")) return new Response(JSON.stringify({ data: [] }), { status: 200 });
      // Simulate the service having restarted with a rotated password.
      writeFileSync(serviceFile, JSON.stringify({ url: "http://127.0.0.1:9999", password: "new" }), "utf8");
      return new Response(JSON.stringify({ error: "unauthorized" }), { status: 401 });
    },
    { serviceFile },
  );

  assert.deepEqual(await client.listForms("ses_x"), []);
  assert.equal(requests.length, 2);
  assert.equal(requests[0]!.authorization, basic("old"));
  assert.equal(requests[1]!.authorization, basic("new"));
});

test("forms client surfaces HTTP errors with status and message", async () => {
  const { client } = makeFormsClient(
    () => new Response(JSON.stringify({ error: { message: "session not found" } }), { status: 404 }),
    { url: "http://127.0.0.1:9999", password: "pw" },
  );
  await assert.rejects(client.listForms("missing"), (error: unknown) => {
    assert.ok(error instanceof OpenCodeHttpError);
    assert.equal(error.status, 404);
    assert.match(error.message, /session not found/);
    return true;
  });
  await assert.rejects(client.replyForm("missing", "f", {}), OpenCodeHttpError);
  await assert.rejects(client.cancelForm("missing", "f"), OpenCodeHttpError);
});

test("forms client reports a helpful error when no credentials are available", async () => {
  const { client, requests } = makeFormsClient(
    () => new Response("{}", { status: 200 }),
    { serviceFile: path.join(os.tmpdir(), "definitely-missing-service-file.json") },
  );
  await assert.rejects(client.listActiveSessionIDs(), (error: unknown) => {
    assert.ok(error instanceof OpenCodeHttpError);
    assert.equal(error.status, 0);
    assert.match(error.message, /opencodeUrl|service\.json/);
    return true;
  });
  assert.equal(requests.length, 0);
});

test("explicit url and password bypass the service file", async () => {
  const { client, requests } = makeFormsClient(() => new Response(JSON.stringify({ data: { ses_1: { type: "running" } } }), { status: 200 }), {
    url: "http://explicit:1234/",
    password: "explicit-pw",
    serviceFile: path.join(os.tmpdir(), "definitely-missing-service-file.json"),
  });
  assert.deepEqual(await client.listActiveSessionIDs(), ["ses_1"]);
  assert.equal(requests[0]!.url, "http://explicit:1234/api/session/active");
  assert.equal(requests[0]!.authorization, basic("explicit-pw"));
});

test("isAlreadySettledError recognises 404/409 and settled-form messages", () => {
  assert.equal(isAlreadySettledError(new OpenCodeHttpError("POST", "/x", 404, "gone")), true);
  assert.equal(isAlreadySettledError(new OpenCodeHttpError("POST", "/x", 409, "conflict")), true);
  assert.equal(isAlreadySettledError(new OpenCodeHttpError("POST", "/x", 500, "boom")), false);
  assert.equal(isAlreadySettledError({ status: 404 }), true);
  assert.equal(isAlreadySettledError({ data: { status: 409 } }), true);
  assert.equal(isAlreadySettledError(new Error("form already settled")), true);
  assert.equal(isAlreadySettledError(new Error("Form not found")), true);
  assert.equal(isAlreadySettledError(new Error("random failure")), false);
  assert.equal(isAlreadySettledError("nope"), false);
  assert.equal(isAlreadySettledError(undefined), false);
});

function makeFakeCtx() {
  const calls: Array<{ method: string; input: unknown }> = [];
  const ctx: PluginCtxLike = {
    location: { directory: "E:/repo" },
    session: {
      get: async (input) => {
        calls.push({ method: "session.get", input });
        if (input.sessionID === "missing") {
          const error = Object.assign(new Error("session not found"), { status: 404 });
          throw error;
        }
        return {
          id: input.sessionID,
          parentID: input.sessionID === "child" ? "root" : null,
          fork: input.sessionID === "fork" ? { sessionID: "root", boundary: { type: "before", messageID: "m1" } } : undefined,
          title: "Title",
          slug: "title",
          agent: "build",
          location: { directory: "E:/repo" },
          metadata: { foo: "bar" },
        };
      },
      prompt: async (input) => {
        calls.push({ method: "session.prompt", input });
        return { id: "inbox1" };
      },
      interrupt: async (input) => {
        calls.push({ method: "session.interrupt", input });
        return true;
      },
    },
    permission: {
      list: async (input) => {
        calls.push({ method: "permission.list", input });
        return [
          { id: "perm1", sessionID: input.sessionID, action: "bash", resources: ["rm -rf"] },
          { id: "perm2", sessionID: null, action: null, resources: null },
        ] as unknown as Awaited<ReturnType<PluginCtxLike["permission"]["list"]>>;
      },
      reply: async (input) => {
        calls.push({ method: "permission.reply", input });
      },
    },
  };
  return { ctx, calls };
}

test("CtxOpenCodePort maps session, permission and prompt calls", async () => {
  const { ctx, calls } = makeFakeCtx();
  const formsClient = new OpenCodeFormsClient({
    url: "http://127.0.0.1:1",
    password: "pw",
    fetchImpl: (async (input: RequestInfo | URL) => {
      if (String(input).endsWith("/form")) {
        return new Response(JSON.stringify({ data: [{ id: "f1", sessionID: "root", fields: [] }] }), { status: 200 });
      }
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }) as typeof fetch,
  });
  const port = new CtxOpenCodePort(ctx, formsClient);

  const root = await port.getSession("root");
  assert.deepEqual(root, {
    id: "root",
    title: "Title",
    slug: "title",
    agent: "build",
    location: { directory: "E:/repo" },
    metadata: { foo: "bar" },
  });
  const child = await port.getSession("child");
  assert.equal(child?.parentID, "root");
  const fork = await port.getSession("fork");
  assert.deepEqual(fork?.fork, { sessionID: "root", boundary: { type: "before", messageID: "m1" } });
  assert.equal(await port.getSession("missing"), undefined);

  const permissions = await port.listPermissions("root");
  assert.equal(permissions.length, 2);
  assert.deepEqual(permissions[0], { id: "perm1", sessionID: "root", action: "bash", resources: ["rm -rf"] });
  assert.deepEqual(permissions[1], { id: "perm2" });
  await port.replyPermission("root", "perm1", "reject");

  await port.interrupt("root");
  const files = [{ uri: "data:image/jpeg;base64,/9j/", name: "telegram.jpeg" }];
  await port.prompt({
    files,
    sessionID: "root",
    id: "msg_tg_1",
    text: "hello",
    delivery: "steer",
    metadata: { source: "telegram", chatId: -100, ok: true, nested: { drop: 1 }, list: [1], undef: undefined },
  });

  const interruptCall = calls.find((c) => c.method === "session.interrupt");
  assert.deepEqual(interruptCall?.input, { sessionID: "root", resume: false });
  const promptCall = calls.find((c) => c.method === "session.prompt");
  assert.deepEqual(promptCall?.input, {
    files,
    sessionID: "root",
    id: "msg_tg_1",
    text: "hello",
    delivery: "steer",
    metadata: { source: "telegram", chatId: -100, ok: true },
  });
  const replyCall = calls.find((c) => c.method === "permission.reply");
  assert.deepEqual(replyCall?.input, { sessionID: "root", requestID: "perm1", decision: "reject" });

  assert.equal((await port.listForms("root")).length, 1);
  // 404 on listForms is treated as "no pending forms"; other calls still throw.
  const notFoundPort = new CtxOpenCodePort(ctx, new OpenCodeFormsClient({ url: "http://127.0.0.1:1", password: "pw", fetchImpl: (async () => new Response("{}", { status: 404 })) as typeof fetch }));
  assert.deepEqual(await notFoundPort.listForms("root"), []);
  await assert.rejects(notFoundPort.replyForm("root", "f1", {}), OpenCodeHttpError);
});

test("isSessionBusyError recognises 409 responses and SessionBusy errors", () => {
  assert.equal(isSessionBusyError(new OpenCodeHttpError("POST", "/x", 409, "busy")), true);
  assert.equal(isSessionBusyError(new OpenCodeHttpError("POST", "/x", 500, "boom")), false);
  assert.equal(isSessionBusyError({ status: 409 }), true);
  assert.equal(isSessionBusyError({ statusCode: 409 }), true);
  assert.equal(isSessionBusyError({ data: { status: 409 } }), true);
  assert.equal(isSessionBusyError({ _tag: "SessionBusyError" }), true);
  assert.equal(isSessionBusyError(new Error("Session is busy")), true);
  assert.equal(isSessionBusyError(new Error("session is still running")), true);
  assert.equal(isSessionBusyError(new Error("random failure")), false);
  assert.equal(isSessionBusyError(undefined), false);
  assert.equal(isSessionBusyError("409"), false);
});

test("forms client maps model, context, switchModel and revert endpoints", async () => {
  const { client, requests } = makeFormsClient(
    (request) => {
      if (request.url.endsWith("/api/model") && request.method === "GET") {
        return new Response(
          JSON.stringify({
            location: { directory: "E:/repo" },
            data: [
              { id: "m1", modelID: "m1", providerID: "p1", name: "Model One", enabled: true, variants: [] },
              { id: "m2", providerID: "p2", enabled: false },
              "garbage",
            ],
          }),
          { status: 200 },
        );
      }
      if (request.url.endsWith("/api/session/ses_a/context")) {
        return new Response(
          JSON.stringify({
            data: [
              { id: "msg_1", type: "user", text: "hello", time: { created: 5 }, metadata: { source: "telegram" } },
              { type: "assistant", text: "world" },
              { id: "bad" },
            ],
          }),
          { status: 200 },
        );
      }
      if (request.url.endsWith("/api/session/ses_a/model") && request.method === "POST") {
        return new Response(null, { status: 204 });
      }
      if (request.url.endsWith("/api/session/ses_a/revert/stage") && request.method === "POST") {
        return new Response(
          JSON.stringify({
            data: {
              messageID: "msg_1",
              partID: "part_1",
              snapshot: "snap_1",
              files: [{ file: "a.ts", patch: "@@", additions: 1, deletions: 0, status: "modified" }, "b.ts", { path: "c.ts" }],
            },
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    },
    { url: "http://127.0.0.1:9999", password: "pw" },
  );

  const models = await client.listModels();
  assert.deepEqual(models, [
    { id: "m1", providerID: "p1", modelID: "m1", name: "Model One", enabled: true },
    { id: "m2", providerID: "p2", enabled: false },
  ]);
  assert.equal(requests[0]!.url, "http://127.0.0.1:9999/api/model");

  const messages = await client.context("ses_a");
  assert.deepEqual(messages, [
    { id: "msg_1", type: "user", text: "hello", time: { created: 5 }, metadata: { source: "telegram" } },
    { type: "assistant", text: "world" },
  ]);
  assert.equal(requests[1]!.url, "http://127.0.0.1:9999/api/session/ses_a/context");

  await client.switchModel("ses_a", { id: "z-ai/glm-5.3-flash", providerID: "nvidia", variant: "high" });
  assert.equal(requests[2]!.method, "POST");
  assert.equal(requests[2]!.url, "http://127.0.0.1:9999/api/session/ses_a/model");
  assert.deepEqual(requests[2]!.body, { model: { id: "z-ai/glm-5.3-flash", providerID: "nvidia", variant: "high" } });

  const revert = await client.stageRevert("ses_a", "msg_1", { files: true });
  assert.equal(requests[3]!.method, "POST");
  assert.equal(requests[3]!.url, "http://127.0.0.1:9999/api/session/ses_a/revert/stage");
  assert.deepEqual(requests[3]!.body, { messageID: "msg_1", files: true });
  assert.deepEqual(revert, {
    messageID: "msg_1",
    partID: "part_1",
    snapshot: "snap_1",
    files: [{ file: "a.ts", status: "modified" }, { file: "b.ts" }, { file: "c.ts" }],
  });

  await client.switchModel("ses_a", { id: "m1", providerID: "p1" });
  assert.deepEqual(requests[4]!.body, { model: { id: "m1", providerID: "p1" } });
  // A 404 for context surfaces as an OpenCodeHttpError from the raw client.
  await assert.rejects(client.context("missing"), (error: unknown) => error instanceof OpenCodeHttpError && error.status === 404);
});

test("CtxOpenCodePort uses optional ctx model/context methods and falls back to HTTP", async () => {
  const ctxCalls: Array<{ method: string; input: unknown }> = [];
  const ctx: PluginCtxLike = {
    session: {
      get: async (input) => ({
        id: input.sessionID,
        model: { id: "m1", providerID: "p1", variant: "high" },
      }),
      prompt: async () => undefined,
      interrupt: async () => undefined,
      compact: async (input) => {
        ctxCalls.push({ method: "session.compact", input });
      },
      switchModel: async (input) => {
        ctxCalls.push({ method: "session.switchModel", input });
      },
      context: async (input) => {
        ctxCalls.push({ method: "session.context", input });
        return { data: [{ id: "msg_1", type: "user", text: "hi" }] };
      },
    },
    permission: {
      list: async () => [],
      reply: async () => undefined,
    },
  };
  const httpRequests: RecordedRequest[] = [];
  const formsClient = new OpenCodeFormsClient({
    url: "http://127.0.0.1:1",
    password: "pw",
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      httpRequests.push({ url: String(input), method: init?.method ?? "GET", authorization: undefined, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    }) as typeof fetch,
  });
  const port = new CtxOpenCodePort(ctx, formsClient);

  assert.deepEqual((await port.getSession("root"))?.model, { id: "m1", providerID: "p1", variant: "high" });
  await port.switchModel("root", { id: "m2", providerID: "p2" });
  assert.deepEqual(ctxCalls[0], { method: "session.switchModel", input: { sessionID: "root", model: { id: "m2", providerID: "p2" } } });
  assert.deepEqual(await port.context("root"), [{ id: "msg_1", type: "user", text: "hi" }]);
  assert.deepEqual(ctxCalls[1], { method: "session.context", input: { sessionID: "root" } });
  await port.compact("root");
  assert.deepEqual(ctxCalls[2], { method: "session.compact", input: { sessionID: "root", delivery: "steer" } });
  assert.equal(httpRequests.length, 0);

  // Without the optional ctx methods the port falls back to the raw HTTP client.
  const { ctx: bareCtx } = makeFakeCtx();
  const fallbackRequests: RecordedRequest[] = [];
  const fallbackClient = new OpenCodeFormsClient({
    url: "http://127.0.0.1:1",
    password: "pw",
    fetchImpl: (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      fallbackRequests.push({ url, method: init?.method ?? "GET", authorization: undefined, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      if (url.endsWith("/api/model")) {
        return new Response(JSON.stringify({ data: [{ id: "m1", providerID: "p1", name: "One", enabled: true }] }), { status: 200 });
      }
      if (url.endsWith("/api/session/root/context")) {
        return new Response(JSON.stringify({ data: [{ id: "msg_1", type: "user", text: "from http" }] }), { status: 200 });
      }
      if (url.endsWith("/api/session/missing/context")) {
        return new Response(JSON.stringify({ error: "session not found" }), { status: 404 });
      }
      if (url.endsWith("/api/session/root/revert/stage")) {
        return new Response(JSON.stringify({ data: { messageID: "msg_1", files: [] } }), { status: 200 });
      }
      return new Response(null, { status: 204 });
    }) as typeof fetch,
  });
  const fallbackPort = new CtxOpenCodePort(bareCtx, fallbackClient);
  await fallbackPort.switchModel("root", { id: "m1", providerID: "p1" });
  assert.equal(fallbackRequests[0]!.method, "POST");
  assert.equal(fallbackRequests[0]!.url, "http://127.0.0.1:1/api/session/root/model");
  assert.deepEqual(fallbackRequests[0]!.body, { model: { id: "m1", providerID: "p1" } });
  assert.deepEqual(await fallbackPort.listModels(), [{ id: "m1", providerID: "p1", name: "One", enabled: true }]);
  assert.deepEqual(await fallbackPort.context("root"), [{ id: "msg_1", type: "user", text: "from http" }]);
  assert.deepEqual(await fallbackPort.context("missing"), []);
  assert.deepEqual(await fallbackPort.stageRevert("root", "msg_1", { files: true }), { messageID: "msg_1" });
  assert.deepEqual(fallbackRequests[4]!.body, { messageID: "msg_1", files: true });
  await fallbackPort.compact("root");
  assert.equal(fallbackRequests[5]!.url, "http://127.0.0.1:1/api/session/root/compact");
  assert.deepEqual(fallbackRequests[5]!.body, { delivery: "steer" });
});
