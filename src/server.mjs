import http from "node:http";
import https from "node:https";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";

const ALLOWED_HOSTS = new Set([
  "localhost",
  "127.0.0.1",
  ...(process.env.ALLOWED_HOSTS?.split(",").map(h => h.trim()) || [])
]);

function getValidatedHost(host) {
  if (!host) return "localhost";
  const hostname = host.split(":")[0].toLowerCase();
  if (ALLOWED_HOSTS.has(hostname)) {
    return host;
  }
  console.warn(`Rejected invalid Host header: ${host}`);
  return "localhost";
}

export function createServer(options = {}) {
  const config = loadConfig(options);

  const requestHandler = async (req, res) => {
    try {
      const url = new URL(req.url ?? "/", `http://${getValidatedHost(req.headers.host)}`);

      if (req.method === "GET" && url.pathname === "/health") {
        sendJson(res, 200, { ok: true, service: "lingzhu-session-gateway-adapter" });
        return;
      }

      if (req.method === "POST" && url.pathname === "/metis/agent/api/sse") {
        await handleLingzhuSse(req, res, config);
        return;
      }

      sendJson(res, 404, { error: "Not found" });
    } catch (error) {
      if (!res.headersSent) {
        sendJson(res, 500, { error: errorMessage(error) });
      } else {
        res.end();
      }
    }
  };

  if (config.tlsCertFile && config.tlsKeyFile) {
    return https.createServer(
      {
        cert: fs.readFileSync(config.tlsCertFile),
        key: fs.readFileSync(config.tlsKeyFile)
      },
      requestHandler
    );
  }

  return http.createServer(requestHandler);
}

async function handleLingzhuSse(req, res, config) {
  if (!isAuthorized(req.headers.authorization, config.lingzhuAgentAk)) {
    sendJson(res, 401, { error: "Unauthorized" });
    return;
  }

  const body = await readJsonBody(req);
  const messageId = requiredString(body.message_id, "message_id");
  const agentId = requiredString(body.agent_id, "agent_id");
  const userId = typeof body.user_id === "string" && body.user_id.trim() ? body.user_id.trim() : "default";

  prepareSse(res);

  try {
    const userText = extractUserText(body.message);
    if (!userText) {
      writeAnswer(res, { messageId, agentId, text: "暂不支持图片输入，请发送文字内容。", isFinish: false });
      writeDone(res, { messageId, agentId });
      return;
    }

    const currentSessionId = readSelectedSession(config, userId);
    const result = await postNaturalLanguage(config, {
      text: userText,
      currentSessionId: currentSessionId || undefined
    });
    
    const answer = extractAnswer(result);
    if (result.session?.id) {
      writeSelectedSession(config, userId, result.session.id);
    }
    
    writeAnswer(res, { messageId, agentId, text: answer, isFinish: false });
    writeDone(res, { messageId, agentId });
  } catch (error) {
    writeAnswer(res, { messageId, agentId, text: `处理失败：${errorMessage(error)}`, isFinish: false });
    writeDone(res, { messageId, agentId });
  }
}

function loadConfig(overrides) {
  return {
    host: overrides.host ?? process.env.HOST ?? "0.0.0.0",
    port: parsePositiveInt(overrides.port ?? process.env.PORT, 8788),
    tlsCertFile: overrides.tlsCertFile ?? process.env.TLS_CERT_FILE ?? "",
    tlsKeyFile: overrides.tlsKeyFile ?? process.env.TLS_KEY_FILE ?? "",
    lingzhuAgentAk: overrides.lingzhuAgentAk ?? process.env.LINGZHU_AGENT_AK ?? "",
    sessionGatewayUrl: trimTrailingSlash(overrides.sessionGatewayUrl ?? process.env.SESSION_GATEWAY_URL ?? ""),
    sessionGatewayToken: overrides.sessionGatewayToken ?? process.env.SESSION_GATEWAY_TOKEN ?? "",
    sessionStateFile: overrides.sessionStateFile ?? process.env.SESSION_STATE_FILE ?? path.resolve("data", "session-state.json")
  };
}

async function postNaturalLanguage(config, body) {
  return gatewayJson(config, "/api/nl", {
    method: "POST",
    body: JSON.stringify(body)
  });
}

function extractAnswer(result) {
  if (!result || typeof result !== "object") {
    return String(result ?? "");
  }
  
  if (typeof result.answer === "string") {
    return result.answer;
  }
  
  if (result.session?.name && result.command?.type === "switch") {
    return `已切换到会话 ${result.session.name}`;
  }
  
  if (result.session?.name && result.command?.type === "create") {
    return `已创建会话 ${result.session.name}`;
  }
  
  if (result.ok) {
    return "操作已完成。";
  }
  
  return JSON.stringify(result);
}

function readSelectedSession(config, userId) {
  const state = readState(config);
  return state.users?.[userId]?.selectedSession ?? "";
}

function writeSelectedSession(config, userId, sessionName) {
  const state = readState(config);
  state.users ??= {};
  state.users[userId] = { selectedSession: sessionName, updatedAt: new Date().toISOString() };
  writeState(config, state);
}

function readState(config) {
  try {
    return JSON.parse(fs.readFileSync(config.sessionStateFile, "utf8"));
  } catch {
    return { users: {} };
  }
}

function writeState(config, state) {
  const dir = path.dirname(config.sessionStateFile);

  // 创建目录，权限 0700（仅所有者可访问）
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  // 写入文件，权限 0600（仅所有者可读写）
  fs.writeFileSync(
    config.sessionStateFile,
    `${JSON.stringify(state, null, 2)}\n`,
    { mode: 0o600 }
  );
}

async function gatewayJson(config, gatewayPath, init = {}) {
  if (!config.sessionGatewayUrl) throw new Error("SESSION_GATEWAY_URL is required");
  if (!config.sessionGatewayToken) throw new Error("SESSION_GATEWAY_TOKEN is required");

  // 路径安全检查：防止路径遍历和注入
  const safePath = gatewayPath.startsWith("/") ? gatewayPath : `/${gatewayPath}`;
  if (/[;\r\n]/.test(safePath)) {
    throw new Error("Invalid path in request");
  }

  const response = await fetch(`${config.sessionGatewayUrl}${safePath}`, {
    ...init,
    headers: {
      accept: "application/json",
      authorization: `Bearer ${config.sessionGatewayToken}`,
      ...(init.body ? { "content-type": "application/json; charset=utf-8" } : {}),
      ...(init.headers ?? {})
    }
  });

  const text = await response.text();
  if (!response.ok) {
    throw new Error(`Session Gateway HTTP ${response.status}: ${text}`);
  }
  return text ? JSON.parse(text) : {};
}

function extractUserText(messages) {
  if (!Array.isArray(messages)) return "";
  const textMessages = messages
    .filter((message) => message?.role === "user" && message?.type === "text" && typeof message.text === "string")
    .map((message) => message.text.trim())
    .filter(Boolean);
  return textMessages.at(-1) ?? "";
}

function prepareSse(res) {
  res.writeHead(200, {
    "cache-control": "no-cache, no-transform",
    connection: "keep-alive",
    "content-type": "text/event-stream; charset=utf-8",
    "x-accel-buffering": "no"
  });
}

function writeAnswer(res, { messageId, agentId, text, isFinish }) {
  writeSse(res, "message", {
    role: "agent",
    type: "answer",
    answer_stream: text,
    message_id: messageId,
    agent_id: agentId,
    is_finish: isFinish
  });
}

function writeDone(res, { messageId, agentId }) {
  writeSse(res, "done", {
    role: "agent",
    type: "answer",
    answer_stream: "",
    message_id: messageId,
    agent_id: agentId,
    is_finish: true
  });
  res.end();
}

function writeSse(res, event, data) {
  res.write(`event:${event}\n`);
  res.write(`data:${JSON.stringify(data)}\n\n`);
}

async function readJsonBody(req) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw.trim()) throw new Error("request body is required");
  return JSON.parse(raw);
}

function requiredString(value, name) {
  if (typeof value !== "string" || !value.trim()) throw new Error(`${name} is required`);
  return value.trim();
}

function isAuthorized(header, token) {
  if (!token || !header) return false;

  const expected = `Bearer ${token}`;

  // 长度不匹配时仍执行比较（防止时序攻击）
  if (header.length !== expected.length) {
    // 执行虚假比较以保持恒定时间
    try {
      crypto.timingSafeEqual(
        Buffer.from(header),
        Buffer.from(expected)
      );
    } catch {
      // 忽略
    }
    return false;
  }

  try {
    return crypto.timingSafeEqual(
      Buffer.from(header),
      Buffer.from(expected)
    );
  } catch {
    return false;
  }
}

function sendJson(res, status, payload) {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(payload));
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value ?? "", 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function trimTrailingSlash(value) {
  return String(value).trim().replace(/\/+$/, "");
}

function errorMessage(error) {
  return error instanceof Error ? error.message : String(error);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const config = loadConfig({});
  const server = createServer(config);
  server.listen(config.port, config.host, () => {
    const scheme = config.tlsCertFile && config.tlsKeyFile ? "https" : "http";
    console.log(`Lingzhu adapter listening on ${scheme}://${config.host}:${config.port}`);
  });
}
