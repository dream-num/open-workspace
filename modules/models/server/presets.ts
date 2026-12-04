import type { Family } from "./providers/index.ts";

/*
 * The kinds of connection an administrator starts from (docs/design/models.md, section 1). A preset fills in the
 * address and says which protocol the connection speaks; the services with an OpenAI-compatible API share one
 * protocol. A1 brings these; the others the design names follow as presets of the same kind (A4 for the company's
 * own model servers).
 */

export interface Preset {
  id: string;
  name: string;
  family: Family;
  private?: true;
  /** Where it is reached; none for a server whose address the administrator gives. */
  address?: string;
  /** Whether a connection needs a key: a model server of one's own may need none. */
  key: "required" | "optional";
  description: string;
}

export const presets: Preset[] = [
  { id: "openai", name: "OpenAI", family: "openai", address: "https://api.openai.com/v1", key: "required", description: "GPT models, embeddings and speech, from OpenAI." },
  { id: "anthropic", name: "Anthropic", family: "anthropic", address: "https://api.anthropic.com/v1", key: "required", description: "Claude models, from Anthropic." },
  { id: "google", name: "Google Gemini", family: "google", address: "https://generativelanguage.googleapis.com/v1beta", key: "required", description: "Gemini models and embeddings, from the Gemini API." },
  { id: "deepl", name: "DeepL", family: "deepl", address: "https://api.deepl.com/v2", key: "required", description: "Machine translation through the DeepL API. A Free account uses https://api-free.deepl.com/v2." },
  { id: "openrouter", name: "OpenRouter", family: "openai-compatible", address: "https://openrouter.ai/api/v1", key: "required", description: "A relay to many providers' models, with one key." },
  { id: "deepseek", name: "DeepSeek", family: "openai-compatible", address: "https://api.deepseek.com/v1", key: "required", description: "DeepSeek's chat and reasoning models." },
  { id: "qwen", name: "Alibaba Qwen (Bailian)", family: "openai-compatible", address: "https://dashscope.aliyuncs.com/compatible-mode/v1", key: "required", description: "Qwen models, through Alibaba Cloud Model Studio's compatible API." },
  { id: "openai-compatible", name: "OpenAI-compatible server", family: "openai-compatible", key: "optional", description: "Any service or model server of your own with an OpenAI-compatible API: vLLM, SGLang, Ollama, Xinference and others." },
  { id: "self-hosted", name: "Self-hosted model server", family: "openai-compatible", key: "optional", private: true, description: "A model server operated by your organization (vLLM, SGLang, Ollama, Xinference, or Open Workspace's local services/llm). Private-only policies may send it data." },
];

export const presetOf = (id: string) => presets.find((preset) => preset.id === id);
