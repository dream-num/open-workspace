// Setting labels and descriptions in Simplified Chinese.
import type { SettingTranslation } from "@open-workspace/core/configuration";

export const coreDisplayZhCN = "核心";

export default {
  "knowledge.expertise": {
    label: "根据贡献寻找同事",
    description: "只用提问者可读的原文给出同事建议。每位员工可隐藏或恢复自己的贡献。",
  },
  "knowledge.extractChatTopics": {
    label: "从共享 Chat 空间提取主题",
    description: "在空间管理员允许的内部空间，从消息中提取带原文引用的项目、客户和主题。",
  },
  "knowledge.extractMeetings": {
    label: "从会议纪要提取决定与行动项",
    description: "用所选模型提取可追溯到纪要原文的事实。关闭后移除已提取的结果。",
  },
  "knowledge.ocrCredential": {
    label: "OCR 订阅密钥",
    description: "凭据加密保存。更换服务地址前须清除原密钥。",
  },
  "knowledge.ocrEnabled": {
    label: "使用 OCR 索引扫描件和图片",
    description: "旧版远程 OCR 开关。首次选择 OCR 模式后失效。",
  },
  "knowledge.ocrMode": {
    label: "OCR 模式",
    description: "识别图片和扫描页中的文字。远程模式会将符合条件的文件发送到配置的 Read API。本地模式仅在本机识别。关闭后仍可搜索 PDF 中可选取的文字。",
    options: { off: "关闭", remote: "远程", local: "本地" },
  },
  "knowledge.ocrLocalTier": {
    label: "本地 OCR 模型",
    description: "所选档位需要部署对应的 PP-OCRv6 本地服务。服务不可用时，文件仍保留在本机。",
    options: { tiny: "Tiny（轻量）", small: "Small（均衡）", medium: "Medium（高精度）" },
  },
  "knowledge.ocrRegion": {
    label: "OCR 处理区域",
    description: "用于检查数据驻留规则的服务区域。",
  },
  "knowledge.ocrUrl": {
    label: "文档识别服务地址",
    description: "部署管理员配置 prebuilt-read 模型的 HTTPS 服务地址。",
  },
  "knowledge.openSearchCredential": {
    label: "OpenSearch 凭据",
    description: "由部署管理员设置。更换集群地址前请先清除原凭据。",
  },
  "knowledge.openSearchEnabled": {
    label: "使用 OpenSearch 进行关键词搜索",
    description: "同步后使用经部署管理员批准的集群；离线或同步时使用工作区数据库。",
  },
  "knowledge.openSearchRegion": {
    label: "OpenSearch 处理区域",
    description: "部署管理员声明集群所在区域，用于数据驻留检查。",
  },
  "knowledge.openSearchUrl": {
    label: "OpenSearch 集群地址",
    description: "部署管理员设置集群地址；工作区为每个组织创建单独的索引。",
  },
  "knowledge.openSearchUser": {
    label: "OpenSearch 用户名",
    description: "Basic 身份验证所需的用户名。留空可使用 Bearer 凭据或网络身份。",
  },
  "knowledge.privateEmbeddings": {
    label: "知识嵌入仅使用私有模型",
    description: "仅将索引文本和语义搜索查询发送到标记为私有的连接。",
  },
  "knowledge.privateExtraction": {
    label: "知识提取仅使用私有模型",
    description: "仅向标记为私有的连接发送待提取的原文段落。",
  },
  "knowledge.suggestOntologyTypes": {
    label: "推荐反复出现的主题为组织类型",
    description: "至少三条管理员目前可读的共享消息提到同一未分类主题时，允许将它保存为可编辑的类型草稿。",
  },
  "knowledge.uploadTextMaxMiB": {
    label: "上传文件的文本提取上限（MiB）",
    description: "限制本地 PDF 解析和 OCR 的单个文件大小。超过上限仍可按文件名检索。",
  },
} satisfies Record<string, SettingTranslation>;
