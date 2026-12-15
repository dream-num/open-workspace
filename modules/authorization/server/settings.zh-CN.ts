// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export default {
  "authorization.audienceCandidates": {
    label: "一次公开回答核对的来源数",
    description: "智能体在通话或聊天室中的一次回答，最多对多少个来源逐一核对在场的每个人。超出的来源不会被使用。",
  },
  "authorization.audiencePeople": {
    label: "逐人核对的最大在场人数",
    description: "通话或聊天室中的人数超过此值时，智能体在那里不使用任何来源：无法确认所有人都可以阅读。",
  },
  "authorization.audienceSeconds": {
    label: "公开回答的核对结果可重复使用的秒数",
    description: "在无人加入或离开期间，对在场人员的核对结果可重复使用多久，最长 5 秒。每次回答都会重新读取在场人员；被收回的访问权限最迟在此时间后生效。",
  },
  "authorization.minimum.collaborators_invite": {
    label: "添加用户：至少",
    description: "文件管理者允许添加用户的最低角色。设置得更低的文件以此为准。",
    options: { "viewer": "查看者", "commenter": "评论者", "editor": "编辑者", "manager": "管理者" },
  },
  "authorization.minimum.collaborators_view": {
    label: "查看有权访问的用户：至少",
    description: "文件管理者允许查看有权访问的用户的最低角色。设置得更低的文件以此为准。",
    options: { "viewer": "查看者", "commenter": "评论者", "editor": "编辑者", "manager": "管理者" },
  },
  "authorization.minimum.comment": {
    label: "评论：至少",
    description: "文件管理者允许评论的最低角色。设置得更低的文件以此为准。",
    options: { "viewer": "查看者", "commenter": "评论者", "editor": "编辑者", "manager": "管理者" },
  },
  "authorization.minimum.copy": {
    label: "复制内容：至少",
    description: "文件管理者允许复制内容的最低角色。设置得更低的文件以此为准。",
    options: { "viewer": "查看者", "commenter": "评论者", "editor": "编辑者", "manager": "管理者" },
  },
  "authorization.minimum.download": {
    label: "下载文件：至少",
    description: "允许下载文件的最低角色，同时受下载、打印、导出和创建副本的统一限制。",
  },
  "authorization.minimum.export": {
    label: "导出文件：至少",
    description: "允许导出文件的最低角色，同时受下载、打印、导出和创建副本的统一限制。",
  },
  "authorization.minimum.print": {
    label: "打印：至少",
    description: "允许打印文件的最低角色，同时受下载、打印、导出和创建副本的统一限制。",
  },
  "authorization.minimum.duplicate": {
    label: "创建副本：至少",
    description: "允许创建文件副本的最低角色，同时受下载、打印、导出和创建副本的统一限制。",
  },
  "authorization.minimum.take_out": {
    label: "下载、打印、导出和创建副本：至少",
    description: "文件管理者允许下载、打印、导出和创建副本的最低角色。设置得更低的文件以此为准。",
    options: { "viewer": "查看者", "commenter": "评论者", "editor": "编辑者", "manager": "管理者" },
  },
  "authorization.shareWithMembers": {
    label: "与整个组织共享",
    description: "是否可以一次与组织的所有成员共享文件。访客从不包括在内。",
  },
} satisfies Record<string, SettingTranslation>;
