import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, open, readFile, readdir, realpath, rm, stat, statfs, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { createParallelFiles } from "../packages/daemon/src/tasks/parallel-files.ts";

const out = process.argv[2];
assert(process.platform === "darwin" && out, "Pass a receipt path on macOS");
const MiB = 1024 * 1024, uuid = randomUUID();
const root = await realpath(await mkdtemp(join(tmpdir(),"glint-full-disk-")));
const image = join(root,"fixture.dmg"), mount = join(root,"mount"), data = join(root,"host");
const volname = "GlintQA-" + uuid.slice(0,8);
const report = { startedAt:new Date().toISOString(), passed:false, platform:process.platform,
  filesystem:"HFS+", fixtureMiB:64, testEntry:"createParallelFiles", volume:volname };
const run = (cmd, args) => execFileSync(cmd,args,{timeout:120000});
const plist = bytes => JSON.parse(execFileSync("/usr/bin/python3",["-c",
  "import json,plistlib,sys; print(json.dumps(plistlib.loads(sys.stdin.buffer.read()),default=str))"],{input:bytes}));
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const hdi = "/usr/bin/hdiutil";
function mountedImage() {
  const images = plist(run(hdi,["info","-plist"])).images;
  return images.find(item => item["image-path"] === image);
}
function assertIdentity() {
  const owned = mountedImage();
  assert(owned,"Private disk image is not attached");
  const entity = owned["system-entities"].find(e => e["mount-point"] === mount);
  assert(entity && /^\/dev\/disk\d+(s\d+)?$/.test(entity["dev-entry"]),"Unexpected mount");
  const info = plist(run("/usr/sbin/diskutil",["info","-plist",mount]));
  assert.equal(info.DeviceNode,entity["dev-entry"]);
  assert.equal(info.MountPoint,mount);
  assert.equal(info.VolumeName,volname);
  assert(info.VolumeUUID && info.TotalSize > 0 && info.TotalSize <= 68 * MiB);
  if (report.volumeUUID) assert.equal(info.VolumeUUID,report.volumeUUID);
  return info;
}
async function free(p) {
  const fs = await statfs(p);
  return fs.bsize * fs.bavail;
}
async function reserveSpace(filler) {
  assertIdentity();
  const available = await free(mount);
  assert(available > 10 * MiB && available < 68 * MiB);
  const fd = await open(filler,"wx");
  try {
    // Write allocated blocks. Truncating a file can leave it sparse.
    const block = randomBytes(MiB);
    let remaining = available - 2 * MiB;
    while (remaining > 0) {
      const n = Math.min(remaining,block.length);
      const {bytesWritten} = await fd.write(block,0,n);
      assert(bytesWritten > 0);
      remaining -= bytesWritten;
    }
    await fd.sync();
  } finally { await fd.close(); }
}
let attached = false;
try {
  assert((await free(root)) > 256 * MiB,"Insufficient scratch space on host to create the bounded image");
  await mkdir(mount);
  run(hdi,["create","-size","64m","-fs","HFS+","-volname",volname,image]);
  run(hdi,["attach","-nobrowse","-noautoopen","-owners","on","-mountpoint",mount,image]);
  attached = true;
  const info = assertIdentity();
  report.volumeUUID = info.VolumeUUID;
  report.volumeBytes = info.TotalSize;
  assert.notEqual((await stat(root)).dev,(await stat(mount)).dev);
  const project = join(mount,"project"), filler = join(mount,"my-space-reservation");
  await mkdir(project);
  const names = ["first.txt","second.bin"];
  const original = [Buffer.from("original first\n"),Buffer.from("original second\n")];
  const replacement = [Buffer.from("replaced first\n"),randomBytes(6 * MiB)];
  const onDisk = async () => Promise.all(names.map(async name => sha(await readFile(join(project,name)))));
  report.before = original.map(sha);
  report.expectedApplied = replacement.map(sha);
  for (const [i,name] of names.entries()) await writeFile(join(project,name),original[i]);
  const files = createParallelFiles(data);
  const groupId = "disk-full-qa";
  const group = await files.prepare({groupId,projectRoot:project,branchIds:["candidate"]});
  const member = group.branches[0].cwd;
  assert.notEqual((await stat(member)).dev,(await stat(project)).dev);
  for (const [i,name] of names.entries()) await writeFile(join(member,name),replacement[i]);
  const preview = await files.compare({groupId});
  const params = {groupId,expectedDigest:preview.digest,requestId:"space-limited",
    selections:names.map(path => ({path,source:"candidate"}))};
  await reserveSpace(filler);
  report.availableBytesAtApply = await free(mount);
  assert(report.availableBytesAtApply > 0 && report.availableBytesAtApply < replacement[1].length);
  await assert.rejects(files.apply(params), err => {
    report.failure = {code:err.code,syscall:err.syscall};
    return err.code === "ENOSPC";
  });
  report.afterFailure = await onDisk();
  assert.deepEqual(report.afterFailure,report.before);
  assert.deepEqual((await readdir(project)).sort(), names);
  const restarted = createParallelFiles(data);
  const {merges} = await restarted.recover(groupId);
  assert.equal(merges.length,1);
  assert.equal(merges[0].status,"rolled_back");
  report.persistedRecovery = {mergeId:merges[0].mergeId,status:merges[0].status};
  assert.equal((await restarted.apply(params)).status,"rolled_back");
  assert.deepEqual(await onDisk(),report.before);
  assertIdentity();
  await unlink(filler);
  report.availableAfterRelease = await free(mount);
  const applied = await restarted.apply({...params,requestId:"explicit-retry"});
  assert.equal(applied.status,"applied");
  report.retryMerge = applied.mergeId;
  report.afterRetry = await onDisk();
  assert.deepEqual(report.afterRetry,report.expectedApplied);
  const undone = await restarted.undo({groupId,mergeId:applied.mergeId,requestId:"undo-retry"});
  assert.equal(undone.status,"undone");
  report.afterUndo = await onDisk();
  assert.deepEqual(report.afterUndo,report.before);
  assert.deepEqual((await readdir(project)).sort(),names);

  // With one shared volume the actual failure may precede the journal.
  // Confirm the same command can be retried when no write was committed.
  const sharedData = join(mount,"host"), shared = createParallelFiles(sharedData);
  const sharedGroup = await shared.prepare({groupId,projectRoot:project,branchIds:["candidate"]});
  const sharedMember = sharedGroup.branches[0].cwd;
  assert.equal((await stat(sharedMember)).dev,(await stat(project)).dev);
  for (const [i,name] of names.entries()) await writeFile(join(sharedMember,name),replacement[i]);
  const sharedParams = {...params, expectedDigest:(await shared.compare({groupId})).digest,requestId:"shared-volume-apply"};
  await reserveSpace(filler);
  const sharedResult = report.sharedVolume = {availableBytesAtApply:await free(mount)};
  await assert.rejects(shared.apply(sharedParams), err => {
    sharedResult.failure = {code:err.code,syscall:err.syscall};
    return err.code === "ENOSPC";
  });
  sharedResult.afterFailure = await onDisk();
  assert.deepEqual(sharedResult.afterFailure,report.before);
  const reopened = createParallelFiles(sharedData);
  sharedResult.recovery = (await reopened.recover(groupId)).merges;
  assert.deepEqual(sharedResult.recovery,[]);
  assertIdentity();
  await unlink(filler);
  const retried = await reopened.apply(sharedParams);
  assert.equal(retried.status,"applied");
  sharedResult.afterRetry = await onDisk();
  assert.deepEqual(sharedResult.afterRetry,report.expectedApplied);
  assert.equal((await reopened.undo({groupId,mergeId:retried.mergeId,requestId:"shared-undo"})).status,"undone");
  sharedResult.afterUndo = await onDisk();
  assert.deepEqual(sharedResult.afterUndo,report.before);
  assert.deepEqual((await readdir(project)).sort(),names);
  report.passed = true;
} catch (error) {
  report.error = error.message;
  process.exitCode = 1;
} finally {
  try {
    if (attached) {
      assertIdentity();
      run(hdi,["detach",mount]);
      assert(!mountedImage());
      attached = false;
      report.detached = true;
    }
    if (!attached && !mountedImage()) {
      const localMount = await stat(mount).catch(err => { if (err.code !== "ENOENT") throw err; });
      if (localMount) assert.equal(localMount.dev,(await stat(root)).dev);
      await rm(root,{recursive:true,force:true});
    }
  } catch (error) {
    report.passed = false;
    report.cleanupError = error.message;
    report.scratchDirectory = root;
    process.exitCode = 1;
  }
  report.finishedAt = new Date().toISOString();
  await mkdir(dirname(resolve(out)),{recursive:true});
  await writeFile(out,JSON.stringify(report,null,2)+"\n");
  console.log(JSON.stringify({passed:report.passed,failure:report.failure,detached:report.detached,error:report.error,cleanupError:report.cleanupError}));
}
