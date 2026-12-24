import { ChatRepository } from "../repositories/chat.repo.ts";
import { RealtimeService } from "../realtime/supabase-realtime.ts";
import { NotificationRepository } from "../repositories/notification.repo.ts";
import { UserRepository } from "../repositories/user.repo.ts";
import { AuditRepository } from "../repositories/audit.repo.ts";
import { ActivityRepository } from "../repositories/activity.repo.ts";
import { getDb } from "../db/kysely.ts";
import { getAuthContext, requireProjectAccess, requireRole } from "../policies/rbac.ts";
import { SendChatMessageSchema } from "../schemas/index.ts";

async function assertChannelAccess(callerUserId: string, channelId: string) {
  const db = getDb();
  const channel = await db
    .selectFrom("channels")
    .select(["id", "name", "project_id"])
    .where("id", "=", channelId)
    .executeTakeFirst();

  if (channel?.project_id) {
    const ctx = await getAuthContext(callerUserId);
    await requireProjectAccess(ctx, channel.project_id);
  }
  return channel;
}

export const ChatService = {
  async listChannels(callerUserId?: string) {
    const channels = await ChatRepository.listChannels(callerUserId);
    if (!callerUserId) return channels;

    const ctx = await getAuthContext(callerUserId);
    if (ctx.role === "super_admin" || ctx.role === "faculty" || ctx.role === "lead") {
      return channels;
    }

    const db = getDb();
    const channelRows = await db
      .selectFrom("channels")
      .select(["id", "project_id"])
      .execute();
    const memberships = await db
      .selectFrom("project_members")
      .select(["project_id"])
      .where("user_id", "=", callerUserId)
      .execute();
    const allowedProjects = new Set(memberships.map((m) => m.project_id));
    const channelProjectMap = new Map(channelRows.map((c) => [c.id, c.project_id]));

    return channels.filter((ch) => {
      const projectId = channelProjectMap.get(ch.id);
      return !projectId || allowedProjects.has(projectId);
    });
  },

  async listMessages(channelId: string, callerUserId?: string) {
    if (callerUserId) {
      await assertChannelAccess(callerUserId, channelId);
    }
    return ChatRepository.listMessages(channelId);
  },

  async sendMessage(callerUserId: string, rawInput: unknown) {
    const data = SendChatMessageSchema.parse(rawInput);
    const channel = await assertChannelAccess(callerUserId, data.channelId);
    const msgId = `m-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;

    const message = await ChatRepository.createMessage({
      id: msgId,
      channelId: data.channelId,
      authorId: callerUserId,
      body: data.body,
    });

    // Broadcast message via realtime
    await RealtimeService.publish({
      channel: `chat:${data.channelId}`,
      event: "new_message",
      payload: message,
    });

    // Send in-app notification to authorized recipients for the topbar bell bar
    try {
      const author = await UserRepository.findById(callerUserId);
      const authorName = author?.name || "Team Member";
      const channelName = channel?.name || data.channelId;

      const allUsers = await UserRepository.listAll();
      let allowedRecipientIds: Set<string> | null = null;
      if (channel?.project_id) {
        const db = getDb();
        const projectMembers = await db
          .selectFrom("project_members")
          .select(["user_id"])
          .where("project_id", "=", channel.project_id)
          .execute();
        allowedRecipientIds = new Set(projectMembers.map((m) => m.user_id));
        for (const u of allUsers) {
          if (u.role === "super_admin" || u.role === "faculty" || u.role === "lead") {
            allowedRecipientIds.add(u.user_id);
          }
        }
      }

      const recipients = allUsers.filter(
        (u) =>
          u.user_id !== callerUserId &&
          (!allowedRecipientIds || allowedRecipientIds.has(u.user_id)),
      );

      for (const r of recipients) {
        await NotificationRepository.create({
          id: `msg-${Date.now()}-${r.user_id.slice(0, 8)}-${Math.random().toString(36).slice(2, 6)}`,
          userId: r.user_id,
          kind: "mention",
          title: `New message in #${channelName}`,
          body: `${authorName}: ${data.body.length > 70 ? data.body.slice(0, 67) + "..." : data.body}`,
          href: "/chat",
        });
      }
    } catch (notifErr) {
      console.error("Failed to fan out message notifications:", notifErr);
    }

    return message;
  },

  async markRead(callerUserId: string, channelId: string) {
    await assertChannelAccess(callerUserId, channelId);
    return ChatRepository.markRead(channelId, callerUserId);
  },

  async clearMessages(callerUserId: string, options?: { channelId?: string; all?: boolean }) {
    const ctx = await getAuthContext(callerUserId);
    requireRole(ctx, ["super_admin"]);

    await ChatRepository.clearMessages(options);

    // Broadcast clear event via realtime
    await RealtimeService.publish({
      channel: options?.all ? "chat:all" : `chat:${options?.channelId}`,
      event: "chat_cleared",
      payload: {
        clearedBy: callerUserId,
        channelId: options?.all ? null : options?.channelId,
        all: Boolean(options?.all),
      },
    });

    await AuditRepository.log({
      id: `audit-${Date.now()}`,
      actorId: callerUserId,
      action: "chat_cleared",
      targetType: "chat",
      targetId: options?.all ? "all" : (options?.channelId || "team-portal"),
      metadataJson: options || {},
    });

    await ActivityRepository.create({
      id: `act-${Date.now()}`,
      actorId: callerUserId,
      kind: "blocker",
      text: options?.all
        ? "cleared all chat history for everyone"
        : `cleared #${options?.channelId || "team-portal"} chat history`,
      projectId: null,
    });

    return { success: true };
  },
};
