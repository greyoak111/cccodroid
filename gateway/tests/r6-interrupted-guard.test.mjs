import test from "node:test";
import { fixture, INTR } from "./queue-sched-fixture.mjs";
import fs from "node:fs";
import path from "node:path";

test("严格读取后坏回执被外部替换，空表删除和非空改写都拒绝，原件消失后才能重建", t => {
  const f = fixture(t);
  fs.writeFileSync(path.join(f.home, INTR), "{");
  f.boot(`
    const state = await import(new URL("statefile.mjs", gw));
    assert.equal(state.stateUnread(INTR), true);
    fs.writeFileSync(INTR, "external-copy");
    assert.equal(state.recoverState(INTR), false);
    assert.equal(Q.setInterrupted([]), false);
    assert.equal(Q.setInterrupted([{id:"new"}]), false);
    assert.equal(fs.readFileSync(INTR, "utf8"), "external-copy");
    const stat = fs.lstatSync;
    fs.lstatSync = () => { throw Object.assign(new Error("io"), {code:"EACCES"}); };
    try { assert.equal(Q.setInterrupted([]), false); } finally { fs.lstatSync = stat; }
    assert.equal(fs.readFileSync(INTR, "utf8"), "external-copy");
    fs.unlinkSync(INTR);
    assert.equal(Q.setInterrupted([{id:"new"}]), true);
    assert.deepEqual(get(INTR), [{id:"new"}]);
  `);
});
