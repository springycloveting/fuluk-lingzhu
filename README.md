# Lingzhu Session Gateway Adapter

This service exposes Rokid Lingzhu's custom-agent SSE protocol and forwards user text to Session Gateway's unified `/api/nl` natural-language endpoint.

## Dependencies

This adapter requires **[fuluk-gateway](https://github.com/springycloveting/fuluk-gateway)** (Session Gateway) as its backend service.

### Architecture

```
Rokid Lingzhu (若琪灵珠) → lingzhu-adapter → fuluk-gateway (Session Gateway) → AI Sessions
```

The adapter translates Lingzhu's SSE protocol to Session Gateway's REST API, enabling voice/text control of multiple AI coding sessions.

## Run

```bash
cd lingzhu-adapter
cp .env.example .env
```

Set:

```bash
HOST=0.0.0.0
PORT=8788
TLS_CERT_FILE=
TLS_KEY_FILE=
LINGZHU_AGENT_AK=<same AK configured in Lingzhu>
SESSION_GATEWAY_URL=http://<home-pc-tailscale-ip>:8787
SESSION_GATEWAY_TOKEN=<Session Gateway token>
SESSION_STATE_FILE=./data/session-state.json
```

Start:

```bash
npm start
```

The Lingzhu SSE URL is:

```text
https://<your-domain>/metis/agent/api/sse
```

Put your reverse proxy in front of this service and keep the proxy timeout long enough for a 20 second response wait.

If you do not use a reverse proxy, set `TLS_CERT_FILE` and `TLS_KEY_FILE` and expose the adapter port directly as HTTPS.

## systemd

An example unit is available at `deploy/lingzhu-adapter.service.example`.

Typical cloud layout:

```bash
sudo mkdir -p /opt/glass-to-ai /etc/lingzhu-adapter
sudo cp -r lingzhu-adapter /opt/glass-to-ai/
sudo cp /opt/glass-to-ai/lingzhu-adapter/.env.example /etc/lingzhu-adapter/lingzhu-adapter.env
sudo editor /etc/lingzhu-adapter/lingzhu-adapter.env
sudo cp /opt/glass-to-ai/lingzhu-adapter/deploy/lingzhu-adapter.service.example /etc/systemd/system/lingzhu-adapter.service
sudo systemctl daemon-reload
sudo systemctl enable --now lingzhu-adapter
```

## Session Gateway Backend

This adapter requires [fuluk-gateway (Session Gateway)](https://github.com/springycloveting/fuluk-gateway) running as the backend.

On the Session Gateway host, start the service:

```bash
git clone https://github.com/springycloveting/fuluk-gateway.git
cd fuluk-gateway
HOST=0.0.0.0 PORT=8787 SESSION_GATEWAY_TOKEN=your-token npm start
```

Configure the adapter's `.env` to point to the Session Gateway:

```bash
SESSION_GATEWAY_URL=http://your-gateway-host:8787
SESSION_GATEWAY_TOKEN=your-token
```

**Security Note:** Restrict access to the Session Gateway with firewall rules if the host has public interfaces.

## Test

```bash
npm run check
npm test
```

Manual SSE request:

```bash
curl -N http://127.0.0.1:8788/metis/agent/api/sse \
  -H "Authorization: Bearer $LINGZHU_AGENT_AK" \
  -H "Content-Type: application/json" \
  -d '{
    "message_id": "1021",
    "agent_id": "session-gateway",
    "user_id": "user-1",
    "message": [
      {"role": "user", "type": "text", "text": "查看当前项目状态"}
    ]
  }'
```

## Behavior

- Calls `POST /api/nl` for every text request.
- Sends the current user's selected `currentSessionId` with each `/api/nl` request.
- Selects the first `running` session returned by `GET /api/sessions` only when the user has no saved current session.
- Remembers a selected session per Lingzhu `user_id`.
- Updates the saved current session when `/api/nl` returns a `session` for `switch`, `create`, `restart`, or `output`.
- Returns one `event:message` and one `event:done` to Lingzhu.
- Image input is not supported in this first version.

Session Gateway `/api/nl` handles command parsing, including:

- `查询会话列表` / `列出会话`
- `当前会话`
- `查看会话` / `查看绘画`
- `切换到 <会话名>`
- `使用 <会话名> 会话`
- `自动会话` or `使用最新会话`
- `发送 <要交给当前会话的内容>`

The adapter does not duplicate command parsing rules. Homophones such as `查看绘画` and send-prefix stripping are handled by Session Gateway.
