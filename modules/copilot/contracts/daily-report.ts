export const dailyReportSources = ["completedTasks", "calendar"] as const;
export type DailyReportSource = (typeof dailyReportSources)[number];
export interface DailyReportSelection { recipient: string; source: DailyReportSource; time: string; timeZone: string; through: string }
export interface DailyReportRule extends DailyReportSelection { flow: string; revision: number; recipientName: string }
export interface DailyReportView { version: number; rule?: DailyReportRule; expired?: boolean }
