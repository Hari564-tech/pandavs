import { TaskRepository } from "@/server/repositories/task.repo";
import { NotificationRepository } from "@/server/repositories/notification.repo";
import { ActivityRepository } from "@/server/repositories/activity.repo";
import { AuditRepository } from "@/server/repositories/audit.repo";
import { getAuthContext, requireCanManageTask, requireCanUpdateTask } from "@/server/policies/rbac";
import { CreateTaskSchema, ToggleSubtaskSchema, UpdateTaskStatusSchema } from "@/server/schemas";
import type { TaskPriorityType, TaskStatusType } from "@/server/db/types";

export const TaskService = {
  async listTasks(filter?: {
    projectId?: string;
    assigneeId?: string;
    status?: TaskStatusType;
    priority?: TaskPriorityType;
    search?: string;
  }) {
    return TaskRepository.list(filter);
  },

  async getTask(id: string) {
    return TaskRepository.findById(id);
  },

  async createTask(
    callerUserId: string,
    data: {
      code: string;
      title: string;
      projectId: string;
      assigneeId: string;
      priority: TaskPriorityType;
      status?: TaskStatusType;
      progress?: number;
      dueAt: string;
      dueLabel: string;
      branch?: string;
      blocker?: string;
      pages?: string;
      subtasks?: { title: string; done?: boolean }[];
    },
  ) {
    const parsed = CreateTaskSchema.parse(data);
    const ctx = await getAuthContext(callerUserId);
    await requireCanManageTask(ctx, parsed.projectId);

    const id = `t-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
    const task = await TaskRepository.create({
      id,
      code: parsed.code,
      title: parsed.title,
      project_id: parsed.projectId,
      assignee_id: parsed.assigneeId,
      assigner_id: callerUserId,
      priority: parsed.priority,
      status: parsed.status ?? "todo",
      progress: parsed.progress ?? 0,
      due_at: parsed.dueAt,
      due_label: parsed.dueLabel,
      branch: parsed.branch,
      blocker: parsed.blocker,
      pages: parsed.pages,
      subtasks: parsed.subtasks,
    });

    // Notify assignee
    await NotificationRepository.create({
      id: `notif-${Date.now()}`,
      userId: data.assigneeId,
      kind: "alert",
      title: "New task assigned",
      body: `${data.code}: ${data.title} (${data.priority} priority)`,
      href: "/workspace",
    });

    // Operational activity
    await ActivityRepository.create({
      id: `act-${Date.now()}`,
      actorId: callerUserId,
      kind: "commit",
      text: `assigned task ${data.code} to member`,
      detail: data.title,
      projectId: data.projectId,
    });

    await AuditRepository.log({
      id: `audit-${Date.now()}`,
      actorId: callerUserId,
      action: "task_created",
      targetType: "task",
      targetId: id,
      metadataJson: { code: data.code, assigneeId: data.assigneeId },
    });

    return task;
  },

  async updateTaskStatus(
    callerUserId: string,
    taskId: string,
    status: TaskStatusType,
    progress?: number,
    blocker?: string | null,
  ) {
    const parsed = UpdateTaskStatusSchema.parse({ taskId, status, progress, blocker });
    const ctx = await getAuthContext(callerUserId);
    await requireCanUpdateTask(ctx, parsed.taskId);

    const updated = await TaskRepository.updateStatus(parsed.taskId, parsed.status, parsed.progress, parsed.blocker);

    if (status === "blocked" && blocker) {
      await ActivityRepository.create({
        id: `act-${Date.now()}`,
        actorId: callerUserId,
        kind: "blocker",
        text: `flagged blocker on ${updated?.code ?? taskId}`,
        detail: blocker,
        projectId: updated?.projectId,
      });

      // Also create notification for assigner / lead
      if (updated?.assignerId) {
        await NotificationRepository.create({
          id: `notif-${Date.now()}`,
          userId: updated.assignerId,
          kind: "alert",
          title: `Blocker on ${updated.code}`,
          body: blocker,
          href: "/tasks",
        });
      }
    } else if (status === "done") {
      await ActivityRepository.create({
        id: `act-${Date.now()}`,
        actorId: callerUserId,
        kind: "commit",
        text: `completed task ${updated?.code ?? taskId}`,
        detail: updated?.title,
        projectId: updated?.projectId,
      });
    }

    return updated;
  },

  async toggleSubtask(callerUserId: string, taskId: string, subtaskId: string, done: boolean) {
    const parsed = ToggleSubtaskSchema.parse({ taskId, subtaskId, done });
    const ctx = await getAuthContext(callerUserId);
    await requireCanUpdateTask(ctx, parsed.taskId);
    return TaskRepository.toggleSubtask(parsed.taskId, parsed.subtaskId, parsed.done);
  },
};
