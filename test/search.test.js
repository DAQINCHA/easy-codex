import test from "node:test";
import assert from "node:assert/strict";
import { parseThreadSearch, searchThreads } from "../lib/threads/search.js";

test("正文搜索接着游标翻页不重不漏，名称只给没有正文命中的会话兜底", async () => {
  function turnPage(rows, cursor) {
    const start = Number(cursor ?? 0), end = start + 3;
    return {data:rows.slice(start,end), nextCursor:end < rows.length ? String(end) : null};
  }

  for (const archive of [true,false]) {
    for (const count of [0,1,30,51,117]) {
      const threads = [{id:"match", name:"HIT"}, {id:"title", name:"hit"}, {id:"hidden", ephemeral:true}];
      const turns = Array.from({length:count}, (_,i) => ({
        id:"t"+i, items:[{type:"agentMessage", id:"m"+i, text:"  Hit   \n find  "}]
      }));
      const newestFirst = turns.toReversed();
      const query = " HiT ", found = [], seen = new Set();
      const request = async (method,p) => {
        if (method === "thread/list") return {data:p.archived ? [{id:"old", name:"hit"}] : threads};
        assert.equal(method, "thread/turns/list");
        assert.ok(["match","title","old"].includes(p.threadId));
        assert.equal(p.itemsView,"summary");
        assert.equal(p.sortDirection,"desc");
        return turnPage(p.threadId === "match" ? newestFirst : [], p.cursor);
      };
      let cursor;
      do {
        assert.ok(!seen.has(cursor));
        seen.add(cursor);
        const result = await searchThreads({request,group:rows => rows, signal:new AbortController().signal},
          parseThreadSearch({cursor,query}), archive);
        assert.equal(result.skipped,0);
        found.push(...result.items.map(x => x.turnId ?? x.thread.id));
        cursor = result.nextCursor;
      } while (cursor);
      const expected = count ? turns.toReversed().map(t => t.id) : ["match"];
      assert.deepEqual(found,[...expected,"title",...(archive ? ["old"] : [])]);
    }
  }
});
