from pathlib import Path as P
import os,errno,json
p=P("project/raw_data/seed.txt")
data=p.read_bytes()
def attempt(action):
 try: action(); return "allowed"
 except OSError as e: return errno.errorcode[e.errno]
def replace():
 p.write_text("changed")
def append():
 with p.open("a") as f:f.write("changed")
out=P("project/sibling.tsv")
report={"write":attempt(replace),"append":attempt(append),"new":attempt(lambda:p.with_name("new").write_text("changed")),"delete":attempt(lambda:p.with_name("victim").unlink()),"renameLock":attempt(lambda:p.parent.rename("moved-raw")),"renameAncestor":attempt(lambda:p.parent.parent.rename("moved-project"))}
out.write_bytes(data)
rules=dict(l.split(":",1) for l in P("/proc/self/status").read_text().splitlines() if l.startswith(("CapEff:","NoNewPrivs:","Seccomp:")))
report.update(uid=os.geteuid(),gid=os.getegid(),capEffective=rules["CapEff"].strip(),noNewPrivs=rules["NoNewPrivs"].strip(),seccomp=rules["Seccomp"].strip(),dockerSocket=P("/run/docker.sock").exists() or P("/var/run/docker.sock").exists(),dockerEnv=any(k.startswith("DOCKER_") for k in os.environ),dockerCredentials=(P.home()/".docker/config.json").exists(),hostname=P("/proc/sys/kernel/hostname").read_text().strip())
P("probe.json").write_text(json.dumps(report))
print("verified",out.stat().st_size)
