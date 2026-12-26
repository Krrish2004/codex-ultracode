import test from "node:test";
import assert from "node:assert/strict";
import { frame, newView, rows } from "../src/cli/terminal-view.js";
import { modelEditor } from "../src/cli/model-editor.js";
import { point } from "../src/cli/pointer.js";

test("mouse selects a phase and opens the clicked agent in either layout", () => {
  for (const [cols,height,first] of [[80,12,4],[140,42,7]] as const) {
    const view = newView();
    view.panes = true;
    view.page = "tree";
    view.snapshot = {
      record: { name:"docs",runId:"wf_docs",status:"completed",source:"scriptPath",startedAt:1 },
      logs:[], phases:["Read","Compare"], agents:["Read","Compare","Compare"].map((phase,i)=>({
        index:i+1,key:String(i),label:"agent"+i,state:"completed",phase,
      })),
    };
    const click = (x:number,y:number,kind:"click"|"down"|"back"="click") =>
      point(view,{x,y,kind},frame(view,cols,height,false),cols,height,false);
    click(6,first+1);
    assert.equal(rows(view)[view.cursor]?.label,"Compare");
    assert.equal(click(49,first+1),"return");
    assert.equal(rows(view)[view.cursor]?.agent?.index,3);
    view.page="agent";
    click(6,first);
    assert.equal(rows(view)[view.cursor]?.agent?.index,2);
    assert.equal(click(49,first),"return");
    assert.equal(click(49,first,"back"),"escape");
    click(49,first,"down");
    assert.equal(view.scroll,3);
    view.models=modelEditor({},6);
    assert.equal(click(cols-1,5),"right");
    assert.equal(view.models.field,"model");
    assert.equal(click(12,6,"down"),"right");
    assert.equal(view.models.field,"effort");
  }
});

test("approval hit testing only accepts the footer", () => {
  const view = newView();
  view.confirm = "cancel";
  const frame = "y / n\r\ny / n";
  assert.equal(point(view, {x:1,y:1,kind:"click"}, frame, 80, 12, true), undefined);
  assert.equal(point(view, {x:1,y:2,kind:"click"}, frame, 80, 12, true), "y");
});
