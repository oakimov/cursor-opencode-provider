"""The `gh` of the review publisher tests: GitHub's answers, from files in GH_STATE."""
import base64, hashlib, json, os, subprocess, sys, tempfile, time
from pathlib import Path
state = Path(os.environ["GH_STATE"])
args = sys.argv[1:]
if os.environ.get("GH_LEGACY_PAGES") == "1" and "--slurp" in args:
    sys.stderr.write("unknown flag: --slurp\n")
    raise SystemExit(1)
if args and args[0] == "api":
    args = args[1:]
method = "GET"
positional = []
index = 0
while index < len(args):
    item = args[index]
    if item == "--method":
        method = args[index + 1]
        index += 2
        continue
    if item in ("--input", "-H", "--header", "-f", "-F", "-X"):
        index += 2
        continue
    if item.startswith("-"):
        index += 1
        continue
    positional.append(item)
    index += 1
endpoint = positional[-1]

def b64decode(part):
    pad = "=" * ((4 - len(part) % 4) % 4)
    return base64.urlsafe_b64decode(part + pad)

def verify_jwt(token):
    parts = token.split(".")
    if len(parts) != 3:
        sys.stderr.write("HTTP 401\n")
        raise SystemExit(1)
    try:
        header = json.loads(b64decode(parts[0]))
        payload = json.loads(b64decode(parts[1]))
        signature = b64decode(parts[2])
    except Exception:
        sys.stderr.write("HTTP 401\n")
        raise SystemExit(1)
    if header.get("alg") != "RS256" or str(payload.get("iss")) != (state / "app-id").read_text(encoding="utf-8").strip():
        sys.stderr.write("HTTP 401\n")
        raise SystemExit(1)
    now = int(time.time())
    try:
        issued = int(payload.get("iat"))
        expires = int(payload.get("exp"))
    except (TypeError, ValueError):
        sys.stderr.write("HTTP 401\n")
        raise SystemExit(1)
    if issued < now - 180 or issued > now + 30 or expires <= now or expires > issued + 600:
        sys.stderr.write("HTTP 401\n")
        raise SystemExit(1)
    descriptor, name = tempfile.mkstemp(dir=state)
    try:
        os.write(descriptor, signature)
    finally:
        os.close(descriptor)
    try:
        checked = subprocess.run(
            ["openssl", "dgst", "-sha256", "-verify", str(state / "app.pub"), "-signature", name],
            input=(parts[0] + "." + parts[1]).encode(),
            capture_output=True,
        )
    finally:
        os.unlink(name)
    if checked.returncode != 0:
        sys.stderr.write("HTTP 401\n")
        raise SystemExit(1)
    (state / "jwt-iss").write_text(str(payload["iss"]), encoding="utf-8")

def note_key():
    leaked = bool(os.environ.get("REVIEW_APP_PRIVATE_KEY") or os.environ.get("REVIEW_APP_PRIVATE_KEY_FILE"))
    flag = state / "saw-app-key"
    if leaked or not flag.exists():
        flag.write_text("1" if leaked else "0", encoding="utf-8")

note_key()
with (state / "calls").open("a", encoding="utf-8") as handle:
    handle.write(method + " " + endpoint + "\n")
token = os.environ.get("GH_TOKEN", "")
with (state / "call-auth").open("a", encoding="utf-8") as handle:
    handle.write((hashlib.sha256(token.encode()).hexdigest() if token else "missing") + "\n")
if method == "GET":
    digest = hashlib.sha256(token.encode()).hexdigest() if token else "missing"
    with (state / "read-auth").open("a", encoding="utf-8") as handle:
        handle.write(digest + "\n")
if method == "GET" and endpoint == "user":
    # Installation tokens cannot read the authenticated user. Only a PAT can.
    if os.environ.get("GH_USER_FAIL") == "1" or not (token.startswith("ghp_") or token.startswith("github_pat_")):
        sys.stderr.write("HTTP 403 Resource not accessible by integration\n")
        raise SystemExit(1)
    json.dump({"id": int(os.environ.get("GH_USER_ID", "77")), "login": os.environ.get("GH_USER_LOGIN", "pat-reviewer")}, sys.stdout)
    raise SystemExit(0)
if method == "GET" and endpoint == "app":
    if os.environ.get("GH_APP_FAIL") == "1":
        sys.stderr.write("HTTP 401\n")
        raise SystemExit(1)
    verify_jwt(token)
    json.dump({"slug": os.environ.get("GH_APP_SLUG", "review-publisher")}, sys.stdout)
    raise SystemExit(0)
if endpoint == "graphql":
    request = json.load(sys.stdin)
    query = request["query"]
    variables = request["variables"]
    threads_path = state / "threads.json"
    threads = json.loads(threads_path.read_text()) if threads_path.exists() else []
    if "mutation ResolveThread" in query:
        pat = token.startswith("ghp_") or token.startswith("github_pat_")
        if token != "ghs_testinstallationtoken" and not pat:
            sys.stderr.write("HTTP 403\n")
            raise SystemExit(1)
        if pat:
            (state / "resolve-token-sha256").write_text(hashlib.sha256(token.encode()).hexdigest(), encoding="utf-8")
        with (state / "resolves").open("a") as handle:
            handle.write(variables["id"] + "\n")
        if os.environ.get("GH_RESOLVE_FORBIDDEN") == "1" or os.environ.get("GH_RESOLVE_FORBIDDEN_THREAD") == variables["id"]:
            sys.stderr.write("HTTP 403\n")
            raise SystemExit(1)
        if os.environ.get("GH_RESOLVE_INTEGRATION") == "1" or os.environ.get("GH_RESOLVE_INTEGRATION_THREAD") == variables["id"]:
            sys.stderr.write("Resource not accessible by integration\n")
            raise SystemExit(1)
        thread = next(item for item in threads if item["id"] == variables["id"])
        if os.environ.get("GH_RESOLVE_UNKNOWN") != "1" or os.environ.get("GH_RESOLVE_COMMIT") == "1":
            thread["isResolved"] = True
            threads_path.write_text(json.dumps(threads))
        if os.environ.get("GH_RESOLVE_UNKNOWN") == "1":
            sys.stderr.write("connection reset\n")
            raise SystemExit(1)
        receipt = {"id": thread["id"], "isResolved": thread["isResolved"]}
        if os.environ.get("GH_RESOLVE_WRONG_RECEIPT") == "1": receipt["id"] = "PRRT_other"
        if os.environ.get("GH_RESOLVE_NOT_APPLIED") == "1":
            thread["isResolved"] = False
            threads_path.write_text(json.dumps(threads))
        json.dump({"data": {"resolveReviewThread": {"thread": receipt}}}, sys.stdout)
        raise SystemExit(0)
    start = int(variables.get("cursor") or "0")
    size = int(os.environ.get("GH_THREAD_PAGE_SIZE", "100"))
    if "query ReviewThreads(" in query:
        selected = threads[start:start + size]
        connection = {"nodes": [{"id": item["id"]} for item in selected], "pageInfo": {"hasNextPage": start + size < len(threads), "endCursor": str(start + size)}}
        json.dump({"data": {"repository": {"pullRequest": {"reviewThreads": connection}}}}, sys.stdout)
    else:
        thread = next((item for item in threads if item["id"] == variables["id"]), None)
        if thread is not None:
            thread = dict(thread)
            comments = thread["comments"]
            thread["comments"] = {"nodes": comments[start:start + size], "pageInfo": {"hasNextPage": start + size < len(comments), "endCursor": str(start + size)}}
        json.dump({"data": {"node": thread}}, sys.stdout)
    raise SystemExit(0)
if endpoint.startswith("app/installations/") and endpoint.endswith("/access_tokens"):
    if os.environ.get("GH_MINT_FAIL") == "1":
        sys.stderr.write("HTTP 401 Bad credentials\n")
        raise SystemExit(1)
    verify_jwt(token)
    issued = "ghs_12345_synthetic.Header-with_dash.signature" if os.environ.get("GH_STATELESS") == "1" else "ghs_testinstallationtoken"
    if os.environ.get("GH_MINT_USER") == "1": issued = "ghp_notabot"
    request = json.load(sys.stdin) if "--input" in args else None
    (state / "mint-body").write_text(json.dumps(request))
    json.dump({"token": issued, "permissions": {"pull_requests": "read" if os.environ.get("GH_READ_ONLY") == "1" else "write"}}, sys.stdout)
    raise SystemExit(0)
if endpoint.endswith("/installation"):
    verify_jwt(token)
    json.dump({"id": 67890}, sys.stdout)
    raise SystemExit(0)
if (method == "POST" and endpoint.endswith(("/reviews", "/comments"))) or (method == "PUT" and "/reviews/" in endpoint) or (method == "PATCH" and "/pulls/comments/" in endpoint):
    expected = "ghs_12345_synthetic.Header-with_dash.signature" if os.environ.get("GH_STATELESS") == "1" else "ghs_testinstallationtoken"
    pat = token.startswith("ghp_") or token.startswith("github_pat_")
    if pat:
        leaked = sorted(
            key for key, value in os.environ.items()
            if key not in ("GH_TOKEN", "GITHUB_TOKEN") and (value.startswith("ghp_") or value.startswith("github_pat_"))
        )
        (state / "pat-env-keys").write_text("\n".join(leaked), encoding="utf-8")
        (state / "token-sha256").write_text(hashlib.sha256(token.encode()).hexdigest(), encoding="utf-8")
        (state / "review-auth").write_text("pat", encoding="utf-8")
    elif token != expected:
        sys.stderr.write("HTTP 403 Resource not accessible by integration\n")
        raise SystemExit(1)
    else:
        (state / "review-auth").write_text("app", encoding="utf-8")
reviews_path = state / "reviews.json"
comments_path = state / "comments.json"
reviews = json.loads(reviews_path.read_text(encoding="utf-8") or "[]")
comments = json.loads(comments_path.read_text(encoding="utf-8")) if comments_path.exists() else []
if (method == "POST" and endpoint.endswith("/comments")) or (method == "PATCH" and "/pulls/comments/" in endpoint):
    request = json.load(sys.stdin)
    with (state / "inline-writes").open("a") as handle:
        handle.write(json.dumps({"method": method, "endpoint": endpoint, "request": request}) + "\n")
    if os.environ.get("GH_INLINE_REJECT") == "1":
        sys.stderr.write("HTTP 403 Resource not accessible by integration\n")
        raise SystemExit(1)
    if method == "PATCH":
        assert set(request) == {"body"}
        identifier = int(endpoint.rsplit("/", 1)[1])
        existing = next(item for item in comments if item["id"] == identifier)
        comment = dict(existing, body=request["body"])
    else:
        assert set(request) == {"commit_id", "body", "path", "line", "side"}
        identifier = max([item["id"] for item in comments] + [1000]) + 1
        comment = dict(request, id=identifier, user={"id": 77}, pull_request_review_id=900,
          html_url="https://github.com/oakimov/cursor-opencode-provider/pull/156#discussion_r" + str(identifier))
    if os.environ.get("GH_INLINE_FAIL") != "1" or os.environ.get("GH_INLINE_COMMIT") == "1":
        if method == "PATCH": comments = [comment if item["id"] == identifier else item for item in comments]
        else: comments.append(comment)
        if os.environ.get("GH_INLINE_NO_APPLY") != "1":
            comments_path.write_text(json.dumps(comments))
            if method == "POST":
                reviews.append({"request": {}, "review": {"id": 1900 + identifier, "body": "", "state": "COMMENTED", "user": {"id": 77}, "commit_id": request["commit_id"],
                  "html_url": "https://github.com/oakimov/cursor-opencode-provider/pull/156#pullrequestreview-" + str(1900 + identifier)}})
                comment["pull_request_review_id"] = 1900 + identifier
                comments_path.write_text(json.dumps(comments))
                reviews_path.write_text(json.dumps(reviews))
            threads_path = state / "threads.json"
            threads = json.loads(threads_path.read_text()) if threads_path.exists() else []
            if method == "POST":
                threads.append({"id": "PRRT_inline" + str(identifier), "isResolved": False,
                  "pullRequest": {"number": 156, "repository": {"nameWithOwner": "oakimov/cursor-opencode-provider"}},
                  "comments": [{"id": "inline-" + str(identifier), "url": comment["html_url"], "body": comment["body"], "updatedAt": "2026-01-01T00:00:00Z"}]})
            else:
                for thread in threads:
                    for row in thread["comments"]:
                        if row["url"] == comment["html_url"]: row["body"] = comment["body"]
            threads_path.write_text(json.dumps(threads))
    if os.environ.get("GH_INLINE_FAIL") == "1":
        sys.stderr.write("connection reset\n")
        raise SystemExit(1)
    if os.environ.get("GH_INLINE_WRONG_TARGET") == "1": comment = dict(comment, line=99)
    after = os.environ.get("GH_AFTER_INLINE")
    if after == "head": (state / "head").write_text("c" * 40)
    if after == "deny": Path(os.environ["GH_APPROVAL_PATH"]).write_text(json.dumps({"decision":"deny"}))
    json.dump(comment, sys.stdout)
    raise SystemExit(0)
if "/reviews/" in endpoint and method in ("GET", "PUT"):
    review_id = int(endpoint.rsplit("/", 1)[1])
    entry = next((item for item in reviews if item["review"]["id"] == review_id), None)
    if entry is None:
        sys.stderr.write("HTTP 404\n")
        raise SystemExit(1)
    if method == "GET":
        if os.environ.get("GH_UPDATE_CHANGED") == "1":
            entry["review"]["body"] += "\nConcurrent edit"
            reviews_path.write_text(json.dumps(reviews))
        json.dump(entry["review"], sys.stdout)
        raise SystemExit(0)
    request = json.load(sys.stdin)
    assert set(request) == {"body"}
    with (state / "put-bodies").open("a") as handle:
        handle.write(json.dumps(request) + "\n")
    if os.environ.get("GH_UPDATE_REJECT") == "1":
        sys.stderr.write("HTTP 403 Resource not accessible by integration\n")
        raise SystemExit(1)
    changed = dict(entry["review"], body=request["body"])
    if os.environ.get("GH_UPDATE_FAIL") != "1" or os.environ.get("GH_UPDATE_COMMIT") == "1":
        if os.environ.get("GH_UPDATE_NO_APPLY") != "1":
            entry["review"] = changed
            reviews_path.write_text(json.dumps(reviews))
    if os.environ.get("GH_UPDATE_FAIL") == "1":
        sys.stderr.write("connection reset\n")
        raise SystemExit(1)
    if os.environ.get("GH_UPDATE_WRONG_ID") == "1": changed["id"] += 1
    after = os.environ.get("GH_AFTER_UPDATE")
    if after == "head": (state / "head").write_text("c" * 40)
    if after == "deny": Path(os.environ["GH_APPROVAL_PATH"]).write_text(json.dumps({"decision":"deny"}))
    json.dump(changed, sys.stdout)
    raise SystemExit(0)
if method == "POST":
    if os.environ.get("GH_FORBIDDEN") == "1":
        sys.stdin.read()
        sys.stderr.write("HTTP 403 Resource not accessible by integration " + token + "\n")
        raise SystemExit(1)
    if os.environ.get("GH_HOLD_POST") == "1":
        release = state / "release"
        while not release.exists():
            time.sleep(0.05)
    if os.environ.get("GH_SLOW_POST") == "1":
        time.sleep(0.4)
    if os.environ.get("GH_REJECT") == "1":
        sys.stdin.read()
        sys.stderr.write("HTTP 422 Validation Failed\n")
        raise SystemExit(1)
    payload = json.load(sys.stdin)
    with (state / "post-bodies").open("a", encoding="utf-8") as handle:
        handle.write(json.dumps(payload.get("body", "")) + "\n")
    review_id = len(reviews) + 1
    review_url = "https://github.com/oakimov/cursor-opencode-provider/pull/156#pullrequestreview-" + str(review_id)
    if os.environ.get("GH_WRONG_URL") == "1":
        review_url = "https://github.com/other/repo/pull/1#pullrequestreview-" + str(review_id)
    if os.environ.get("GH_ISSUE_COMMENT_URL") == "1":
        review_url = "https://github.com/oakimov/cursor-opencode-provider/pull/156#issuecomment-" + str(review_id)
    pat_actor = token.startswith("ghp_") or token.startswith("github_pat_")
    actor = {"id": int(os.environ.get("GH_USER_ID", "77")), "login": os.environ.get("GH_USER_LOGIN", "pat-reviewer")} if pat_actor else {"id": int(os.environ.get("GH_APP_USER_ID", "77")), "login": os.environ.get("GH_APP_SLUG", "review-publisher") + "[bot]"}
    review = {
        "id": review_id,
        "body": payload.get("body", ""),
        "html_url": review_url,
        "state": "COMMENTED", "user": actor, "commit_id": payload.get("commit_id"),
    }
    rows = [
        {
            "id": review_id * 10 + index,
            "pull_request_review_id": review_id,
            "html_url": "https://github.com/oakimov/cursor-opencode-provider/pull/156#discussion_r" + str(review_id) + str(index),
            "path": comment.get("path"),
            "line": comment.get("line"),
            "side": comment.get("side"),
            "body": comment.get("body"),
            "commit_id": payload.get("commit_id"), "user": {"id": 77},
        }
        for index, comment in enumerate(payload.get("comments") or [])
    ]
    if os.environ.get("GH_INITIAL_INLINE_FAULT") == "missing": rows = []
    if os.environ.get("GH_INITIAL_INLINE_FAULT") == "anchor": rows = [dict(row, line=99) for row in rows]
    inline_only = payload.get("body") == "" and bool(rows)
    if inline_only:
        with (state / "inline-writes").open("a") as handle:
            handle.write(json.dumps({"method": "POST", "endpoint": endpoint, "request": payload}) + "\n")
        if os.environ.get("GH_INLINE_REJECT") == "1":
            sys.stderr.write("HTTP 403 Resource not accessible by integration\n")
            raise SystemExit(1)
    if os.environ.get("GH_FAIL") == "1":
        if os.environ.get("GH_COMMIT") == "1":
            reviews.append({"request": payload, "review": review})
            reviews_path.write_text(json.dumps(reviews), encoding="utf-8")
            comments.extend(rows)
            comments_path.write_text(json.dumps(comments), encoding="utf-8")
        sys.stderr.write("boom\n")
        raise SystemExit(1)
    persist = not inline_only or os.environ.get("GH_INLINE_NO_APPLY") != "1"
    if inline_only and os.environ.get("GH_INLINE_FAIL") == "1" and os.environ.get("GH_INLINE_COMMIT") != "1":
        persist = False
    if persist:
        reviews.append({"request": payload, "review": review})
        comments.extend(rows)
        reviews_path.write_text(json.dumps(reviews), encoding="utf-8")
        comments_path.write_text(json.dumps(comments), encoding="utf-8")
        if inline_only:
            threads_path = state / "threads.json"
            threads = json.loads(threads_path.read_text()) if threads_path.exists() else []
            for row in rows:
                threads.append({"id": "PRRT_inline" + str(row["id"]), "isResolved": False,
                  "pullRequest": {"number": 156, "repository": {"nameWithOwner": "oakimov/cursor-opencode-provider"}},
                  "comments": [{"id": "inline-" + str(row["id"]), "url": row["html_url"], "body": row["body"], "updatedAt": "2026-01-01T00:00:00Z"}]})
            threads_path.write_text(json.dumps(threads))
    if inline_only and os.environ.get("GH_INLINE_FAIL") == "1":
        sys.stderr.write("connection reset\n")
        raise SystemExit(1)
    response = dict(review, body="changed") if inline_only and os.environ.get("GH_INLINE_WRONG_TARGET") == "1" else review
    inline_after = os.environ.get("GH_AFTER_INLINE") if inline_only else None
    if inline_after == "head": (state / "head").write_text("c" * 40)
    if inline_after == "deny": Path(os.environ["GH_APPROVAL_PATH"]).write_text(json.dumps({"decision":"deny"}))
    after = os.environ.get("GH_AFTER_REVIEW")
    if after == "reply":
        threads_path = state / "threads.json"
        threads = json.loads(threads_path.read_text())
        threads[0]["comments"].append({"id":"new-reply", "url":threads[0]["comments"][0]["url"] + "-reply", "body":"New evidence after approval", "updatedAt":"2026-01-02T00:00:00Z"})
        threads_path.write_text(json.dumps(threads))
    if after == "head": (state / "head").write_text("c" * 40)
    if after == "deny": Path(os.environ["GH_APPROVAL_PATH"]).write_text(json.dumps({"decision":"deny"}))
    if after == "replacement":
        approval_path = Path(os.environ["GH_APPROVAL_PATH"])
        approval_record = json.loads(approval_path.read_text())
        approval_record["generation"] += 1
        approval_path.write_text(json.dumps(approval_record))
    json.dump(response, sys.stdout)
    raise SystemExit(0)
def dump(page):
    if "--paginate" in args and os.environ.get("GH_LEGACY_PAGES") == "1":
        # gh emits adjacent JSON documents; a match may be on a later page.
        fault = os.environ.get("GH_PAGE_FAULT")
        if fault == "empty": return
        sys.stdout.write("[]\n")
        for item in page:
            json.dump([item], sys.stdout)
            sys.stdout.write("\n")
        if fault == "truncated": sys.stdout.write("[{\"id\":")
        if fault == "object": sys.stdout.write("{}")
        if fault == "scalar": sys.stdout.write("[1]")
        if fault == "failed":
            sys.stderr.write("later page failed\n")
            raise SystemExit(1)
        return
    json.dump([page] if "--slurp" in args else page, sys.stdout)
if endpoint.endswith("/comments"):
    dump(comments)
    raise SystemExit(0)
if endpoint.endswith("/reviews"):
    if os.environ.get("GH_HOLD_GET") == "1":
        release = state / "release"
        while not release.exists():
            time.sleep(0.05)
    dump([item["review"] for item in reviews])
    raise SystemExit(0)
if endpoint.endswith("/files"):
    if os.environ.get("GH_FILES_FAIL") == "1":
        sys.stderr.write("HTTP 502\n")
        raise SystemExit(1)
    files_path = state / "files.json"
    dump(json.loads(files_path.read_text(encoding="utf-8")) if files_path.exists() else [])
    raise SystemExit(0)
head = (state / "head").read_text(encoding="utf-8").strip()
base_path = state / "base"
base = base_path.read_text(encoding="utf-8").strip() if base_path.exists() else "a" * 40
if os.environ.get("GH_HOLD_HEAD") == "1":
    release = state / "release"
    while not release.exists():
        time.sleep(0.05)
import re
number_match = re.search(r"/pulls/(\d+)$", endpoint)
number = int(number_match.group(1)) if number_match else None
json.dump({"number": number, "head": {"sha": head}, "base": {"sha": base}}, sys.stdout)
