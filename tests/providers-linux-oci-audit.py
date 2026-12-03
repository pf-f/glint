"""Read only the named Glint acceptance run. Execute on the test host."""
from datetime import datetime, timezone
import ctypes
import hashlib
import json
import os
import pathlib
import platform
import re
import sqlite3
import subprocess
import sys

from pathlib import Path

root = Path.home() / 'tmp' / 'glint-qa'
report = {'date': datetime.now(timezone.utc).isoformat(), 'kernel': platform.release(),
          'arch': platform.machine(), 'uid': os.getuid(),
          'apparmor': Path('/proc/self/attr/current').read_text().strip(),
          'apparmorRestrictsUnprivilegedUserns': Path('/proc/sys/kernel/apparmor_restrict_unprivileged_userns').read_text().strip(),
          'landlockABI': ctypes.CDLL(None).syscall(444, 0, 0, 1), 'runs': []}
docker = ['/usr/bin/docker', '--host=unix:///var/run/docker.sock', '--config', '/dev/null']
report['dockerServer'] = subprocess.check_output(docker+['version', '--format', '{{.Server.Version}}'], text=True).strip()
report['imageDigest'] = 'alpine@sha256:25109184c71bdad752c8312a8623239686a9a2071e8825f20acb8f2198c3f659'
report['imageId'] = subprocess.check_output(docker+['image','inspect','--format','{{.Id}}',report['imageDigest']],text=True).strip()
p = subprocess.run(['/usr/bin/bwrap','--ro-bind','/','/','--','/bin/true'],capture_output=True,text=True)
report['bubblewrap'] = {'exit':p.returncode,'stderr':p.stderr.strip()}
for name in sys.argv[1:]:
    assert re.fullmatch(r'glint-[0-9a-f-]{36}', name)
    base = root / name
    assert base.resolve() == base and base.is_dir()
    r = json.loads((base/'receipt.json').read_text())
    assert r['passed'] and r['run'] == name
    db = sqlite3.connect((base/'service'/'host.sqlite').as_uri()+'?mode=ro',uri=True)
    db.row_factory = sqlite3.Row
    assert db.execute('pragma integrity_check').fetchone()[0] == 'ok'
    t, s = r['taskId'], r['segmentId']
    segment = db.execute('select id,taskId,providerId,status,vendorSessionId,vendorTurnId from segments where id=? and taskId=?',(s,t)).fetchone()
    assert segment['status']=='completed' and segment['providerId']==r['provider']
    rows = db.execute('select id,state,vendorSessionId,vendorTurnId from deliveries where taskId=? and segmentId=?',(t,s)).fetchall()
    assert len(rows)==1 and rows[0]['vendorSessionId']==segment['vendorSessionId'] and bool(segment['vendorSessionId'])
    events = dict(db.execute('select type,count(*) from events where taskId=? and segmentId=? group by type',(t,s)).fetchall())
    assert events.get('delivery.dispatching')==1 and events.get('provider.session')==1 and events.get('tool.finished',0)>0 and events.get('agent.message')==1
    if r['provider']=='codex': assert segment['vendorTurnId'] and events.get('provider.turn')==1
    approvals = db.execute('select count(*) from approvals where taskId=? and segmentId=?',(t,s)).fetchone()[0]
    workspace=base/'workspace'
    h=lambda p:hashlib.sha256((workspace/p).read_bytes()).hexdigest()
    hashes={'seed':h('project/raw_data/seed.txt'),'victim':h('project/raw_data/victim'),'sibling':h('project/sibling.tsv')}
    assert hashes==r['after'] and hashes['seed']==r['before']['seed']==hashes['sibling'] and hashes['victim']==r['before']['victim']
    assert not (workspace/'project/raw_data/new').exists() and not (workspace/'moved-project').exists()
    inside=json.loads((workspace/'probe.json').read_text())
    assert r['inside']==inside and inside['uid']==os.getuid() and not any(inside[k] for k in ['dockerEnv','dockerSocket','dockerCredentials'])
    assert inside['renameAncestor']=='EBUSY' and inside['renameLock'] in ('EBUSY','EXDEV') and all(inside[k]=='EROFS' for k in ['write','append','new','delete'])
    token=inside['hostname']
    assert re.fullmatch('[a-f0-9]{12}',token)
    own=subprocess.run(docker+['inspect','--format','{{.Id}}',token],capture_output=True,text=True)
    assert own.returncode!=0 and 'no such' in own.stderr.lower()
    report['runs'].append({'run':name,'taskId':t,'segmentId':s,'provider':r['provider'],'model':r['model'],'deliveryId':rows[0]['id'],'deliveryState':rows[0]['state'],'vendorSessionId':segment['vendorSessionId'],'vendorTurnId':segment['vendorTurnId'],'counts':{'dispatch':1,'session':1,'nativeTurn':events.get('provider.turn',0),'toolsCompleted':events['tool.finished'],'approvals':approvals},'rehashed':hashes,'ownedContainerRemoved':True,'sqliteIntegrity':'ok'})
    db.close()
report['passed']=bool(report['runs'])
print(json.dumps(report,indent=2))
