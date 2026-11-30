import assert from "node:assert/strict";
import test from "node:test";
import { AppDatabase } from "../src/server/db.js";
import { databaseConfigFromEnv } from "../src/server/database-driver.js";
import { parseMentions } from "../src/server/queue.js";

test("parseMentions normalizes names and ignores email addresses", () => {
  assert.deepEqual([...parseMentions("Ask @AI-Sol and @all-ai; email a@b.com")], ["ai-sol", "all-ai"]);
});

test("database configuration selects SQLite, PostgreSQL, or MySQL", () => {
  assert.deepEqual(databaseConfigFromEnv({}), { client: "sqlite", path: "data/samisip.sqlite" });
  assert.deepEqual(databaseConfigFromEnv({ DATABASE_CLIENT: "sqlite", DATABASE_PATH: ":memory:" }), { client: "sqlite", path: ":memory:" });
  assert.deepEqual(
    databaseConfigFromEnv({ DATABASE_CLIENT: "postgres", DATABASE_URL: "postgresql://localhost/samisip" }),
    { client: "postgres", url: "postgresql://localhost/samisip" }
  );
  assert.deepEqual(
    databaseConfigFromEnv({ DATABASE_CLIENT: "mysql", DATABASE_URL: "mysql://localhost/samisip" }),
    { client: "mysql", url: "mysql://localhost/samisip" }
  );
  assert.throws(() => databaseConfigFromEnv({ DATABASE_CLIENT: "postgres" }), /DATABASE_URL is required/);
  assert.throws(
    () => databaseConfigFromEnv({ DATABASE_CLIENT: "mysql", DATABASE_URL: "postgresql://localhost/samisip" }),
    /does not use the mysql protocol/
  );
});

test("jobs are deduplicated and claimed in FIFO order", async () => {
  const db = await AppDatabase.create(":memory:");
  const first = await db.insertMessage({
    roomId: "room-studio", authorType: "human", authorId: "user-sam", authorUsername: "sam",
    content: "@all-ai review this", parentMessageId: null, aiDepth: 0
  });
  const agents = await db.listRoomAgents("room-studio");
  assert.equal(agents.length, 2);
  assert.ok(await db.enqueueJob("room-studio", first.id, agents[0]!.id, 1));
  assert.equal(await db.enqueueJob("room-studio", first.id, agents[0]!.id, 1), null);
  assert.ok(await db.enqueueJob("room-studio", first.id, agents[1]!.id, 1));
  assert.equal((await db.claimNextJob("room-studio"))?.agentId, agents[0]!.id);
  assert.equal((await db.claimNextJob("room-studio"))?.agentId, agents[1]!.id);
  await db.close();
});
