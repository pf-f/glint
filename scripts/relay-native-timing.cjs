// Optional acceptance instrumentation in the private Host process. All streams
// remain owned by the Host. Record method names, durations and bounded errors.
const cp = require('node:child_process');
const { appendFileSync } = require('node:fs');
const { basename } = require('node:path');
const { syncBuiltinESMExports } = require('node:module');
const log = process.env.GLINT_VERIFY_NATIVE_TIMING;
if (!log) throw Error('Missing private acceptance timeline');
const spawn = cp.spawn;
const calls = new Set(['initialize','initialized','account/read','model/list','thread/start','thread/resume','turn/start','turn/completed','turn/interrupt','session/new','session/load','session/set_config_option','session/set_model','session/set_mode','session/prompt','session/request_permission','item/commandExecution/requestApproval','item/fileChange/requestApproval']);
function classification(value) {
  const msg = String(value || '');
  for (const [tag, re] of [
    ['workspace_routing_discovery',/^workspace routing discovery failed\.?$/i],
    ['model_unavailable',/model.*(?:invalid|not found|unavailable|not supported|unknown)|unknown model/i],
    ['network',/network|connection|timed?\s*out|timeout|fetch|dns|bad gateway|tls|502|503|504/i],
    ['quota',/quota|capacity|429|rate[ -]?limit/i],
    ['authentication',/authentica|unauthorized|login|sign.?in|401/i],
    ['invalid_params',/invalid param|invalid argument|invalid request/i],
    ['unsupported_method',/not implemented|method not found|unsupported method/i],
    ['permission',/permission|denied|403/i],
    ['internal',/internal( server)? error/i],
  ]) if (re.test(msg)) return tag;
  return 'unclassified';
}
const record = row => appendFileSync(log,JSON.stringify({ts:new Date().toISOString(),...row})+'\n',{mode:0o600});
cp.spawn = function tracedSpawn(executable,args,options) {
  const child=spawn.apply(this,arguments), provider=basename(executable).replace(/\.exe$/i,'');
  if (!['codex','agy','opencode','opencode-cli'].includes(provider) || !child.stdin || !child.stdout) return child;
  const pid=child.pid;
  const pending=new Map();
  const base={provider,pid};
  record({...base,type:'native.spawn'});
  const written = child.stdin.write;
  child.stdin.write = function(chunk) {
    const output=written.apply(this,arguments);
    try {
      const m=JSON.parse(String(chunk));
      if (m.id !== undefined && calls.has(m.method)) {
        pending.set(m.id,{method:m.method,ms:Date.now()});
        record({...base,type:'native.request',method:m.method,id:m.id});
      }
    } catch {}
    return output;
  };
  // Native JSON-RPC is newline framed; decoding this independent observer does
  // not change the data encoding of the stream returned to the caller.
  let buffered='';
  child.stdout.on('data', data => {
    buffered+=data.toString();
    const lines=buffered.split('\n'); buffered=lines.pop();
    if(buffered.length>2_000_000) buffered='';
    for(const line of lines) {
      try {
        const m=JSON.parse(line);
        if (m.method) {
          if(calls.has(m.method)) record({...base,type:'native.callback',method:m.method});
          continue;
        }
        const p=pending.get(m.id); if(!p)continue;
        pending.delete(m.id);
        record({...base,type:'native.response',method:p.method,id:m.id,elapsedMs:Date.now()-p.ms,ok:!m.error,...(m.error ? {code:typeof m.error.code==='number' ? m.error.code : null,category:classification(m.error.message)}:{})});
      } catch {}
    }
  });
  child.on('exit',(code,signal) => record({...base,type:'native.exit',code,signal,pending:[...pending.values()].map(p=>p.method)}));
  return child;
};
syncBuiltinESMExports();
