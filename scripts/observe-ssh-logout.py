"""Observe the dedicated acceptance account from a separate login on its test VM."""

import hashlib
import json
import os
from pathlib import Path
import pwd
import re
import sqlite3
import subprocess
import sys
import time

mode, account, run, task, segment = sys.argv[1:]
assert mode in ("before", "offline", "after") and account == "glintqa"
assert re.fullmatch(r"glint-[0-9a-f-]{36}", run)
entry = pwd.getpwnam(account)
assert entry.pw_uid >= 1000 and os.environ.get("SUDO_USER") not in (None, account)
root = Path(entry.pw_dir) / "tmp" / "glint-qa" / run
work = root / "logout-work"
assert root.resolve() == root and work.resolve() == work
service = root / "service" / "state"


def output(*args):
    return subprocess.check_output(args, text=True).strip()


def sessions():
    result = []
    for line in output(
        "loginctl", "list-sessions", "--no-legend", "--no-pager"
    ).splitlines():
        fields = line.split()
        if len(fields) > 2 and fields[2] == account:
            props = dict(
                x.split("=", 1)
                for x in output(
                    "loginctl",
                    "show-session",
                    fields[0],
                    "-p",
                    "Service",
                    "-p",
                    "State",
                    "-p",
                    "Class",
                    "-p",
                    "Remote",
                ).splitlines()
            )
            result.append(dict(id=fields[0], **props))
    return result


def ssh_workers():
    # PAM may retain an abandoned scope until a surviving job finishes. Count sshd's authenticated process separately.
    titles = output("ps", "-ww", "-U", account, "-o", "args=")
    return sum(
        bool(re.match(r"^sshd(?:-session)?: " + re.escape(account) + r"@", s.strip()))
        for s in titles.splitlines()
    )


def process_stamp(pid):
    data = Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()
    return {"pid": pid, "startTicks": data[19]}


def lineage(pid):
    procs = []
    while pid > 1 and len(procs) < 32:
        proc = Path(f"/proc/{pid}")
        data = (proc / "stat").read_text().rsplit(")", 1)[1].split()
        procs.append(
            {"name": Path(os.readlink(proc / "exe")).name, **process_stamp(pid)}
        )
        pid = int(data[1])
    return procs


def read_ledger():
    with sqlite3.connect(f"file:{service}/host.sqlite?mode=ro", uri=True) as db:
        status, vendor = db.execute(
            "SELECT status,vendorSessionId FROM segments WHERE id=? AND taskId=?",
            (segment, task),
        ).fetchone()
        count = db.execute(
            "SELECT COUNT(*) FROM events WHERE taskId=? AND segmentId=? AND type='delivery.dispatching'",
            (task, segment),
        ).fetchone()[0]
    return dict(status=status, vendorSessionId=vendor, dispatches=count)


def snapshot():
    rows = sessions()
    workers = ssh_workers()
    active = [
        s
        for s in rows
        if s["State"] in ("active", "online", "opening")
        and not s["Class"].startswith("manager")
    ]
    host = json.loads((service / "daemon.lock").read_text())
    return dict(
        atMs=time.time_ns() // 1000000,
        logins=len(active),
        sshWorkers=workers,
        sessions=rows,
        host=process_stamp(host["pid"]),
        instanceId=host["instanceId"],
        **read_ledger(),
    )


ready = work / "running.json"
if mode == "before":
    before = snapshot()
    assert before["logins"] == 1 and before["sshWorkers"] == 1, before
    before["ancestors"] = lineage(json.loads(ready.read_text())["pid"])
    assert any(p["name"] == "opencode" for p in before["ancestors"]), before[
        "ancestors"
    ]
    assert before["host"] in [
        {k: p[k] for k in ("pid", "startTicks")} for p in before["ancestors"]
    ]
    assert before["status"] == "working" and before["dispatches"] == 1
    before["linger"] = Path("/var/lib/systemd/linger", account).exists()
    before["killUserProcesses"] = output(
        "busctl",
        "get-property",
        "org.freedesktop.login1",
        "/org/freedesktop/login1",
        "org.freedesktop.login1.Manager",
        "KillUserProcesses",
    )
    before["os"] = next(
        v
        for v in Path("/etc/os-release").read_text().splitlines()
        if v.startswith("PRETTY_NAME=")
    )
    before["kernel"] = os.uname().release
    before["uid"] = entry.pw_uid
    before["observer"] = os.environ["SUDO_USER"]
    before["bootId"] = Path("/proc/sys/kernel/random/boot_id").read_text().strip()
    print(json.dumps(before))
elif mode == "after":
    after = snapshot()
    assert after["logins"] == after["sshWorkers"] == 1, after
    after["pamEvents"] = []
    logs = output(
        "journalctl",
        "-b",
        "--since=-15min",
        "-o",
        "json",
        "--no-pager",
        "SYSLOG_IDENTIFIER=sshd",
        "SYSLOG_IDENTIFIER=sshd-session",
    )
    for line in logs.splitlines():
        row = json.loads(line)
        match = re.match(
            r"pam_unix\(sshd:session\): session (opened|closed) for user "
            + re.escape(account)
            + r"(?:\(|$| )",
            row.get("MESSAGE", ""),
        )
        if match:
            after["pamEvents"].append(
                dict(atMs=int(row["__REALTIME_TIMESTAMP"]) // 1000, event=match[1])
            )
    print(json.dumps(after))
else:
    samples = []
    released = None
    deadline = time.monotonic() + 155
    while time.monotonic() < deadline:
        s = snapshot()
        if s["logins"] == s["sshWorkers"] == 0:
            samples.append(s)
        elif samples:
            raise RuntimeError("Dedicated account logged back in during observation")
        if (
            len(samples) >= 2
            and not released
            and samples[-1]["atMs"] - samples[0]["atMs"] >= 20000
        ):
            assert s["status"] == "working" and not (work / "summary.txt").exists()
            # The observer releases the waiting subprocess. The model subprocess alone opens the input and creates the result.
            released = time.time_ns() // 1000000
            with (work / "release").open("x") as flag:
                flag.write("continue\n")
        if released and s["status"] == "completed":
            data = (work / "summary.txt").read_bytes()
            assert (work / "summary.txt").stat().st_uid == entry.pw_uid
            assert (
                released
                <= (work / "summary.txt").stat().st_mtime_ns // 1000000
                <= s["atMs"]
            )
            assert all(
                x["host"] == s["host"]
                and x["instanceId"] == s["instanceId"]
                and x["dispatches"] == 1
                for x in samples
            )
            print(
                json.dumps(
                    dict(
                        samples=samples,
                        gateReleasedMs=released,
                        outputSha256=hashlib.sha256(data).hexdigest(),
                        outputMtimeMs=(work / "summary.txt").stat().st_mtime_ns
                        // 1000000,
                    )
                )
            )
            break
        time.sleep(1)
    else:
        raise RuntimeError(
            "Timed out waiting for zero logins and task completion, last snapshot "
            + str(s)
        )
