import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import {
  extractRawSessionId,
  findPreResetBackup,
  forkAntigravitlySession,
  getAntigravitlySessionPath,
  resetProviderSessionToEmpty,
  stripSwitchHandoffFromSession,
} from "../server/forkers.ts";
import { isSupportedProvider } from "../shared/contracts.ts";

describe("antigravitly (Gemini) native forking & Context Start", () => {
  it("recognizes antigravitly as a supported provider and extracts plugin persistence UUID", () => {
    assert.equal(isSupportedProvider("antigravitly"), true);
    assert.equal(
      extractRawSessionId("antigravitly", {
        provider: "antigravitly",
        sessionId: 'plugin:{"version":1,"data":"25cd5efc-5f9e-467f-b461-0eb459134e60"}',
      }),
      "25cd5efc-5f9e-467f-b461-0eb459134e60",
    );
    assert.equal(
      extractRawSessionId("antigravitly", {
        provider: "antigravitly",
        metadata: {
          pluginProviderPersistence: {
            version: 1,
            data: "11111111-2222-3333-4444-555555555555",
          },
        },
      }),
      "11111111-2222-3333-4444-555555555555",
    );
  });

  it("forks, truncates, resets with backup, and strips switch handoff summaries", async () => {
    const tempHome = await mkdtemp(path.join(tmpdir(), "forkly-antigravitly-"));
    const prevHome = process.env.PASEO_HOME;
    process.env.PASEO_HOME = tempHome;
    try {
      const srcSid = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
      const srcPath = getAntigravitlySessionPath(srcSid);
      await mkdir(path.dirname(srcPath), { recursive: true });
      await writeFile(
        srcPath,
        JSON.stringify({
          accountId: "acc-1",
          modelId: "gemini-neon",
          mode: "full-access",
          effort: "xhigh",
          messages: [
            { id: "u1", role: "user", text: "<chat-history-summary>old</chat-history-summary>\nFirst prompt" },
            { id: "r1", role: "reasoning", text: "Thinking 1" },
            { id: "a1", role: "assistant", text: "First reply" },
            { id: "u2", role: "user", text: "Second prompt" },
            { id: "a2", role: "assistant", text: "Second reply" },
          ],
        }),
      );

      // Fork up to turn 1
      const forked = await forkAntigravitlySession(srcSid, 1);
      assert.equal(forked.totalTurns, 2);
      assert.equal(forked.keptTurns, 1);
      const newSid = extractRawSessionId("antigravitly", { sessionId: forked.importSessionId });
      assert.ok(newSid && newSid !== srcSid);
      const forkedJson = JSON.parse(await readFile(getAntigravitlySessionPath(newSid), "utf8"));
      assert.equal(forkedJson.accountId, "acc-1");
      assert.equal(forkedJson.messages.length, 3);
      assert.equal(forkedJson.messages[2].text, "First reply");

      // Strip switch handoff summary from source
      const stripped = await stripSwitchHandoffFromSession({
        provider: "antigravitly",
        rawSessionId: srcSid,
        cwd: "/",
      });
      assert.equal(stripped, true);
      const afterStrip = JSON.parse(await readFile(srcPath, "utf8"));
      assert.equal(afterStrip.messages[0].text, "First prompt");

      // Reset to empty with one-time backup
      const resetOk = await resetProviderSessionToEmpty({
        agentId: "agent-test-1",
        provider: "antigravitly",
        rawSessionId: srcSid,
        cwd: "/",
      });
      assert.equal(resetOk, true);
      const afterReset = JSON.parse(await readFile(srcPath, "utf8"));
      assert.equal(afterReset.messages.length, 0);
      const backupPath = findPreResetBackup("agent-test-1", "antigravitly", srcSid);
      assert.ok(backupPath && existsSync(backupPath));
      const backupJson = JSON.parse(await readFile(backupPath, "utf8"));
      assert.equal(backupJson.messages.length, 5);
    } finally {
      if (prevHome === undefined) delete process.env.PASEO_HOME;
      else process.env.PASEO_HOME = prevHome;
      await rm(tempHome, { recursive: true, force: true });
    }
  });
});
