import test from "node:test";
import { fixture, INTR, MARK } from "./queue-sched-fixture.mjs";

test("同 SID 两次崩溃：B 的新回执与成功答复不抹掉 A 尚未送达的唯一草稿", t => {
  const f = fixture(t);
  f.put(MARK, { runs: [{id:"a", sessionId:"same", req:{sessionProject:"-a"}, text:"only copy", unstarted:true}] });
  f.boot(`
    for (const p of ["-a", "-b"]) {
      fs.mkdirSync(".claude/projects/"+p, {recursive:true});
      fs.writeFileSync(".claude/projects/"+p+"/same.jsonl", "{}");
    }
    Q.recoverRunMark();
    assert.equal(Q.snapshot().interrupted[0].sessionProject, "-a");
    const journal = await import(new URL("queue-journal.mjs", gw));
    assert.equal(journal.hasInterrupted({sessionId:"same", sessionProject:"-b"}), false);
    RUNS.set("b", run("b", { sessionId:"same", sessionProject:"-b" }));
    assert.ok(Q.saveRunMark());
  `);
  f.boot(`
    Q.recoverRunMark();
    assert.deepEqual(Q.INTERRUPTED.map(e=>e.id), ["a","b"]);
    assert.ok(Q.clearInterrupted({sessionId:"same", sessionProject:"-b"}));
    assert.deepEqual(get(INTR).map(e=>e.id), ["a"]);
  `);
  f.boot(`
    Q.recoverRunMark();
    assert.equal(Q.INTERRUPTED.length, 1);
    assert.equal(Q.INTERRUPTED[0].text, "only copy");
    assert.equal(Q.INTERRUPTED[0].unstarted, true);
    assert.ok(Q.clearInterrupted({sessionId:"same", sessionProject:"-a"}));
    assert.equal(fs.existsSync(INTR), false);
  `);
});

test("无项目旧回执只与明确唯一的副本匹配，歧义与 I/O 失败时保留，整会话回收单独清理", t => {
  fixture(t).boot(`
    Q.setInterrupted([{id:"only",sessionId:"missing",unstarted:true}]);
    Q.clearInterrupted("missing");
    assert.equal(Q.INTERRUPTED[0].id,"only");
    openSession("legacy");
    const old = {id:"old", sessionId:"legacy", text:"unclaimed"};
    const current = {sessionId:"legacy", sessionProject:"fixture"};
    Q.setInterrupted([old]);
    Q.clearInterrupted({...current, sessionProject:"other"});
    assert.deepEqual(Q.INTERRUPTED,[old]);
    fs.mkdirSync(".claude/projects/other");
    const stat = fs.statSync;
    fs.statSync = (file,...args) => {
      if (String(file).endsWith("/other/legacy.jsonl")) throw Object.assign(new Error("io"), {code:"EACCES"});
      return stat(file,...args);
    };
    try { Q.clearInterrupted(current); } finally { fs.statSync = stat; }
    assert.deepEqual(Q.INTERRUPTED,[old]);
    fs.writeFileSync(".claude/projects/other/legacy.jsonl","{}");
    Q.clearInterrupted(current);
    Q.clearInterrupted("legacy");
    assert.deepEqual(Q.INTERRUPTED,[old]);
    fs.unlinkSync(".claude/projects/other/legacy.jsonl");
    Q.clearInterrupted(current);
    assert.deepEqual(Q.INTERRUPTED,[]);
    Q.setInterrupted([old,{...current,id:"new"},{sessionId:"other",id:"keep"}]);
    const journal = await import(new URL("queue-journal.mjs", gw));
    journal.dropAllInterrupted("legacy");
    assert.deepEqual(Q.INTERRUPTED.map(e=>e.id),["keep"]);
  `);
});

for (const collision of [false,true]) test("异构回执与挂起项跨进程恢复，重绑前拒绝聊天，磁盘同号副本=" + collision, t => {
  const f = fixture(t);
  const addr = {harnessId:"mock-restored", generation:4, sessionProject:"fixture"};
  f.put(MARK, { interrupted:[{...addr,id:"old",sessionId:"snap"}],
    runs:[{...addr,id:"r",sessionId:"foreign",text:"ask"}],
    queue:[{...addr,id:"q",lane:"s:queued",message:"held"}] });
  const verify = `
    const { defaultCatalog: cat } = await import(new URL("session-catalog.mjs", gw));
    const ids = ["foreign","snap","queued"];
    if (${collision}) for (const id of ids) openSession(id);
    Q.recoverRunMark();
    for (const id of ids) {
      assert.equal(cat.isForeign(id), true);
      assert.equal(cat.isClaude(id), false);
      assert.throws(()=>cat.resolve(id,"fixture"), /unbound_harness/);
      for (const project of ["", "fixture"]) {
        const body = {message:"continue",sessionId:id,sessionProject:project};
        assert.deepEqual(await route(Q.routeQueue,"POST","/api/chat",body,409),{error:"unsupported_harness"});
        assert.deepEqual(Q.enqueue(body),{status:409,error:"unsupported_harness"});
      }
    }
    assert.equal(RUNS.size,0);
    assert.deepEqual(Q.QUEUE.map(q=>[q.id,q.held]),[["q",true]]);
    assert.deepEqual(Q.INTERRUPTED.map(e=>e.id),["old","r"]);
  `;
  f.boot(verify);
  f.boot(verify + `
    const b = {publicSessionId:"foreign",projectKey:"fixture",nativeSessionRef:"private-ref",harnessId:"mock-restored",generation:4};
    assert.throws(()=>cat.bind({...b,generation:3}),/stale/);
    assert.throws(()=>cat.bind({...b,harnessId:"other"}),/conflict/);
    cat.bind(b);
    assert.equal(cat.isClaude("foreign"),false);
    assert.deepEqual(await route(Q.routeQueue,"POST","/api/chat",{message:"still unregistered",sessionId:"foreign"},409),{error:"unsupported_harness"});
    assert.equal(JSON.stringify(get(INTR)).includes("private-ref"),false);
    assert.equal(JSON.stringify(get(MARK)).includes("private-ref"),false);
  `);
});

test("仅存中断文件且没有运行标记时也隔离异构地址，重绑最低代次取最大值", t => {
  const f = fixture(t);
  f.put(INTR, [7,2].map(generation=>({id:"r"+generation,sessionId:"s",harnessId:"mock-restored",generation})));
  f.boot(`
    Q.recoverRunMark();
    const { defaultCatalog: cat } = await import(new URL("session-catalog.mjs", gw));
    const b = {publicSessionId:"s",nativeSessionRef:"private-ref",harnessId:"mock-restored"};
    assert.throws(()=>cat.resolve("s"),/unbound_harness/);
    assert.throws(()=>cat.bind({...b,generation:6}),/stale/);
    assert.equal(cat.bind({...b,generation:8}).generation,8);
  `);
});

test("权威 MARK 已忽略的旧异构回执不得仅因 INTR 还没同步就占用地址", t => {
  const f = fixture(t);
  f.put(INTR, [{id:"stale",sessionId:"same",harnessId:"mock-old",generation:7}]);
  f.put(MARK, {interrupted:[],runs:[],queue:[]});
  f.boot(`
    Q.recoverRunMark();
    const {defaultCatalog:cat} = await import(new URL("session-catalog.mjs",gw));
    assert.deepEqual(Q.INTERRUPTED,[]);
    assert.equal(cat.isForeign("same"),false);
    assert.equal(cat.isClaude("same"),true);
  `);
});

test("新会话首轮 init 前的追发、待确认插话与斜杠命令随已核验的车道恢复项目", t => {
  const f = fixture(t);
  f.boot(`
    const lanes = await import(new URL("queue-lanes.mjs",gw));
    const follow = id => ({id, follow:"root", lane:"n:root", message:id});
    const r = run("root",{sessionId:"same",sessionProject:"fixture",pendingInject:[follow("inject")],slashFlight:[follow("slash")]});
    RUNS.set("root",r);
    lanes.queueLast(follow("q"));
    lanes.queueLast({...follow("other"),sessionProject:"other"});
    lanes.bindRunSession(r);
    lanes.bindFollowProject(r);
    assert.ok(Q.saveRunMark());
    openSession("same");
    assert.equal(get(MARK).queue.at(-1).sessionProject,"other");
  `);
  f.boot(`
    Q.recoverRunMark();
    for (const id of ["q","inject","slash"]) {
      const q = Q.QUEUE.find(q=>q.id===id);
      assert.equal(q.sessionId,"same");
      assert.equal(q.sessionProject,"fixture");
      assert.equal(q.held,true);
    }
  `);
});
