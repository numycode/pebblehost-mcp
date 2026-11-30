// Scheduled tasks: list, create, delete.
import { z } from "zod";
import { serverArg, text, type ToolContext } from "./shared.js";

const cron = (part: string, example: string) =>
  z.string().default("*").describe(`Cron ${part} field, such as "${example}". Defaults to "*".`);

export function registerScheduleTools({ server, client }: ToolContext) {
  server.registerTool(
    "list_schedules",
    {
      title: "List schedules",
      description: "Lists the server's scheduled tasks with their cron timing, whether they are active, and their steps.",
      inputSchema: { server: serverArg },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    async ({ server: arg }) => {
      const id = client.resolveServer(arg);
      const schedules = await client.listSchedules(id);
      if (!schedules.length) return text("No schedules.");
      return text(
        schedules.map((s) => ({
          id: s.id,
          name: s.name,
          cron: `${s.cron.minute} ${s.cron.hour} ${s.cron.day_of_month} ${s.cron.month} ${s.cron.day_of_week}`,
          active: s.is_active,
          next_run_at: s.next_run_at ?? null,
          last_run_at: s.last_run_at ?? null,
          tasks: (s.relationships?.tasks?.data ?? []).map((t) => t.attributes),
        })),
      );
    },
  );

  server.registerTool(
    "create_schedule",
    {
      title: "Create a schedule",
      description:
        'Creates a scheduled task that runs its steps in order on a cron timing in the server\'s timezone, for example a daily restart: minute "0", hour "4", steps [command "say Restarting in 1 minute", then power "restart" after 60 seconds].',
      inputSchema: {
        server: serverArg,
        name: z.string().min(1).max(191),
        minute: cron("minute", "0"),
        hour: cron("hour", "4"),
        day_of_month: cron("day of month", "1"),
        month: cron("month", "*"),
        day_of_week: cron("day of week (0 is Sunday)", "1-5"),
        active: z.boolean().default(true),
        tasks: z
          .array(
            z.object({
              action: z.enum(["command", "power"]),
              payload: z
                .string()
                .min(1)
                .describe('Console command for "command"; start, stop, restart, or kill for "power".'),
              delay_seconds: z
                .number()
                .int()
                .min(0)
                .max(900)
                .default(0)
                .describe("Seconds to wait after the previous step before this one."),
              continue_on_failure: z.boolean().default(false),
            }),
          )
          .min(1)
          .describe("Steps to run, in order."),
      },
      annotations: { destructiveHint: false, idempotentHint: false, openWorldHint: true },
    },
    async ({ server: arg, name, minute, hour, day_of_month, month, day_of_week, active, tasks }) => {
      const id = client.resolveServer(arg);
      const created = await client.createSchedule(
        id,
        { name, is_active: active, minute, hour, day_of_month, month, day_of_week },
        tasks.map((t) => ({
          action: t.action,
          payload: t.payload,
          time_offset: t.delay_seconds,
          continue_on_failure: t.continue_on_failure,
        })),
      );
      return text(`Created schedule ${created.id} "${name}" (${minute} ${hour} ${day_of_month} ${month} ${day_of_week}) with ${tasks.length} step(s).`);
    },
  );

  server.registerTool(
    "delete_schedule",
    {
      title: "Delete a schedule",
      description: "Deletes a schedule and all its steps.",
      inputSchema: { server: serverArg, schedule_id: z.number().int().describe("Schedule ID from list_schedules.") },
      annotations: { destructiveHint: true, idempotentHint: true, openWorldHint: true },
    },
    async ({ server: arg, schedule_id }) => {
      const id = client.resolveServer(arg);
      await client.deleteSchedule(id, schedule_id);
      return text(`Deleted schedule ${schedule_id}.`);
    },
  );
}
