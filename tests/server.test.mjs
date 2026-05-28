import assert from "node:assert/strict";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import test from "node:test";
import { createServer } from "../src/server.mjs";

test("rejects missing Lingzhu authorization", async () => {
  const gateway = await startGateway();
  const adapter = await startAdapter({ sessionGatewayUrl: gateway.url });

  try {
    const response = await fetch(`${adapter.url}/metis/agent/api/sse`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(validLingzhuBody())
    });

    assert.equal(response.status, 401);
  } finally {
    await adapter.close();
    await gateway.close();
  }
});

test("returns readable message when no running gateway session exists", async () => {
  const gateway = await startGateway({ sessions: [] });
  const adapter = await startAdapter({ sessionGatewayUrl: gateway.url });

  try {
    const text = await postSse(adapter.url, validLingzhuBody());
    assert.match(text, /已发送/);
    assert.match(text, /event:done/);
  } finally {
    await adapter.close();
    await gateway.close();
  }
});

test("forwards user text to unified natural-language endpoint", async () => {
  const requests = [];
  const gateway = await startGateway({ requests });
  const adapter = await startAdapter({ sessionGatewayUrl: gateway.url });

  try {
    const text = await postSse(adapter.url, validLingzhuBody("检查项目状态"));
    assert.match(text, /已发送/);
    assert.match(text, /event:done/);
    const nl = requests.find((request) => request.path === "/api/nl");
    assert.equal(nl?.body?.text, "检查项目状态");
    assert.equal(nl?.body?.currentSessionId, "codex-main");
    assert.equal(requests.some((request) => /\/input$/.test(request.path)), false);
  } finally {
    await adapter.close();
    await gateway.close();
  }
});

test("updates current session from switch result and sends later input with selected session", async () => {
  const requests = [];
  const gateway = await startGateway({
    requests,
    sessions: [
      { name: "codex-main", kind: "codex", cwd: "/work/main", status: "running", updatedAt: "2026-05-23T00:00:00.000Z" },
      { name: "claude-ui", kind: "claude", cwd: "/work/ui", status: "running", updatedAt: "2026-05-22T00:00:00.000Z" }
    ],
    nlHandler: (body) => {
      if (body.text === "切换到 claude-ui") {
        return {
          command: { type: "switch", target: "claude-ui" },
          session: { name: "claude-ui", kind: "claude", cwd: "/work/ui", status: "running" },
          output: "Claude output"
        };
      }
      return { command: { type: "send", target: null, text: body.text }, ok: true };
    }
  });
  const adapter = await startAdapter({
    sessionGatewayUrl: gateway.url,
    sessionStateFile: path.join(os.tmpdir(), `lingzhu-state-${Date.now()}-${Math.random()}.json`)
  });

  try {
    const switchText = await postSse(adapter.url, validLingzhuBody("切换到 claude-ui"));
    assert.match(switchText, /会话 claude-ui 最近 50 行输出/);

    const answer = await postSse(adapter.url, validLingzhuBody("继续实现功能"));
    assert.match(answer, /已发送/);
    const nlCalls = requests.filter((request) => request.path === "/api/nl");
    assert.equal(nlCalls.at(-1)?.body?.currentSessionId, "claude-ui");
  } finally {
    await adapter.close();
    await gateway.close();
  }
});

test("lets backend handle homophones and formats output result", async () => {
  const requests = [];
  const gateway = await startGateway({
    requests,
    nlHandler: () => ({
      command: { type: "output", target: null, lines: 50, needsCurrentSession: true },
      session: { name: "codex-main", kind: "codex", cwd: "/work/app", status: "running" },
      output: "Old output"
    })
  });
  const adapter = await startAdapter({ sessionGatewayUrl: gateway.url });

  try {
    const text = await postSse(adapter.url, validLingzhuBody("查看绘画"));
    assert.match(text, /会话 codex-main 最近 50 行输出/);
    assert.match(text, /Old output/);
    const nl = requests.find((request) => request.path === "/api/nl");
    assert.equal(nl?.body?.text, "查看绘画");
  } finally {
    await adapter.close();
    await gateway.close();
  }
});

test("cleans Lingzhu formatting characters and wraps output every 50 characters", async () => {
  const longLine = "这".repeat(55);
  const gateway = await startGateway({
    nlHandler: () => ({
      command: { type: "output", target: null, lines: 50, needsCurrentSession: true },
      session: { name: "codex-main", kind: "codex", cwd: "/work/app", status: "running" },
      output: [
        "╰─────────────────────────────",
        `|   ${longLine}`,
        "|   第二行内容"
      ].join("\n")
    })
  });
  const adapter = await startAdapter({ sessionGatewayUrl: gateway.url });

  try {
    const text = await postSse(adapter.url, validLingzhuBody("查看输出"));
    const answer = parseSseAnswer(text);
    const outputLines = answer.split("\n").slice(1);

    assert.doesNotMatch(answer, /[╰─]/);
    assert.doesNotMatch(answer, /^\|/m);
    assert.equal(outputLines.at(0), Array.from(longLine).slice(0, 50).join(""));
    assert.equal(outputLines.at(1), Array.from(longLine).slice(50).join(""));
    assert.equal(outputLines.at(2), "第二行内容");
  } finally {
    await adapter.close();
    await gateway.close();
  }
});

test("does not strip send prefix locally before forwarding to backend", async () => {
  const requests = [];
  const gateway = await startGateway({ requests });
  const adapter = await startAdapter({ sessionGatewayUrl: gateway.url });

  try {
    const text = await postSse(adapter.url, validLingzhuBody("发送修改一下返回的列数"));
    assert.match(text, /已发送/);
    const nl = requests.find((request) => request.path === "/api/nl");
    assert.equal(nl?.body?.text, "发送修改一下返回的列数");
  } finally {
    await adapter.close();
    await gateway.close();
  }
});

function validLingzhuBody(text = "你好") {
  return {
    message_id: "msg-1",
    agent_id: "agent-1",
    user_id: "user-1",
    message: [{ role: "user", type: "text", text }]
  };
}

async function postSse(baseUrl, body) {
  const response = await fetch(`${baseUrl}/metis/agent/api/sse`, {
    method: "POST",
    headers: {
      authorization: "Bearer test-ak",
      "content-type": "application/json"
    },
    body: JSON.stringify(body)
  });
  assert.equal(response.status, 200);
  return response.text();
}

function parseSseAnswer(text) {
  const dataLine = text.split("\n").find((line) => line.startsWith("data:"));
  assert.ok(dataLine);
  return JSON.parse(dataLine.slice("data:".length)).answer_stream;
}

async function startAdapter(overrides = {}) {
  const server = createServer({
    lingzhuAgentAk: "test-ak",
    sessionGatewayToken: "gateway-token",
    sessionStateFile: path.join(os.tmpdir(), `lingzhu-state-${Date.now()}-${Math.random()}.json`),
    ...overrides
  });
  return listen(server);
}

async function startGateway(options = {}) {
  const requests = options.requests ?? [];
  const sessions = options.sessions ?? [
    { name: "codex-main", kind: "codex", cwd: "/work/app", status: "running", updatedAt: "2026-05-23T00:00:00.000Z" }
  ];
  const nlHandler = options.nlHandler ?? ((body) => ({ command: { type: "send", target: null, text: body.text }, ok: true }));

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const body = await readJson(req);
    requests.push({ method: req.method, path: url.pathname, body });

    if (req.headers.authorization !== "Bearer gateway-token") {
      json(res, 401, { error: "Unauthorized" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/sessions") {
      json(res, 200, { sessions });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/nl") {
      json(res, 200, nlHandler(body));
      return;
    }

    json(res, 404, { error: "not found" });
  });

  return listen(server);
}

function listen(server) {
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((done) => server.close(done))
      });
    });
  });
}

async function readJson(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  return raw ? JSON.parse(raw) : null;
}

function json(res, status, payload) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}
