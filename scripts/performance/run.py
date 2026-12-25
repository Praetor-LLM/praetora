"""Disposable loopback performance lab. Requires a built repository, Docker and k6."""

import argparse
import http.client
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import socket
import statistics
import subprocess as sp
import tempfile
import time
from contextlib import ExitStack

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
TENANTS = ["alpha", "beta"]
PG = "pgvector/pgvector:pg16"
BASE = {"PATH": os.environ["PATH"], "HOME": os.environ["HOME"], "NO_PROXY": "*"}
PROFILES = {
    "idle": (2, 10, "invoke"),
    "baseline": (10, 30, "invoke"),
    "normal": (50, 30, "invoke"),
    "heavy": (100, 30, "invoke"),
    "stress": (250, 15, "invoke"),
    "spike": (500, 5, "invoke"),
    "stream": (50, 30, "stream"),
    "search": (6, 20, "search"),
    "soak": (10, 3600, "invoke"),
}


def docker(*args, data=None):
    return sp.check_output(["docker", *args], input=data, text=True).strip()


def port():
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        return sock.getsockname()[1]


def wait(check, seconds=90):
    for _ in range(seconds * 2):
        try:
            if check():
                return
        except (OSError, http.client.HTTPException):
            pass
        time.sleep(0.5)
    raise RuntimeError("service or job did not become ready")


def request(target, path, key="", customer="", body=None, stream=False, outage=False):
    conn = http.client.HTTPConnection("127.0.0.1", target, timeout=20)
    headers = {"Content-Type": "application/json"}
    if key:
        headers.update(
            {"Authorization": "Bearer " + key, "x-customer-tenant-id": customer}
        )
    try:
        start = time.perf_counter()
        conn.request(
            "POST" if body else "GET", path, json.dumps(body) if body else None, headers
        )
        r = conn.getresponse()
        if outage:
            if (
                r.status != 502
                or json.loads(r.read())["error"]["code"] != "ai_provider_transient"
            ):
                raise RuntimeError(
                    "unexpected response to simulated outage: " + str(r.status)
                )
            return
        if r.status >= 400:
            raise RuntimeError(
                f"{path} HTTP {r.status}: " + str(json.loads(r.read())["error"]["code"])
            )
        if stream:
            first = None
            for line in r:
                if line.startswith(b"event: delta") and first is None:
                    first = (time.perf_counter() - start) * 1000
                if line.startswith(b"event: done") and first is not None:
                    return first
            raise RuntimeError("incomplete stream")
        return json.loads(r.read())
    finally:
        conn.close()


def proxy(stack, container, pg, sql, env):
    # Only the TCP forwarder and the test database join both bridges.
    private = docker("network", "create", "--internal", "lite-" + secrets.token_hex(6))
    stack.callback(docker, "network", "rm", private)
    docker("network", "connect", "--alias", "db", private, pg)
    stack.callback(docker, "network", "disconnect", private, pg)
    target = port()
    relay = container(
        "-p",
        f"127.0.0.1:{target}:4000",
        "alpine/socat@sha256:87d88ff79bf42ca723fb360e9585c40e2923a2f4df9b9d148b127568ef6b99e7",
        "TCP-LISTEN:4000,fork,reuseaddr",
        "TCP:proxy:4000",
    )
    docker("network", "connect", private, relay)
    password = secrets.token_hex(16)
    sql(f"create user lite password '{password}';\ncreate database lite owner lite;")
    keys = {
        "LITELLM_" + k: "sk-" + secrets.token_hex(24)
        for k in ["MASTER_KEY", "SALT_KEY", "INFERENCE_API_KEY", "PROVISIONING_API_KEY"]
    }
    image = (
        (ROOT / "docker/litellm/Dockerfile")
        .read_text()
        .split("FROM ")[1]
        .splitlines()[0]
    )
    settings = dict(
        DATABASE_URL=f"postgresql://lite:{password}@db:5432/lite",
        STORE_MODEL_IN_DB="True",
        DISABLE_ADMIN_UI="True",
        LITELLM_LOCAL_MODEL_COST_MAP="True",
        OPENAI_API_BASE="http://127.0.0.1:4100/v1",
        OPENAI_BASE_URL="http://127.0.0.1:4100/v1",
        LITELLM_SALT_KEY=keys["LITELLM_SALT_KEY"],
        LITELLM_MASTER_KEY=keys["LITELLM_MASTER_KEY"],
    )
    cmd = [
        "docker",
        "run",
        "-d",
        "--network",
        private,
        "--log-driver",
        "none",
        "--network-alias",
        "proxy",
        "--entrypoint",
        "/bin/sh",
    ]
    for name in settings:
        cmd.extend(["-e", name])
    cmd.extend(
        [
            image,
            "-c",
            "while [ ! -e /tmp/ready ]; do sleep 1; done; python /tmp/upstream.py & exec /app/docker-entrypoint.sh --config /tmp/proxy.yaml --port 4000",
        ]
    )
    cid = sp.check_output(cmd, text=True, env={**os.environ, **settings}).strip()
    stack.callback(docker, "rm", "-fv", cid)
    for source, dest in [
        (HERE / "upstream.py", "upstream.py"),
        (ROOT / "docker/litellm/config.yaml", "proxy.yaml"),
    ]:
        docker(
            "exec", "-i", cid, "sh", "-c", f"cat > /tmp/{dest}", data=source.read_text()
        )
    docker("exec", cid, "touch", "/tmp/ready")
    url = f"http://127.0.0.1:{target}"
    sp.run(
        ["python3", str(ROOT / "docker/litellm/bootstrap-keys.py")],
        check=True,
        env=dict(BASE, **keys, LITELLM_BASE_URL=url),
    )
    env.update(
        LITELLM_BASE_URL=url,
        LITELLM_INFERENCE_API_KEY=keys["LITELLM_INFERENCE_API_KEY"],
        LITELLM_PROVISIONING_API_KEY=keys["LITELLM_PROVISIONING_API_KEY"],
    )


def lab(stack, folder, gateway):
    network = docker("network", "create", "bench-" + secrets.token_hex(6))
    stack.callback(docker, "network", "rm", network)

    def container(*args):
        cid = docker("run", "-d", "--network", network, *args)
        stack.callback(docker, "rm", "-fv", cid)
        return cid

    pgport = port()
    pg = container(
        "--network-alias",
        "db",
        "--publish",
        f"127.0.0.1:{pgport}:5432",
        "-e",
        "POSTGRES_DB=praetor",
        "-e",
        "POSTGRES_PASSWORD=" + secrets.token_hex(16),
        PG,
    )
    wait(
        lambda: (
            sp.run(
                [
                    "docker",
                    "exec",
                    pg,
                    "pg_isready",
                    "-h",
                    "127.0.0.1",
                    "-U",
                    "postgres",
                ],
                stdout=sp.DEVNULL,
            ).returncode
            == 0
        )
    )

    def sql(query):
        return docker(
            "exec",
            "-i",
            pg,
            "psql",
            "-XqAt",
            "-v",
            "ON_ERROR_STOP=1",
            "-U",
            "postgres",
            "-d",
            "praetor",
            data=query,
        )

    sql((ROOT / "docker/postgres/init-roles.sql").read_text())
    target = port()
    url = f":local-dev-only@127.0.0.1:{pgport}/praetor"
    samples = folder / "samples"
    env = dict(
        BASE,
        HOST="127.0.0.1",
        PORT=str(target),
        LOG_LEVEL="error",
        AI_GATEWAY=gateway,
        DATABASE_URL="postgres://praetor_app" + url,
        SAMPLES=str(samples),
    )
    sp.run(
        ["node", "dist/database/migrate.js"],
        check=True,
        env=dict(env, MIGRATION_DATABASE_URL="postgres://praetor_owner" + url),
    )
    sql("""INSERT INTO organizations(id) VALUES ('alpha'),('beta');
        INSERT INTO product_tenants(id,organization_id) VALUES ('a-app','alpha'),('b-app','beta');""")
    if gateway == "litellm":
        proxy(stack, container, pg, sql, env)
    keys = []
    for i, name in enumerate(TENANTS):
        product = "ab"[i] + "-app"

        def cli(*args):
            return sp.check_output(
                ["node", "dist/cli/admin.js", *args], text=True, env=env
            )

        cli("customer:create", product, name)
        output = cli(
            "key:issue",
            product,
            "--name",
            "probe",
            "--customers",
            name,
            "--expires-days",
            "1",
            "--scopes",
            "credentials:manage,ai:invoke,documents:write,documents:read,usage:read",
        )
        keys.append(
            next(line for line in output.splitlines() if line.startswith("prt_local_"))
        )
    for script in ["worker", "main"]:
        cmd = ["node"]
        if script == "main":
            cmd += ["--import", str(HERE / "monitor.mjs")]
        proc = sp.Popen(cmd + ["dist/" + script + ".js"], env=env, stdout=sp.DEVNULL)
        stack.callback(proc.wait)
        stack.callback(proc.terminate)
    wait(lambda: request(target, "/health/ready")["status"] == "ok")
    for i, name in enumerate(TENANTS):

        def call(path, body=None):
            return request(target, "/v1/" + path, keys[i], name, body)

        call(
            "credentials",
            {"provider": "openai", "apiKey": "sk-test-fake-" + name + "-0000"},
        )
        if gateway == "fake":
            doc = "returns-" + str(i)
            call(
                "retrieval/documents",
                {
                    "documentId": doc,
                    "version": "1",
                    "content": {
                        "type": "text",
                        "text": "Synthetic returns policy " + name,
                    },
                },
            )
            wait(lambda: call("retrieval/documents/" + doc)["status"] == "ready")
        body = {
            "capability": "text.generate",
            "input": {"messages": [{"role": "user", "content": "synthetic"}]},
        }
        result = call("ai/invoke", body)
        if gateway == "litellm" and result["output"]["text"] != "simulation-" + name:
            raise RuntimeError("unexpected provider response")
    if gateway == "litellm":
        failure = {
            "capability": "text.generate",
            "input": {"messages": [{"role": "user", "content": "synthetic-outage"}]},
        }
        request(target, "/v1/ai/invoke", keys[0], "alpha", failure, outage=True)
        print("Simulated outage mapped to 502 ai_provider_transient", flush=True)
    return sql, target, keys, samples, body


def benchmark(
    sql, target, keys, samples, label, vus, duration, op, pause, rate, gateway
):
    scenario = {"executor": "constant-vus", "vus": vus, "duration": f"{duration}s"}
    if rate:
        scenario = {
            "executor": "constant-arrival-rate",
            "rate": rate,
            "timeUnit": "1s",
            "preAllocatedVUs": vus,
            "duration": f"{duration}s",
        }
    env = dict(
        BASE,
        K6_NO_USAGE_REPORT="true",
        GATEWAY=gateway,
        PROFILE=json.dumps(scenario),
        OPERATION=op,
        ALPHA=keys[0],
        BETA=keys[1],
        LOCAL_PORT=str(target),
        PAUSE=str(pause),
    )

    def counts():
        return [
            int(x)
            for x in sql("""select count(*) from ai_requests
          where status='succeeded' group by product_tenant_id order by product_tenant_id""").splitlines()
        ]

    time.sleep(1)
    before = counts()
    start = time.time() * 1000
    active = []
    with tempfile.TemporaryFile() as out:
        proc = sp.Popen(
            ["k6", "run", "--quiet", "--no-color", str(HERE / "load.js")],
            env=env,
            stdout=out,
        )
        try:
            while proc.poll() is None:
                try:
                    proc.wait(timeout=3)
                except sp.TimeoutExpired:
                    active.append(
                        int(
                            sql(
                                "select count(*) from pg_stat_activity where usename='praetor_app' and state='active'"
                            )
                        )
                    )
        finally:
            if proc.poll() is None:
                proc.terminate()
                proc.wait()
        out.seek(0)
        summary = json.load(out)
    end = time.time() * 1000
    rows = [
        r
        for r in map(json.loads, samples.read_text().splitlines())
        if start <= r["time"] <= end
    ]
    if len(rows) > 1:
        elapsed = rows[-1]["time"] - rows[0]["time"]
        summary["api"] = dict(
            cpuCores=(sum(rows[-1]["cpu"].values()) - sum(rows[0]["cpu"].values()))
            / elapsed
            / 1000,
            peakMiB=max(r["rss"] for r in rows) / 1048576,
            heapMiB=[r["heapUsed"] / 1048576 for r in (rows[0], rows[-1])],
            loopP99Max=max(r["loopP99"] for r in rows),
            activeDbMax=max(active, default=None),
        )
        if len(rows) >= 60:
            summary["api"]["minuteSamples"] = [
                {
                    "elapsedSeconds": round((chunk[-1]["time"] - start) / 1000, 1),
                    "minHeapMiB": min(r["heapUsed"] for r in chunk) / 1048576,
                    "peakRssMiB": max(r["rss"] for r in chunk) / 1048576,
                }
                for offset in range(0, len(rows), 60)
                if (chunk := rows[offset : offset + 60])
            ]
    wanted = [summary.get(t + "_ok", {}).get("count", 0) for t in TENANTS]
    for _ in range(20):
        time.sleep(0.25)
        delta = [x - y for x, y in zip(counts(), before)]
        if delta == wanted:
            break
    summary.update(
        label=label,
        scenario=scenario,
        operation=op,
        pause=pause,
        ledger=delta,
        successes=wanted,
        exitCode=proc.returncode,
    )
    print(
        label,
        "ok",
        wanted,
        "ledger",
        delta,
        "invalid",
        summary["invalid"]["count"],
        flush=True,
    )
    return summary


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("gateway", choices=["fake", "litellm"])
    parser.add_argument("profiles", nargs="+", choices=list(PROFILES))
    parser.add_argument("--seconds", type=int)
    parser.add_argument("--vus", type=int)
    parser.add_argument("--rate", type=int, action="append")
    parser.add_argument("--pause", type=float, default=0)
    parser.add_argument("--output", type=Path, required=True)
    args = parser.parse_args()
    if not shutil.which("k6") or not (ROOT / "dist/main.js").exists():
        parser.error("install k6 and run pnpm build first")
    if args.gateway == "litellm" and "search" in args.profiles:
        parser.error("search requires fake embeddings")
    if args.seconds is not None and not 1 <= args.seconds <= 3600:
        parser.error("duration must be 1 to 3600 seconds")
    if args.vus is not None and not 2 <= args.vus <= 1000:
        parser.error("use 2 to 1000 VUs")
    if args.rate and any(not 1 <= rate <= 5000 for rate in args.rate):
        parser.error("rate must be 1 to 5000")
    if args.rate and args.pause:
        parser.error("use either --pause or --rate")
    if not 0 <= args.pause <= 10:
        parser.error("pause must be 0 to 10 seconds")
    args.output = args.output.absolute()
    os.chdir(ROOT)
    with (
        args.output.open("x") as out,
        tempfile.TemporaryDirectory() as tmp,
        ExitStack() as stack,
    ):
        sql, target, keys, samples, body = lab(stack, Path(tmp), args.gateway)
        ttft = [
            request(target, "/v1/ai/stream", keys[0], "alpha", body, True)
            for _ in range(10)
        ]
        print("first delta median ms", statistics.median(ttft), flush=True)
        print(
            json.dumps(dict(gateway=args.gateway, firstDeltaMs=ttft)),
            file=out,
            flush=True,
        )
        failed = False
        for label, rate in (
            (label, rate) for label in args.profiles for rate in (args.rate or [None])
        ):
            v, s, op = PROFILES[label]
            if label == "soak" and not rate and not args.pause:
                rate = 20
            result = benchmark(
                sql,
                target,
                keys,
                samples,
                label,
                args.vus or v,
                args.seconds or s,
                op,
                args.pause,
                rate,
                args.gateway,
            )
            print(json.dumps(result), file=out, flush=True)
            failed |= (
                result["exitCode"] != 0
                or not all(result["successes"])
                or result["invalid"]["count"] > 0
                or result["boundary_errors"]["count"] > 0
                or result["ledger"] != result["successes"]
                or result.get("dropped_iterations", {}).get("count", 0) > 0
            )
        if failed:
            raise SystemExit(1)


def terminate(signum, _frame):
    # Unwind the lab's ExitStack on runner shutdown.
    raise SystemExit(128 + signum)


if __name__ == "__main__":
    signal.signal(signal.SIGTERM, terminate)
    main()
