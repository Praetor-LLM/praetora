"""Loopback-only OpenAI chat simulator inside the isolated LiteLLM container."""

import json
import os
import time
import uuid
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


class Chat(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"

    def log_message(self, *args):
        pass

    def do_POST(self):
        key = self.headers.get("Authorization")
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        tenant = next(
            (t for t in ["alpha", "beta"] if key == f"Bearer sk-test-fake-{t}-0000"),
            None,
        )
        if not tenant or not self.path.endswith("/chat/completions"):
            self.send_error(403)
            return
        time.sleep(float(os.environ.get("DELAY_MS", "25")) / 1000)
        if payload["messages"][-1]["content"] == "synthetic-outage":
            return self.respond(
                503,
                {
                    "error": {
                        "message": "simulated outage",
                        "type": "server_error",
                        "code": "server_error",
                    }
                },
            )
        answer = "simulation-" + tenant
        usage = dict(prompt_tokens=8, completion_tokens=3, total_tokens=11)
        meta = dict(
            id="chatcmpl-" + uuid.uuid4().hex,
            created=int(time.time()),
            model=payload["model"],
        )
        if not payload.get("stream"):
            return self.respond(
                200,
                dict(
                    meta,
                    object="chat.completion",
                    usage=usage,
                    choices=[
                        dict(
                            index=0,
                            finish_reason="stop",
                            message=dict(role="assistant", content=answer),
                        )
                    ],
                ),
            )
        self.send_response(200)
        self.send_header("Content-Type", "text/event-stream")
        self.send_header("Connection", "close")
        self.end_headers()
        self.close_connection = True
        for text in ["simulation-", tenant, None]:
            part = dict(
                meta,
                object="chat.completion.chunk",
                choices=[
                    dict(
                        index=0,
                        delta=dict(content=text) if text else {},
                        finish_reason=None if text else "stop",
                    )
                ],
            )
            self.wfile.write(("data: " + json.dumps(part) + "\n\n").encode())
            self.wfile.flush()
            time.sleep(0.02)
        last = dict(meta, object="chat.completion.chunk", choices=[], usage=usage)
        self.wfile.write(
            ("data: " + json.dumps(last) + "\n\ndata: [DONE]\n\n").encode()
        )

    def respond(self, code, data):
        raw = json.dumps(data).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)


ThreadingHTTPServer.request_queue_size = 256
ThreadingHTTPServer(("127.0.0.1", 4100), Chat).serve_forever()
