import type { AppDatabase } from "./db.js";
import { ContextManager, parseHistorySearch } from "./context.js";
import type { EventHub } from "./events.js";
import type { ProviderClient } from "./providers.js";
import type { ContextPlan, Message } from "./types.js";

export const parseMentions = (content: string): Set<string> => {
  const names = new Set<string>();
  for (const match of content.matchAll(/(^|[^a-z0-9_-])@([a-z0-9][a-z0-9-]{1,31})\b/gi)) {
    const name = match[2]?.toLowerCase();
    if (name) names.add(name);
  }
  return names;
};

export class QueueManager {
  private readonly activeRooms = new Set<string>();

  constructor(
    private readonly db: AppDatabase,
    private readonly events: EventHub,
    private readonly providers: ProviderClient,
    private readonly maxDepth: number,
    private readonly maxContextChars: number,
    private readonly context: ContextManager = new ContextManager(db)
  ) {}

  async resume(): Promise<void> {
    for (const roomId of await this.db.listQueuedRooms()) this.kick(roomId);
  }

  async dispatch(message: Message): Promise<number> {
    if (message.aiDepth >= this.maxDepth) return 0;
    const mentions = parseMentions(message.content);
    const agents = (await this.db.listRoomAgents(message.roomId)).filter((agent) => agent.enabled && agent.id !== message.authorId);
    const targets = mentions.has("all-ai") ? agents : agents.filter((agent) => mentions.has(agent.username));
    let queued = 0;
    for (const agent of targets) {
      const job = await this.db.enqueueJob(message.roomId, message.id, agent.id, message.aiDepth + 1);
      if (!job) continue;
      queued += 1;
      this.events.publish({ type: "job.updated", roomId: message.roomId, data: job });
    }
    if (queued > 0) this.kick(message.roomId);
    return queued;
  }

  private kick(roomId: string): void {
    if (this.activeRooms.has(roomId)) return;
    this.activeRooms.add(roomId);
    queueMicrotask(() => void this.runRoom(roomId));
  }

  private async runRoom(roomId: string): Promise<void> {
    try {
      for (;;) {
        const job = await this.db.claimNextJob(roomId);
        if (!job) return;
        this.events.publish({ type: "job.updated", roomId, data: job });
        try {
          const [agent, room, collaborators] = await Promise.all([
            this.db.getAgent(job.agentId),
            this.db.getRoom(roomId),
            this.db.listRoomAgents(roomId)
          ]);
          const plan = await this.context.build(room, job.sourceMessageId, this.maxContextChars);
          await this.recordContext(job.id, roomId, plan, 0, 0);
          let response = await this.providers.generate(agent, room, plan, collaborators);
          const historyQuery = parseHistorySearch(response);
          if (historyQuery) {
            const includedIds = new Set([...plan.recentMessages, ...plan.retrievedMessages].map((message) => message.id));
            const results = await this.context.searchFullHistory(roomId, historyQuery, includedIds);
            const extraChars = results.reduce((total, message) => total + message.content.length + message.authorUsername.length + 20, 0);
            await this.recordContext(job.id, roomId, plan, 1, results.length, extraChars);
            response = await this.providers.generate(agent, room, plan, collaborators, { query: historyQuery, results });
          }
          const message = await this.db.insertMessage({
            roomId,
            authorType: "agent",
            authorId: agent.id,
            authorUsername: agent.username,
            content: response,
            parentMessageId: job.sourceMessageId,
            aiDepth: job.depth
          });
          this.events.publish({ type: "message.created", roomId, data: message });
          this.events.publish({ type: "job.updated", roomId, data: await this.db.completeJob(job.id) });
          await this.dispatch(message);
        } catch (error) {
          const message = error instanceof Error ? error.message : "Unknown model error.";
          this.events.publish({ type: "job.updated", roomId, data: await this.db.failJob(job.id, message) });
        }
      }
    } finally {
      this.activeRooms.delete(roomId);
      if ((await this.db.listQueuedRooms()).includes(roomId)) this.kick(roomId);
    }
  }

  private async recordContext(jobId: number, roomId: string, plan: ContextPlan, archiveSearches: number, extraRetrieved: number, extraChars = 0): Promise<void> {
    await this.db.recordContextRun(jobId, roomId, {
      totalMessages: plan.totalMessages,
      recentMessages: plan.recentMessages.length,
      retrievedMessages: plan.retrievedMessages.length + extraRetrieved,
      summaryChunks: plan.summaries.length,
      includedChars: plan.includedChars + extraChars,
      archiveSearches
    });
  }
}
