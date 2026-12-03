"""Verify the explicitly enabled profile command against an isolated local JupyterLab.

Pass an existing venv with jupyterlab, jupyter-collaboration, jupyter-mcp-tools,
ipykernel and jupyter-mcp-server. This test installs nothing and uses only loopback.
"""
import asyncio
import contextlib
import json
import os
from pathlib import Path
import secrets
import signal
import socket
import sys
import tempfile
import urllib.request

async def stop(process):
    if process and process.returncode is None:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGTERM)
        try:
            await asyncio.wait_for(process.wait(), 5)
        except (TimeoutError, asyncio.TimeoutError):
            with contextlib.suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            await process.wait()

async def main():
    venv = Path(sys.argv[1]).resolve()
    with tempfile.TemporaryDirectory(prefix="glint-jupyter-fixture-") as temp:
        root = Path(temp).resolve()
        home = root / "home"
        home.mkdir()
        notebook = root / "fixture.ipynb"
        notebook.write_text(json.dumps({"cells": [], "metadata": {"kernelspec": {"display_name": "Python 3", "language": "python", "name": "python3"}}, "nbformat": 4, "nbformat_minor": 5}))
        with socket.socket() as listener:
            listener.bind(("127.0.0.1",0))
            port = listener.getsockname()[1]
        token = secrets.token_hex(24)
        kernel_nonce = secrets.token_hex(16)
        url = "http://127.0.0.1:" + str(port)
        env = {**os.environ, "HOME": str(home), "JUPYTER_CONFIG_DIR": str(home/"config"), "JUPYTER_DATA_DIR": str(home/"data"), "JUPYTER_RUNTIME_DIR": str(home/"runtime"), "PATH": str(venv/"bin") + os.pathsep + os.environ["PATH"], "JUPYTER_URL": url, "JUPYTER_TOKEN": token, "DOCUMENT_ID": "fixture.ipynb", "CODE_SANDBOX_URL": url, "CODE_SANDBOX_TOKEN": token, "DOCUMENT_URL": url, "DOCUMENT_TOKEN": token, "MCP_TRANSPORT": "stdio"}
        cmd = str(venv / "bin/jupyter-mcp-server")
        select = """import {createAdapters} from './packages/daemon/src/providers/index.ts';let a=createAdapters({dataDir:process.argv[1]});const d=await a.call('profile.setToolEnabled',{profileId:'data-analysis',name:'jupyter-kernel',enabled:true,customPath:process.argv[2]});const m=d.manifest.mcpServers.find(x=>x.name==='jupyter-kernel');if(!m?.enabled||!m?.available)process.exit(2);console.log(m.command);"""
        choose = await asyncio.create_subprocess_exec("node","--input-type=module","-e",select,str(root/"app"),cmd,stdout=asyncio.subprocess.PIPE)
        out,_ = await choose.communicate()
        if choose.returncode or out.decode().strip() != cmd:
            raise RuntimeError("profile command not enabled")
        log = (root/"service.log").open("wb")
        server = client = None
        try:
            server_env = {**env, "GLINT_JUPYTER_FIXTURE_NONCE":kernel_nonce}
            server = await asyncio.create_subprocess_exec(str(venv/"bin/jupyter-lab"),"--no-browser","--ip=127.0.0.1","--port="+str(port),"--ServerApp.port_retries=0","--ServerApp.root_dir="+str(root),env=server_env,cwd=root,stdout=log,stderr=log,start_new_session=True)
            for _ in range(150):
                try:
                    req=urllib.request.Request(url+"/api/status",headers={"Authorization":"token "+token})
                    with urllib.request.urlopen(req,timeout=1) as response:
                        if response.status == 200:
                            break
                except Exception:
                    await asyncio.sleep(.2)
            else:
                raise RuntimeError("temporary JupyterLab readiness failed")
            client = await asyncio.create_subprocess_exec(cmd,stdin=asyncio.subprocess.PIPE,stdout=asyncio.subprocess.PIPE,stderr=log,env=env,cwd=root,start_new_session=True)
            next_id = 0
            async def rpc(method,params):
                nonlocal next_id
                next_id += 1
                client.stdin.write((json.dumps({"jsonrpc":"2.0","id":next_id,"method":method,"params":params})+"\n").encode())
                await client.stdin.drain()
                while True:
                    line=await asyncio.wait_for(client.stdout.readline(),30)
                    if not line:raise RuntimeError("MCP server exited before reply")
                    try: msg=json.loads(line)
                    except ValueError:continue
                    if msg.get("id") == next_id:
                        if "error" in msg:raise RuntimeError("MCP request failed: "+method)
                        return msg["result"]
            await rpc("initialize",{"protocolVersion":"2025-11-25","capabilities":{},"clientInfo":{"name":"glint-acceptance","version":"1"}})
            client.stdin.write(b'{"jsonrpc":"2.0","method":"notifications/initialized"}\n')
            tools=(await rpc("tools/list",{}))["tools"];schemas={t["name"]:t["inputSchema"] for t in tools}
            if os.getenv("GLINT_TEST_JUPYTER_SCHEMAS"):
                for name,schema in schemas.items():
                    if any(w in name for w in ["use_notebook","execute","kernel","notebook_create","connect"]):print(name, list(schema.get("properties",{})),schema.get("required",[]))
            print(json.dumps({"profileEnabled":True,"mcpInitialized":True,"toolCount":len(tools),"hasExecution":any("execute" in n for n in schemas)}),flush=True)
            name=next((n for n in ["execute_code","execute_code_cell","insert_execute_code_cell","notebook_insert_execute_cell"] if n in schemas),None)
            if not name:raise RuntimeError("no supported execution tool")
            code_key=next((k for k in ["code","source","content","cell_source"] if k in schemas[name].get("properties",{})),None)
            if not code_key:raise RuntimeError("no supported code field")
            async def cell(source):
                props={code_key:source}
                for key in schemas[name].get("required",[]):
                    if key not in props:
                        if key in ["index","cell_index"]:props[key]=-1
                        elif key in ["notebook_name","notebook_path","path","notebook_id"]:props[key]="fixture.ipynb"
                        else:raise RuntimeError("unsupported execution field: "+key)
                out=await rpc("tools/call",{"name":name,"arguments":props})
                if out.get("isError"):raise RuntimeError("execution tool failed: "+str(out.get("content"))[:180].replace(token,"[redacted]"))
                return json.dumps(out)
            await cell("glint_kernel_state = 37")
            data=await cell("print(glint_kernel_state + 5)")
            if "42" not in data:raise RuntimeError("persistent-state result mismatch")
            print(json.dumps({"persistedAcrossTwoCalls":True,"result":42}),flush=True)
            if len(sys.argv) == 4:
                native_env = dict(os.environ)
                for k in ["JUPYTER_URL","JUPYTER_TOKEN","DOCUMENT_ID","DOCUMENT_URL","DOCUMENT_TOKEN","CODE_SANDBOX_URL","CODE_SANDBOX_TOKEN"]:
                    native_env[k] = env[k]
                native = await asyncio.create_subprocess_exec("node","tests/providers-jupyter-native.ts",str(root/"app"),str(root),sys.argv[2],sys.argv[3],env=native_env)
                if await native.wait():raise RuntimeError("native Jupyter turn failed")
                if (root/"kernel-proof.txt").read_text().splitlines()[-1] != kernel_nonce:raise RuntimeError("output did not come from the fixture kernel")
                print(json.dumps({"confirmedByKernelOnlyNonce":True}),flush=True)
        finally:
            await stop(client)
            await stop(server)
            log.close()

asyncio.run(main())
