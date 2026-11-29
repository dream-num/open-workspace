import { cohortTerminal } from "./installer-cohort.ts";

type InstallerLanguage = keyof typeof cohortTerminal | "en-US" | "zh-CN";

/** The terminal has no browser localization context. Its first-run messages follow the operating system's message locale. */
export function installerLanguage(locale: string): InstallerLanguage {
  try {
    const requested = new Intl.Locale(locale.split(/[.@]/, 1)[0].replaceAll("_", "-"));
    const language = requested.maximize();
    if (language.language === "zh" && language.script === "Hans") return "zh-CN";
    for (const key of Object.keys(cohortTerminal) as (keyof typeof cohortTerminal)[]) {
      const supported = new Intl.Locale(key).maximize();
      if (requested.language === supported.language && language.script === supported.script &&
        (!requested.region || requested.region === supported.region)) return key;
    }
  } catch { /* POSIX C and unknown locale names use the English source. */ }
  return "en-US";
}

export const installerMessages = {
  ...cohortTerminal,
  "en-US": {
    data: (path: string) => `Where should the workspace keep its data? [${path}] `,
    core: (names: string[]) => "Choose the features of this workspace. The core is always installed: " + names.join(", ") + ".",
    option: (name: string, description: string) => `${name}: ${description}`,
    choose: "Type the numbers to tick or untick, separated by spaces, or press Enter to install these: ",
    invalid: (value: string) => `${value} is not one of the numbers.`,
    unknown: (ids: string[], available: string[]) => `${ids.join(", ")} ${ids.length === 1 ? "is" : "are"} no feature. There are ${available.join(", ")}.`,
    planned: (ids: string[]) => `${ids.join(", ")} ${ids.length === 1 ? "is" : "are"} planned and not built yet.`,
    installing: (ids: string[], path: string) => `Installing ${ids.length} features in ${path}: ${ids.join(", ")}.`,
  },
  "zh-CN": {
    data: (path: string) => `工作区数据保存在哪里？[${path}] `,
    core: (names: string[]) => `请选择要安装的功能。以下核心功能会自动安装：${names.join("、")}。`,
    option: (name: string, description: string) => `${name}：${description}`,
    choose: "输入编号以选中或取消选中，可用空格分隔多个编号。按 Enter 安装已选功能：",
    invalid: (value: string) => `列表中没有编号 ${value}，请输入列表中的编号。`,
    unknown: (ids: string[], available: string[]) => `没有这些功能：${ids.join("、")}。可用的功能有：${available.join("、")}。`,
    planned: (ids: string[]) => `以下功能尚在规划中，暂时无法安装：${ids.join("、")}。`,
    installing: (ids: string[], path: string) => `正在将 ${ids.length} 项功能安装到 ${path}：${ids.join("、")}。`,
  },
};
