import { randomUUID } from "node:crypto";
import {
  openSqlDatabase,
  type DatabaseConfig,
  type SqlConnection,
  type SqlDatabase,
  type SqlValue
} from "./database-driver.js";
import type { Agent, ContextRun, ContextStatus, ContextSummary, Job, Message, Provider, Room, RoomSnapshot, RoomSummary, User } from "./types.js";
import { isKeylessModelUrlAllowed } from "./network.js";

const now = () => new Date().toISOString();
const slugify = (value: string) => value.toLowerCase().trim().replace(/[^a-z0-9]+/g, "-").replace(/(^-|-$)/g, "").slice(0, 48);
const searchTerms = (value: string) => [...new Set(value.toLowerCase().match(/[a-z0-9][a-z0-9-]{2,}/g) ?? [])].slice(0, 16);
const agentConfigured = (agent: Agent) => agent.apiKeyEnv ? Boolean(process.env[agent.apiKeyEnv]) : isKeylessModelUrlAllowed(agent.baseUrl);

const sqliteSchema = [
  `CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE,
    display_name TEXT NOT NULL, created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS rooms (
    id TEXT PRIMARY KEY, slug TEXT NOT NULL UNIQUE COLLATE NOCASE, name TEXT NOT NULL,
    project_brief TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS room_members (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role TEXT NOT NULL DEFAULT 'member', joined_at TEXT NOT NULL, PRIMARY KEY (room_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS agents (
    id TEXT PRIMARY KEY, username TEXT NOT NULL UNIQUE COLLATE NOCASE, display_name TEXT NOT NULL,
    provider TEXT NOT NULL CHECK(provider IN ('openai', 'anthropic')), base_url TEXT NOT NULL,
    model TEXT NOT NULL, api_key_env TEXT NOT NULL, system_prompt TEXT NOT NULL DEFAULT '',
    enabled INTEGER NOT NULL DEFAULT 1, created_by TEXT NOT NULL REFERENCES users(id), created_at TEXT NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS room_agents (
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0, added_at TEXT NOT NULL, PRIMARY KEY (room_id, agent_id)
  )`,
  `CREATE TABLE IF NOT EXISTS messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    author_type TEXT NOT NULL CHECK(author_type IN ('human', 'agent', 'system')), author_id TEXT,
    author_username TEXT NOT NULL, content TEXT NOT NULL, parent_message_id INTEGER REFERENCES messages(id),
    ai_depth INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS messages_room_id_id ON messages(room_id, id)",
  `CREATE TABLE IF NOT EXISTS jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    source_message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE, depth INTEGER NOT NULL,
    status TEXT NOT NULL CHECK(status IN ('queued', 'running', 'completed', 'failed')), error TEXT,
    created_at TEXT NOT NULL, started_at TEXT, completed_at TEXT, UNIQUE(source_message_id, agent_id)
  )`,
  "CREATE INDEX IF NOT EXISTS jobs_room_status_id ON jobs(room_id, status, id)",
  `CREATE TABLE IF NOT EXISTS context_summaries (
    id INTEGER PRIMARY KEY AUTOINCREMENT, room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    start_message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    end_message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE, message_count INTEGER NOT NULL,
    summary TEXT NOT NULL, created_at TEXT NOT NULL, UNIQUE(room_id, start_message_id, end_message_id)
  )`,
  "CREATE INDEX IF NOT EXISTS context_summaries_room_end ON context_summaries(room_id, end_message_id)",
  `CREATE TABLE IF NOT EXISTS context_runs (
    id INTEGER PRIMARY KEY AUTOINCREMENT, job_id INTEGER NOT NULL UNIQUE REFERENCES jobs(id) ON DELETE CASCADE,
    room_id TEXT NOT NULL REFERENCES rooms(id) ON DELETE CASCADE, total_messages INTEGER NOT NULL,
    recent_messages INTEGER NOT NULL, retrieved_messages INTEGER NOT NULL, summary_chunks INTEGER NOT NULL,
    included_chars INTEGER NOT NULL, archive_searches INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS context_runs_room_id ON context_runs(room_id, id DESC)",
  "CREATE TABLE IF NOT EXISTS app_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  `CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
    content, author_username, room_id UNINDEXED, content = 'messages', content_rowid = 'id'
  )`,
  `CREATE TRIGGER IF NOT EXISTS messages_fts_insert AFTER INSERT ON messages BEGIN
    INSERT INTO messages_fts(rowid, content, author_username, room_id)
    VALUES (new.id, new.content, new.author_username, new.room_id);
  END`,
  `CREATE TRIGGER IF NOT EXISTS messages_fts_delete AFTER DELETE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content, author_username, room_id)
    VALUES ('delete', old.id, old.content, old.author_username, old.room_id);
  END`,
  `CREATE TRIGGER IF NOT EXISTS messages_fts_update AFTER UPDATE ON messages BEGIN
    INSERT INTO messages_fts(messages_fts, rowid, content, author_username, room_id)
    VALUES ('delete', old.id, old.content, old.author_username, old.room_id);
    INSERT INTO messages_fts(rowid, content, author_username, room_id)
    VALUES (new.id, new.content, new.author_username, new.room_id);
  END`
];

const postgresSchema = [
  `CREATE TABLE IF NOT EXISTS users (
    id VARCHAR(64) PRIMARY KEY, username VARCHAR(32) NOT NULL UNIQUE,
    display_name VARCHAR(160) NOT NULL, created_at VARCHAR(32) NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS rooms (
    id VARCHAR(64) PRIMARY KEY, slug VARCHAR(64) NOT NULL UNIQUE, name VARCHAR(80) NOT NULL,
    project_brief TEXT NOT NULL, created_by VARCHAR(64) NOT NULL REFERENCES users(id), created_at VARCHAR(32) NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS room_members (
    room_id VARCHAR(64) NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    user_id VARCHAR(64) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    role VARCHAR(32) NOT NULL, joined_at VARCHAR(32) NOT NULL, PRIMARY KEY (room_id, user_id)
  )`,
  `CREATE TABLE IF NOT EXISTS agents (
    id VARCHAR(64) PRIMARY KEY, username VARCHAR(32) NOT NULL UNIQUE, display_name VARCHAR(160) NOT NULL,
    provider VARCHAR(16) NOT NULL, base_url TEXT NOT NULL, model VARCHAR(255) NOT NULL,
    api_key_env VARCHAR(128) NOT NULL, system_prompt TEXT NOT NULL, enabled SMALLINT NOT NULL DEFAULT 1,
    created_by VARCHAR(64) NOT NULL REFERENCES users(id), created_at VARCHAR(32) NOT NULL
  )`,
  `CREATE TABLE IF NOT EXISTS room_agents (
    room_id VARCHAR(64) NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    agent_id VARCHAR(64) NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
    position INTEGER NOT NULL DEFAULT 0, added_at VARCHAR(32) NOT NULL, PRIMARY KEY (room_id, agent_id)
  )`,
  `CREATE TABLE IF NOT EXISTS messages (
    id BIGSERIAL PRIMARY KEY, room_id VARCHAR(64) NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    author_type VARCHAR(16) NOT NULL, author_id VARCHAR(64), author_username VARCHAR(32) NOT NULL,
    content TEXT NOT NULL, parent_message_id BIGINT REFERENCES messages(id), ai_depth INTEGER NOT NULL DEFAULT 0,
    created_at VARCHAR(32) NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS messages_room_id_id ON messages(room_id, id)",
  `CREATE TABLE IF NOT EXISTS jobs (
    id BIGSERIAL PRIMARY KEY, room_id VARCHAR(64) NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    source_message_id BIGINT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    agent_id VARCHAR(64) NOT NULL REFERENCES agents(id) ON DELETE CASCADE, depth INTEGER NOT NULL,
    status VARCHAR(16) NOT NULL, error VARCHAR(500), created_at VARCHAR(32) NOT NULL,
    started_at VARCHAR(32), completed_at VARCHAR(32), UNIQUE(source_message_id, agent_id)
  )`,
  "CREATE INDEX IF NOT EXISTS jobs_room_status_id ON jobs(room_id, status, id)",
  `CREATE TABLE IF NOT EXISTS context_summaries (
    id BIGSERIAL PRIMARY KEY, room_id VARCHAR(64) NOT NULL REFERENCES rooms(id) ON DELETE CASCADE,
    start_message_id BIGINT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
    end_message_id BIGINT NOT NULL REFERENCES messages(id) ON DELETE CASCADE, message_count INTEGER NOT NULL,
    summary TEXT NOT NULL, created_at VARCHAR(32) NOT NULL, UNIQUE(room_id, start_message_id, end_message_id)
  )`,
  "CREATE INDEX IF NOT EXISTS context_summaries_room_end ON context_summaries(room_id, end_message_id)",
  `CREATE TABLE IF NOT EXISTS context_runs (
    id BIGSERIAL PRIMARY KEY, job_id BIGINT NOT NULL UNIQUE REFERENCES jobs(id) ON DELETE CASCADE,
    room_id VARCHAR(64) NOT NULL REFERENCES rooms(id) ON DELETE CASCADE, total_messages INTEGER NOT NULL,
    recent_messages INTEGER NOT NULL, retrieved_messages INTEGER NOT NULL, summary_chunks INTEGER NOT NULL,
    included_chars INTEGER NOT NULL, archive_searches INTEGER NOT NULL DEFAULT 0, created_at VARCHAR(32) NOT NULL
  )`,
  "CREATE INDEX IF NOT EXISTS context_runs_room_id ON context_runs(room_id, id DESC)"
];

const mysqlSchema = [
  `CREATE TABLE IF NOT EXISTS users (
    id VARCHAR(64) PRIMARY KEY, username VARCHAR(32) NOT NULL UNIQUE,
    display_name VARCHAR(160) NOT NULL, created_at VARCHAR(32) NOT NULL
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS rooms (
    id VARCHAR(64) PRIMARY KEY, slug VARCHAR(64) NOT NULL UNIQUE, name VARCHAR(80) NOT NULL,
    project_brief TEXT NOT NULL, created_by VARCHAR(64) NOT NULL, created_at VARCHAR(32) NOT NULL,
    CONSTRAINT rooms_created_by_fk FOREIGN KEY (created_by) REFERENCES users(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS room_members (
    room_id VARCHAR(64) NOT NULL, user_id VARCHAR(64) NOT NULL, role VARCHAR(32) NOT NULL,
    joined_at VARCHAR(32) NOT NULL, PRIMARY KEY (room_id, user_id),
    CONSTRAINT room_members_room_fk FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
    CONSTRAINT room_members_user_fk FOREIGN KEY (user_id) REFERENCES users(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS agents (
    id VARCHAR(64) PRIMARY KEY, username VARCHAR(32) NOT NULL UNIQUE, display_name VARCHAR(160) NOT NULL,
    provider VARCHAR(16) NOT NULL, base_url TEXT NOT NULL, model VARCHAR(255) NOT NULL,
    api_key_env VARCHAR(128) NOT NULL, system_prompt TEXT NOT NULL, enabled TINYINT NOT NULL DEFAULT 1,
    created_by VARCHAR(64) NOT NULL, created_at VARCHAR(32) NOT NULL,
    CONSTRAINT agents_created_by_fk FOREIGN KEY (created_by) REFERENCES users(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS room_agents (
    room_id VARCHAR(64) NOT NULL, agent_id VARCHAR(64) NOT NULL, position INTEGER NOT NULL DEFAULT 0,
    added_at VARCHAR(32) NOT NULL, PRIMARY KEY (room_id, agent_id),
    CONSTRAINT room_agents_room_fk FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
    CONSTRAINT room_agents_agent_fk FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS messages (
    id BIGINT AUTO_INCREMENT PRIMARY KEY, room_id VARCHAR(64) NOT NULL, author_type VARCHAR(16) NOT NULL,
    author_id VARCHAR(64), author_username VARCHAR(32) NOT NULL, content TEXT NOT NULL,
    parent_message_id BIGINT, ai_depth INTEGER NOT NULL DEFAULT 0, created_at VARCHAR(32) NOT NULL,
    INDEX messages_room_id_id (room_id, id), INDEX messages_parent_id (parent_message_id),
    CONSTRAINT messages_room_fk FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
    CONSTRAINT messages_parent_fk FOREIGN KEY (parent_message_id) REFERENCES messages(id)
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS jobs (
    id BIGINT AUTO_INCREMENT PRIMARY KEY, room_id VARCHAR(64) NOT NULL, source_message_id BIGINT NOT NULL,
    agent_id VARCHAR(64) NOT NULL, depth INTEGER NOT NULL, status VARCHAR(16) NOT NULL, error VARCHAR(500),
    created_at VARCHAR(32) NOT NULL, started_at VARCHAR(32), completed_at VARCHAR(32),
    UNIQUE KEY jobs_source_agent (source_message_id, agent_id), INDEX jobs_room_status_id (room_id, status, id),
    CONSTRAINT jobs_room_fk FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
    CONSTRAINT jobs_source_fk FOREIGN KEY (source_message_id) REFERENCES messages(id) ON DELETE CASCADE,
    CONSTRAINT jobs_agent_fk FOREIGN KEY (agent_id) REFERENCES agents(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS context_summaries (
    id BIGINT AUTO_INCREMENT PRIMARY KEY, room_id VARCHAR(64) NOT NULL, start_message_id BIGINT NOT NULL,
    end_message_id BIGINT NOT NULL, message_count INTEGER NOT NULL, summary TEXT NOT NULL, created_at VARCHAR(32) NOT NULL,
    UNIQUE KEY context_summaries_range (room_id, start_message_id, end_message_id),
    INDEX context_summaries_room_end (room_id, end_message_id),
    CONSTRAINT context_summaries_room_fk FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE,
    CONSTRAINT context_summaries_start_fk FOREIGN KEY (start_message_id) REFERENCES messages(id) ON DELETE CASCADE,
    CONSTRAINT context_summaries_end_fk FOREIGN KEY (end_message_id) REFERENCES messages(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  `CREATE TABLE IF NOT EXISTS context_runs (
    id BIGINT AUTO_INCREMENT PRIMARY KEY, job_id BIGINT NOT NULL UNIQUE, room_id VARCHAR(64) NOT NULL,
    total_messages INTEGER NOT NULL, recent_messages INTEGER NOT NULL, retrieved_messages INTEGER NOT NULL,
    summary_chunks INTEGER NOT NULL, included_chars INTEGER NOT NULL, archive_searches INTEGER NOT NULL DEFAULT 0,
    created_at VARCHAR(32) NOT NULL, INDEX context_runs_room_id (room_id, id),
    CONSTRAINT context_runs_job_fk FOREIGN KEY (job_id) REFERENCES jobs(id) ON DELETE CASCADE,
    CONSTRAINT context_runs_room_fk FOREIGN KEY (room_id) REFERENCES rooms(id) ON DELETE CASCADE
  ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`
];

export class AppDatabase {
  readonly client: SqlDatabase["client"];

  private constructor(private readonly sql: SqlDatabase) {
    this.client = sql.client;
  }

  static async create(config: DatabaseConfig | string): Promise<AppDatabase> {
    const resolved = typeof config === "string" ? { client: "sqlite" as const, path: config } : config;
    const sql = await openSqlDatabase(resolved);
    const database = new AppDatabase(sql);
    try {
      await database.migrate();
      await database.initializeSearchIndex();
      await database.seed();
      return database;
    } catch (error) {
      await sql.close();
      throw error;
    }
  }

  async close(): Promise<void> {
    await this.sql.close();
  }

  private async migrate(): Promise<void> {
    const schema = this.client === "sqlite" ? sqliteSchema : this.client === "postgres" ? postgresSchema : mysqlSchema;
    for (const statement of schema) await this.sql.exec(statement);
  }

  private async initializeSearchIndex(): Promise<void> {
    if (this.client !== "sqlite") return;
    const initialized = await this.sql.query("SELECT value FROM app_meta WHERE key = 'messages_fts_initialized'");
    if (initialized[0]) return;
    await this.sql.run("INSERT INTO messages_fts(messages_fts) VALUES ('rebuild')");
    await this.sql.run("INSERT INTO app_meta(key, value) VALUES ('messages_fts_initialized', ?)", [now()]);
  }

  private ignoreInsert(sql: string, conflictColumn = "id"): string {
    return this.client === "mysql"
      ? `${sql} ON DUPLICATE KEY UPDATE ${conflictColumn} = ${conflictColumn}`
      : `${sql} ON CONFLICT DO NOTHING`;
  }

  private async seed(): Promise<void> {
    const createdAt = now();
    await this.sql.run(this.ignoreInsert("INSERT INTO users VALUES (?, ?, ?, ?)"), ["user-sam", "sam", "Sam", createdAt]);
    await this.sql.run(this.ignoreInsert("INSERT INTO rooms VALUES (?, ?, ?, ?, ?, ?)"), [
      "room-studio", "product-studio", "Product studio",
      "Design and ship SamIsip: a focused room where people and AI collaborators can reason together without losing project context.",
      "user-sam", createdAt
    ]);
    await this.sql.run(this.ignoreInsert("INSERT INTO room_members VALUES (?, ?, ?, ?)", "room_id"), ["room-studio", "user-sam", "owner", createdAt]);
    await this.sql.run(this.ignoreInsert("INSERT INTO agents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"), [
      "agent-sol", "ai-sol", "Sol", "openai", "https://api.openai.com/v1", "gpt-4.1-mini", "OPENAI_API_KEY",
      "Be the implementation-focused collaborator. Make concrete proposals, surface tradeoffs, and keep responses compact.", 1, "user-sam", createdAt
    ]);
    await this.sql.run(this.ignoreInsert("INSERT INTO agents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"), [
      "agent-claude", "ai-claude", "Claude", "anthropic", "https://api.anthropic.com/v1", "claude-sonnet-4-5", "ANTHROPIC_API_KEY",
      "Be the critical product collaborator. Test assumptions, synthesize the discussion, and suggest the next decision.", 1, "user-sam", createdAt
    ]);
    await this.sql.run(this.ignoreInsert("INSERT INTO room_agents VALUES (?, ?, ?, ?)", "room_id"), ["room-studio", "agent-sol", 0, createdAt]);
    await this.sql.run(this.ignoreInsert("INSERT INTO room_agents VALUES (?, ?, ?, ?)", "room_id"), ["room-studio", "agent-claude", 1, createdAt]);
    const count = (await this.sql.query("SELECT COUNT(*) AS count FROM messages WHERE room_id = ?", ["room-studio"]))[0];
    if (Number(count?.count) === 0) {
      await this.insertMessage({
        roomId: "room-studio", authorType: "system", authorId: null, authorUsername: "SamIsip",
        content: "This room keeps the project brief and full discussion history. Mention @ai-sol, @ai-claude, or @all-ai when you want a model turn.",
        parentMessageId: null, aiDepth: 0
      });
    }
    const sample = await this.sql.query("SELECT 1 FROM messages WHERE room_id = ? AND content LIKE ? LIMIT 1", ["room-studio", "The smallest useful loop%"]);
    if (!sample[0]) {
      const examples: Array<Omit<Message, "id" | "createdAt" | "roomId">> = [
        {
          authorType: "human", authorId: "user-sam", authorUsername: "sam",
          content: "We need the first version to feel like a real project room, not a model switcher. What is the smallest useful collaboration loop?",
          parentMessageId: null, aiDepth: 0
        },
        {
          authorType: "agent", authorId: "agent-sol", authorUsername: "ai-sol",
          content: "The smallest useful loop is: write the brief once, discuss normally, mention a model only when it has a job, and keep its reply in the same durable transcript. Queue state should be visible beside the discussion.",
          parentMessageId: null, aiDepth: 1
        },
        {
          authorType: "agent", authorId: "agent-claude", authorUsername: "ai-claude",
          content: "The product risk is uncontrolled participation. Explicit mentions and a depth-limited handoff make the room understandable: people can see who was asked, in what order, and why another model joined.",
          parentMessageId: null, aiDepth: 1
        },
        {
          authorType: "human", authorId: "user-sam", authorUsername: "sam",
          content: "Decision: keep human conversation quiet by default. @all-ai is deliberate fan-out, and named mentions are the normal way to request a model turn.",
          parentMessageId: null, aiDepth: 0
        },
        {
          authorType: "agent", authorId: "agent-sol", authorUsername: "ai-sol",
          content: "That gives us a clean MVP boundary. Persist rooms, messages, model definitions, and jobs; execute one model at a time per room so later collaborators can build on earlier replies.",
          parentMessageId: null, aiDepth: 1
        }
      ];
      for (const example of examples) await this.insertMessage({ roomId: "room-studio", ...example });
    }
    await this.sql.run("UPDATE jobs SET status = 'queued', started_at = NULL WHERE status = 'running'");
  }

  async upsertUser(username: string, displayName: string): Promise<User> {
    const cleanUsername = this.cleanUsername(username);
    const existing = (await this.sql.query("SELECT * FROM users WHERE LOWER(username) = LOWER(?)", [cleanUsername]))[0];
    if (existing) {
      await this.sql.run("UPDATE users SET display_name = ? WHERE id = ?", [displayName.trim(), String(existing.id)]);
      return this.mapUser({ ...existing, display_name: displayName.trim() });
    }
    const user: User = { id: randomUUID(), username: cleanUsername, displayName: displayName.trim(), createdAt: now() };
    await this.sql.run("INSERT INTO users VALUES (?, ?, ?, ?)", [user.id, user.username, user.displayName, user.createdAt]);
    return user;
  }

  async getUser(userId: string): Promise<User> {
    const row = (await this.sql.query("SELECT * FROM users WHERE id = ?", [userId]))[0];
    if (!row) throw new Error("User not found.");
    return this.mapUser(row);
  }

  async listRooms(): Promise<RoomSummary[]> {
    const rows = await this.sql.query(`SELECT * FROM (
      SELECT r.*,
        (SELECT content FROM messages m WHERE m.room_id = r.id ORDER BY m.id DESC LIMIT 1) AS last_message,
        (SELECT created_at FROM messages m WHERE m.room_id = r.id ORDER BY m.id DESC LIMIT 1) AS last_message_at,
        (SELECT COUNT(*) FROM room_members rm WHERE rm.room_id = r.id) AS member_count,
        (SELECT COUNT(*) FROM room_agents ra WHERE ra.room_id = r.id) AS agent_count
      FROM rooms r
    ) room_summaries ORDER BY COALESCE(last_message_at, created_at) DESC
    `);
    return rows.map((row) => ({
      room: this.mapRoom(row), lastMessage: row.last_message as string | null,
      lastMessageAt: row.last_message_at as string | null,
      memberCount: Number(row.member_count), agentCount: Number(row.agent_count)
    }));
  }

  async createRoom(name: string, projectBrief: string, userId: string): Promise<Room> {
    const cleanName = name.trim();
    if (cleanName.length < 2 || cleanName.length > 80) throw new Error("Room name must be 2 to 80 characters.");
    const baseSlug = slugify(cleanName) || "room";
    let slug = baseSlug;
    let suffix = 2;
    while ((await this.sql.query("SELECT 1 FROM rooms WHERE slug = ?", [slug]))[0]) slug = `${baseSlug}-${suffix++}`;
    const room: Room = { id: randomUUID(), slug, name: cleanName, projectBrief: projectBrief.trim(), createdBy: userId, createdAt: now() };
    await this.sql.run("INSERT INTO rooms VALUES (?, ?, ?, ?, ?, ?)", [room.id, room.slug, room.name, room.projectBrief, room.createdBy, room.createdAt]);
    await this.joinRoom(room.id, userId, "owner");
    return room;
  }

  async joinRoom(roomId: string, userId: string, role = "member"): Promise<void> {
    await this.sql.run(this.ignoreInsert("INSERT INTO room_members VALUES (?, ?, ?, ?)", "room_id"), [roomId, userId, role, now()]);
  }

  async updateRoomBrief(roomId: string, projectBrief: string): Promise<Room> {
    await this.sql.run("UPDATE rooms SET project_brief = ? WHERE id = ?", [projectBrief.trim(), roomId]);
    return this.getRoom(roomId);
  }

  async getRoom(roomId: string): Promise<Room> {
    const row = (await this.sql.query("SELECT * FROM rooms WHERE id = ?", [roomId]))[0];
    if (!row) throw new Error("Room not found.");
    return this.mapRoom(row);
  }

  async getSnapshot(roomId: string): Promise<RoomSnapshot> {
    const [messageRows, memberRows, agents, jobRows, room, contextStatus] = await Promise.all([
      this.sql.query("SELECT * FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT 200", [roomId]),
      this.sql.query(`SELECT u.* FROM users u JOIN room_members rm ON rm.user_id = u.id
        WHERE rm.room_id = ? ORDER BY rm.joined_at`, [roomId]),
      this.listRoomAgents(roomId),
      this.sql.query(`SELECT j.*, a.username AS agent_username FROM jobs j JOIN agents a ON a.id = j.agent_id
        WHERE j.room_id = ? ORDER BY j.id DESC LIMIT 20`, [roomId]),
      this.getRoom(roomId),
      this.getContextStatus(roomId)
    ]);
    return {
      room,
      messages: messageRows.reverse().map((row) => this.mapMessage(row)),
      members: memberRows.map((row) => this.mapUser(row)),
      agents: agents.map((agent) => ({ ...agent, configured: agentConfigured(agent) })),
      jobs: jobRows.map((row) => this.mapJob(row)),
      contextStatus
    };
  }

  async addAgent(input: {
    roomId: string; username: string; displayName: string; provider: Provider; baseUrl: string;
    model: string; apiKeyEnv: string; systemPrompt: string; createdBy: string;
  }): Promise<Agent> {
    const username = this.cleanUsername(input.username);
    if (!username.startsWith("ai-")) throw new Error("AI usernames must start with ai-.");
    const url = new URL(input.baseUrl);
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("Model URL must use HTTP or HTTPS.");
    const apiKeyEnv = input.apiKeyEnv.trim();
    if (apiKeyEnv && !/^[A-Z][A-Z0-9_]*$/.test(apiKeyEnv)) throw new Error("API key environment variable is invalid.");
    if (!apiKeyEnv && !isKeylessModelUrlAllowed(url.toString())) {
      throw new Error("A key environment variable is required unless the model URL uses loopback, a private LAN address, or an origin listed in KEYLESS_MODEL_ORIGINS.");
    }
    const agent: Agent = {
      id: randomUUID(), username, displayName: input.displayName.trim(), provider: input.provider,
      baseUrl: url.toString().replace(/\/$/, ""), model: input.model.trim(), apiKeyEnv,
      systemPrompt: input.systemPrompt.trim(), enabled: true, createdBy: input.createdBy, createdAt: now()
    };
    await this.sql.run("INSERT INTO agents VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)", [
      agent.id, agent.username, agent.displayName, agent.provider, agent.baseUrl, agent.model,
      agent.apiKeyEnv, agent.systemPrompt, 1, agent.createdBy, agent.createdAt
    ]);
    const positionRow = (await this.sql.query("SELECT COALESCE(MAX(position), -1) + 1 AS position FROM room_agents WHERE room_id = ?", [input.roomId]))[0];
    const position = Number(positionRow?.position ?? 0);
    await this.sql.run("INSERT INTO room_agents VALUES (?, ?, ?, ?)", [input.roomId, agent.id, position, now()]);
    return { ...agent, position, configured: agentConfigured(agent) };
  }

  async listRoomAgents(roomId: string): Promise<Agent[]> {
    const rows = await this.sql.query(`SELECT a.*, ra.position FROM agents a JOIN room_agents ra ON ra.agent_id = a.id
      WHERE ra.room_id = ? ORDER BY ra.position, a.created_at`, [roomId]);
    return rows.map((row) => this.mapAgent(row));
  }

  async getAgent(agentId: string): Promise<Agent> {
    const row = (await this.sql.query("SELECT * FROM agents WHERE id = ?", [agentId]))[0];
    if (!row) throw new Error("Agent not found.");
    return this.mapAgent(row);
  }

  async insertMessage(input: Omit<Message, "id" | "createdAt">): Promise<Message> {
    const createdAt = now();
    const id = await this.sql.insert(`INSERT INTO messages
      (room_id, author_type, author_id, author_username, content, parent_message_id, ai_depth, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)`, [
      input.roomId, input.authorType, input.authorId, input.authorUsername, input.content.trim(),
      input.parentMessageId, input.aiDepth, createdAt
    ]);
    return { ...input, id, createdAt };
  }

  async getMessage(messageId: number): Promise<Message> {
    const row = (await this.sql.query("SELECT * FROM messages WHERE id = ?", [messageId]))[0];
    if (!row) throw new Error("Message not found.");
    return this.mapMessage(row);
  }

  async countMessages(roomId: string): Promise<number> {
    const row = (await this.sql.query("SELECT COUNT(*) AS count FROM messages WHERE room_id = ?", [roomId]))[0];
    return Number(row?.count ?? 0);
  }

  async listRecentMessages(roomId: string, limit: number): Promise<Message[]> {
    const rows = await this.sql.query("SELECT * FROM messages WHERE room_id = ? ORDER BY id DESC LIMIT ?", [roomId, limit]);
    return rows.reverse().map((row) => this.mapMessage(row));
  }

  async listMessagesForSummary(roomId: string, afterId: number, beforeId: number, limit: number): Promise<Message[]> {
    const rows = await this.sql.query(`SELECT * FROM messages
      WHERE room_id = ? AND id > ? AND id < ? ORDER BY id LIMIT ?`, [roomId, afterId, beforeId, limit]);
    return rows.map((row) => this.mapMessage(row));
  }

  async getLatestSummaryEndMessageId(roomId: string): Promise<number> {
    const row = (await this.sql.query("SELECT COALESCE(MAX(end_message_id), 0) AS id FROM context_summaries WHERE room_id = ?", [roomId]))[0];
    return Number(row?.id ?? 0);
  }

  async insertContextSummary(roomId: string, startMessageId: number, endMessageId: number, messageCount: number, summary: string): Promise<ContextSummary> {
    const createdAt = now();
    await this.sql.run(this.ignoreInsert(`INSERT INTO context_summaries
      (room_id, start_message_id, end_message_id, message_count, summary, created_at) VALUES (?, ?, ?, ?, ?, ?)`),
    [roomId, startMessageId, endMessageId, messageCount, summary, createdAt]);
    const row = (await this.sql.query(`SELECT * FROM context_summaries
      WHERE room_id = ? AND start_message_id = ? AND end_message_id = ?`, [roomId, startMessageId, endMessageId]))[0];
    if (!row) throw new Error("Context summary was not saved.");
    return this.mapContextSummary(row);
  }

  async listContextSummaries(roomId: string): Promise<ContextSummary[]> {
    const rows = await this.sql.query("SELECT * FROM context_summaries WHERE room_id = ? ORDER BY start_message_id", [roomId]);
    return rows.map((row) => this.mapContextSummary(row));
  }

  async searchMessages(roomId: string, query: string, limit: number, beforeMessageId: number): Promise<Message[]> {
    const terms = searchTerms(query);
    if (terms.length === 0) return [];
    if (this.client === "sqlite") {
      const ftsQuery = terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(" OR ");
      try {
        const rows = await this.sql.query(`SELECT m.* FROM messages_fts
          JOIN messages m ON m.id = messages_fts.rowid
          WHERE messages_fts MATCH ? AND m.room_id = ? AND m.id < ?
          ORDER BY bm25(messages_fts), m.id DESC LIMIT ?`, [ftsQuery, roomId, beforeMessageId, limit]);
        return rows.map((row) => this.mapMessage(row));
      } catch {
        // Fall through to the portable term-ranked search if FTS5 is unavailable.
      }
    }
    const conditions = terms.map(() => "(LOWER(content) LIKE ? OR LOWER(author_username) LIKE ?)").join(" OR ");
    const patterns = terms.flatMap((term) => [`%${term}%`, `%${term}%`]);
    const candidateLimit = Math.max(200, limit * 20);
    const rows = await this.sql.query(`SELECT * FROM messages WHERE room_id = ? AND id < ?
      AND (${conditions}) ORDER BY id DESC LIMIT ?`, [roomId, beforeMessageId, ...patterns, candidateLimit]);
    return rows.map((row) => this.mapMessage(row)).map((message) => ({
      message,
      score: terms.reduce((score, term) => score
        + (message.content.toLowerCase().includes(term) ? 2 : 0)
        + (message.authorUsername.toLowerCase().includes(term) ? 1 : 0), 0)
    })).filter((item) => item.score > 0)
      .sort((a, b) => b.score - a.score || b.message.id - a.message.id)
      .slice(0, limit).map((item) => item.message);
  }

  async recordContextRun(jobId: number, roomId: string, input: {
    totalMessages: number; recentMessages: number; retrievedMessages: number; summaryChunks: number;
    includedChars: number; archiveSearches: number;
  }): Promise<ContextRun> {
    const createdAt = now();
    const values: SqlValue[] = [
      input.totalMessages, input.recentMessages, input.retrievedMessages, input.summaryChunks,
      input.includedChars, input.archiveSearches, createdAt, jobId
    ];
    const updated = await this.sql.run(`UPDATE context_runs SET total_messages = ?, recent_messages = ?,
      retrieved_messages = ?, summary_chunks = ?, included_chars = ?, archive_searches = ?, created_at = ?
      WHERE job_id = ?`, values);
    if (updated.changes === 0) {
      await this.sql.run(this.ignoreInsert(`INSERT INTO context_runs
        (job_id, room_id, total_messages, recent_messages, retrieved_messages, summary_chunks, included_chars, archive_searches, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`), [
        jobId, roomId, input.totalMessages, input.recentMessages, input.retrievedMessages,
        input.summaryChunks, input.includedChars, input.archiveSearches, createdAt
      ]);
    }
    const row = (await this.sql.query("SELECT * FROM context_runs WHERE job_id = ?", [jobId]))[0];
    if (!row) throw new Error("Context run was not saved.");
    return this.mapContextRun(row);
  }

  async getContextStatus(roomId: string): Promise<ContextStatus> {
    const [messages, summaries, lastRuns] = await Promise.all([
      this.sql.query("SELECT COUNT(*) AS count, COALESCE(SUM(LENGTH(content)), 0) AS chars FROM messages WHERE room_id = ?", [roomId]),
      this.sql.query("SELECT COUNT(*) AS count, COALESCE(SUM(message_count), 0) AS messages FROM context_summaries WHERE room_id = ?", [roomId]),
      this.sql.query("SELECT * FROM context_runs WHERE room_id = ? ORDER BY id DESC LIMIT 1", [roomId])
    ]);
    return {
      fullMessageCount: Number(messages[0]?.count ?? 0), fullMessageChars: Number(messages[0]?.chars ?? 0),
      summaryChunkCount: Number(summaries[0]?.count ?? 0), summarizedMessageCount: Number(summaries[0]?.messages ?? 0),
      lastRun: lastRuns[0] ? this.mapContextRun(lastRuns[0]) : null
    };
  }

  async enqueueJob(roomId: string, sourceMessageId: number, agentId: string, depth: number): Promise<Job | null> {
    const createdAt = now();
    const result = await this.sql.run(this.ignoreInsert(`INSERT INTO jobs
      (room_id, source_message_id, agent_id, depth, status, created_at) VALUES (?, ?, ?, ?, 'queued', ?)`),
    [roomId, sourceMessageId, agentId, depth, createdAt]);
    if (result.changes === 0) return null;
    const row = (await this.sql.query(`SELECT j.*, a.username AS agent_username FROM jobs j
      JOIN agents a ON a.id = j.agent_id WHERE j.source_message_id = ? AND j.agent_id = ?`, [sourceMessageId, agentId]))[0];
    if (!row) throw new Error("Queued job was not found.");
    return this.mapJob(row);
  }

  async claimNextJob(roomId: string): Promise<Job | null> {
    return this.sql.transaction(async (connection) => {
      const lock = connection.client === "sqlite" ? "" : " FOR UPDATE";
      const row = (await connection.query(`SELECT id FROM jobs WHERE room_id = ? AND status = 'queued' ORDER BY id LIMIT 1${lock}`, [roomId]))[0];
      if (!row) return null;
      const id = Number(row.id);
      const updated = await connection.run("UPDATE jobs SET status = 'running', started_at = ? WHERE id = ? AND status = 'queued'", [now(), id]);
      return updated.changes === 0 ? null : this.getJob(id, connection);
    });
  }

  async completeJob(jobId: number): Promise<Job> {
    await this.sql.run("UPDATE jobs SET status = 'completed', completed_at = ?, error = NULL WHERE id = ?", [now(), jobId]);
    return this.getJob(jobId);
  }

  async failJob(jobId: number, error: string): Promise<Job> {
    await this.sql.run("UPDATE jobs SET status = 'failed', completed_at = ?, error = ? WHERE id = ?", [now(), error.slice(0, 500), jobId]);
    return this.getJob(jobId);
  }

  async listQueuedRooms(): Promise<string[]> {
    const rows = await this.sql.query("SELECT DISTINCT room_id FROM jobs WHERE status = 'queued'");
    return rows.map((row) => String(row.room_id));
  }

  private async getJob(jobId: number, connection: SqlConnection = this.sql): Promise<Job> {
    const row = (await connection.query(`SELECT j.*, a.username AS agent_username FROM jobs j
      JOIN agents a ON a.id = j.agent_id WHERE j.id = ?`, [jobId]))[0];
    if (!row) throw new Error("Job not found.");
    return this.mapJob(row);
  }

  private cleanUsername(value: string): string {
    const username = value.toLowerCase().trim().replace(/^@/, "");
    if (!/^[a-z0-9][a-z0-9-]{1,31}$/.test(username)) throw new Error("Username must be 2 to 32 lowercase letters, numbers, or hyphens.");
    return username;
  }

  private mapUser(row: Record<string, unknown>): User {
    return { id: String(row.id), username: String(row.username), displayName: String(row.display_name), createdAt: String(row.created_at) };
  }

  private mapRoom(row: Record<string, unknown>): Room {
    return {
      id: String(row.id), slug: String(row.slug), name: String(row.name), projectBrief: String(row.project_brief),
      createdBy: String(row.created_by), createdAt: String(row.created_at)
    };
  }

  private mapAgent(row: Record<string, unknown>): Agent {
    const agent: Agent = {
      id: String(row.id), username: String(row.username), displayName: String(row.display_name), provider: row.provider as Provider,
      baseUrl: String(row.base_url), model: String(row.model), apiKeyEnv: String(row.api_key_env), systemPrompt: String(row.system_prompt),
      enabled: Number(row.enabled) !== 0, createdBy: String(row.created_by), createdAt: String(row.created_at)
    };
    return row.position === undefined ? agent : { ...agent, position: Number(row.position) };
  }

  private mapMessage(row: Record<string, unknown>): Message {
    return {
      id: Number(row.id), roomId: String(row.room_id), authorType: row.author_type as Message["authorType"],
      authorId: row.author_id === null ? null : String(row.author_id), authorUsername: String(row.author_username),
      content: String(row.content), parentMessageId: row.parent_message_id === null ? null : Number(row.parent_message_id),
      aiDepth: Number(row.ai_depth), createdAt: String(row.created_at)
    };
  }

  private mapJob(row: Record<string, unknown>): Job {
    const job: Job = {
      id: Number(row.id), roomId: String(row.room_id), sourceMessageId: Number(row.source_message_id), agentId: String(row.agent_id),
      depth: Number(row.depth), status: row.status as Job["status"], error: row.error === null ? null : String(row.error),
      createdAt: String(row.created_at), startedAt: row.started_at === null ? null : String(row.started_at),
      completedAt: row.completed_at === null ? null : String(row.completed_at)
    };
    return row.agent_username === undefined ? job : { ...job, agentUsername: String(row.agent_username) };
  }

  private mapContextSummary(row: Record<string, unknown>): ContextSummary {
    return {
      id: Number(row.id), roomId: String(row.room_id), startMessageId: Number(row.start_message_id),
      endMessageId: Number(row.end_message_id), messageCount: Number(row.message_count),
      summary: String(row.summary), createdAt: String(row.created_at)
    };
  }

  private mapContextRun(row: Record<string, unknown>): ContextRun {
    return {
      id: Number(row.id), jobId: Number(row.job_id), roomId: String(row.room_id), totalMessages: Number(row.total_messages),
      recentMessages: Number(row.recent_messages), retrievedMessages: Number(row.retrieved_messages),
      summaryChunks: Number(row.summary_chunks), includedChars: Number(row.included_chars),
      archiveSearches: Number(row.archive_searches), createdAt: String(row.created_at)
    };
  }
}
