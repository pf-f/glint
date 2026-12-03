"""Time public native catalog discovery, without sending a prompt or reading account files."""
import argparse
import ctypes
import ctypes.util
import platform
import json
import os
import pathlib
import queue
import re
import shutil
import signal
import subprocess
import tempfile
import threading
import time

parser = argparse.ArgumentParser()
parser.add_argument("--out", required=True)
parser.add_argument("--budget", type=float, default=85)
parser.add_argument("--cli-mode", choices=["positional","standalone","default"],default="positional")
parser.add_argument("--cli-only",action="store_true")
args = parser.parse_args()
out = pathlib.Path(args.out)
binary = shutil.which("opencode")
assert binary
report = {"binary": binary, "cpuCount": os.cpu_count(), "loadStart": os.getloadavg(), "modelTurns": 0, "nativeStderrSaved": False, "startedUnix": time.time()}
def cpu_ticks():
    if platform.system() != "Darwin": return None
    lib=ctypes.CDLL(ctypes.util.find_library("System"))
    ticks=(ctypes.c_uint * 4)()
    count=ctypes.c_uint(4)
    return list(ticks) if lib.host_statistics(lib.mach_host_self(),3,ctypes.byref(ticks),ctypes.byref(count)) == 0 and count.value==4 else None
initial_cpu=cpu_ticks()
def save():
    now=cpu_ticks()
    if now and initial_cpu:
        delta=[(a-b) % (2**32) for a,b in zip(now,initial_cpu)]
        if sum(delta): report["averageCpuIdlePercent"]=round(100*delta[2]/sum(delta),2)
    out.write_text(json.dumps(report, indent=2) + "\n")
def elapsed(start):
    return round(1000 * (time.monotonic() - start))
def environment(root):
    root.mkdir(mode=0o700)
    allowed = "PATH LANG LC_ALL TMPDIR TEMP TMP SSL_CERT_FILE SSL_CERT_DIR HTTPS_PROXY HTTP_PROXY https_proxy http_proxy NO_PROXY no_proxy".split()
    env = {key: os.environ[key] for key in allowed if key in os.environ}
    env["HOME"] = str(root)
    for key in "XDG_DATA_HOME XDG_STATE_HOME XDG_CONFIG_HOME XDG_CACHE_HOME OPENCODE_CONFIG_DIR".split():
        dest = root / key.lower()
        dest.mkdir(mode=0o700)
        env[key] = str(dest)
    env.update(OPENCODE_DISABLE_AUTOUPDATE="true", OPENCODE_DISABLE_PROJECT_CONFIG="true", OPENCODE_DISABLE_EXTERNAL_SKILLS="true", OPENCODE_CONFIG_CONTENT=json.dumps({"enabled_providers":["opencode"],"permission":{"*":"ask","task":"deny","websearch":"deny","generate_image":"deny"},"share":"disabled","plugin":[]}))
    return env
def stop(proc):
    if proc.poll() is not None:
        return
    os.killpg(proc.pid, signal.SIGTERM)
    try: proc.wait(timeout=3)
    except subprocess.TimeoutExpired:
        os.killpg(proc.pid, signal.SIGKILL)
        proc.wait(timeout=5)
def opts(r):
    ids = {x.get("modelId") for x in r.get("models",{}).get("availableModels",[])}
    for picker in r.get("configOptions",[]):
        if picker.get("id")!="model" and picker.get("category")!="model": continue
        for x in picker.get("options",[]):
            for item in x.get("options",[x]):
                ids.add(item.get("value"))
    return sorted(v for v in ids if isinstance(v,str) and v.startswith("opencode/"))
with tempfile.TemporaryDirectory(prefix="glint-opencode-doctor-") as box:
    base=pathlib.Path(box).resolve()
    cwd=base/"project"
    cwd.mkdir()
    start=time.monotonic()
    argv={"positional":["models","opencode"],"default":["models"],"standalone":["models","--standalone"]}[args.cli_mode]
    report["cliArgv"]=argv
    p=subprocess.Popen([binary,*argv],env=environment(base/"cli"),cwd=cwd,stdout=subprocess.PIPE,stderr=subprocess.PIPE,start_new_session=True)
    try:
        stdout,stderr=p.communicate(timeout=args.budget)
        plain=re.sub(r"\x1b\[[0-9;]*m","",stdout.decode(errors="replace"))
        report["cli"]={"exit":p.returncode,"durationMs":elapsed(start),"ids":sorted(set(re.findall(r"(?m)^opencode/[A-Za-z0-9_./:-]+\s*$",plain.strip()))),"timedOut":False}
        report["cli"]["ids"]=[v.strip() for v in report["cli"]["ids"]]
        report["cli"]["qualifiedIds"]=sorted(set(re.findall(r"(?<![a-z0-9/])opencode/[A-Za-z0-9_.:-]+",plain)))
        report["cli"]["outputBytes"]=len(stdout)
        errplain=re.sub(r"\x1b\[[0-9;]*m","",stderr.decode(errors="replace"))
        report["cli"]["stderrBytes"]=len(stderr)
        report["cli"]["stderrQualifiedIds"]=sorted(set(re.findall(r"(?<![a-z0-9/])opencode/[A-Za-z0-9_.:-]+",errplain)))
        report["cli"]["stderrRecognizedLines"]=[line[:160] for line in errplain.splitlines() if re.fullmatch(r"[A-Za-z0-9 ._:/|()─│┌┐└┘-]{1,160}",line)][:20]
        report["cli"]["recognizedIdLines"]=[line[:120] for line in plain.splitlines() if re.fullmatch(r"[A-Za-z0-9 ._:/|()─│┌┐└┘-]{1,160}",line)][:20]
    except subprocess.TimeoutExpired:
        report["cli"]={"durationMs":elapsed(start),"timedOut":True}
    finally: stop(p)
    save()
    if args.cli_only:
        print(report["cli"].get("durationMs"),report["cli"].get("exit"),len(report["cli"].get("qualifiedIds",[])));raise SystemExit(0)
    p=subprocess.Popen([binary,"acp"],env=environment(base/"acp"),cwd=cwd,stdin=subprocess.PIPE,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,start_new_session=True)
    lines=queue.Queue()
    def drain():
        for line in p.stdout:
            try: lines.put(json.loads(line))
            except ValueError: continue
        lines.put(None)
    threading.Thread(target=drain,daemon=True).start()
    try:
        for ix,(method,params) in enumerate([("initialize",{"protocolVersion":1,"clientCapabilities":{},"clientInfo":{"name":"glint","title":"Glint","version":"1.2.0"}}),("session/new",{"cwd":str(cwd),"mcpServers":[]})],start=1):
            start=time.monotonic()
            p.stdin.write((json.dumps({"jsonrpc":"2.0","id":ix,"method":method,"params":params})+"\n").encode());p.stdin.flush()
            entry={"load":os.getloadavg()}
            report[method]=entry
            try:
                while True:
                    msg=lines.get(timeout=max(.01,args.budget-(time.monotonic()-start)))
                    if msg is None: raise EOFError()
                    if msg.get("id")!=ix or "method" in msg: continue
                    entry["durationMs"]=elapsed(start)
                    if msg.get("error"):
                        entry["errorCode"]=msg["error"].get("code")
                        break
                    entry["ok"]=True
                    if method=="initialize":
                        entry["version"]=msg["result"].get("agentInfo",{}).get("version")
                        entry["loadSession"]=msg["result"].get("agentCapabilities",{}).get("loadSession")
                    else:
                        entry["sessionCreated"]=bool(msg["result"].get("sessionId"))
                        entry["ids"]=opts(msg["result"])
                    break
            except (queue.Empty,EOFError) as exc:
                entry.update(durationMs=elapsed(start),timedOut=isinstance(exc,queue.Empty),eof=isinstance(exc,EOFError))
            save()
            if not entry.get("ok"):break
    finally:
        p.stdin.close()
        stop(p)
    report["loadEnd"]=os.getloadavg()
    save()
print(json.dumps({k:{f:v for f,v in e.items() if f!="ids"} for k,e in report.items() if k in ("cli","initialize","session/new")}))
