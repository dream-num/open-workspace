export const dailyReportSources = ["completedTasks", "calendar"] as const;
export type DailyReportSource = (typeof dailyReportSources)[number];
export const dailyReportFrequencies = ["daily", "workingDays"] as const;
export type DailyReportFrequency = (typeof dailyReportFrequencies)[number];
export interface DailyReportSelection { recipient: string; source: DailyReportSource; frequency?: DailyReportFrequency; time: string; timeZone: string; through: string }
export interface DailyReportRule extends DailyReportSelection { flow: string; revision: number; recipientName: string }
export interface DailyReportView { version: number; rule?: DailyReportRule; expired?: boolean }
