import {
  llmNarrativeResultSchema,
  type LlmNarrativeResult,
} from './schemas.js';
const responseSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['approaches'],
  properties: {
    approaches: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'title', 'summary', 'order', 'revisions'],
        properties: {
          id: { type: 'string' },
          title: { type: 'string', maxLength: 60 },
          summary: { type: 'string' },
          order: { type: 'integer' },
          revisions: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['revisionId', 'order', 'shortChange'],
              properties: {
                revisionId: { type: 'integer', minimum: 1 },
                order: { type: 'integer' },
                shortChange: { type: 'string' },
              },
            },
          },
        },
      },
    },
  },
} as const;

export class OpenRouterClient {
  readonly calls = { count: 0 };
  constructor(private readonly env: NodeJS.ProcessEnv = process.env) {}
  async generate(prompt: string): Promise<LlmNarrativeResult> {
    return this.generateStructured(prompt, {
      name: 'solution_narrative',
      system: 'You classify solution histories. Return strict JSON only.',
      schema: responseSchema,
      parse: (value) => llmNarrativeResultSchema.parse(value),
    });
  }
  async generateStructured<T>(
    prompt: string,
    format: {
      name: string;
      system: string;
      schema: object;
      parse: (value: unknown) => T;
    },
    options: { model?: string; reasoning?: 'low' } = {},
  ): Promise<T> {
    const key = this.env.OPENROUTER_API_KEY,
      model = options.model ?? this.env.OPENROUTER_MODEL;
    if (!key || !model)
      throw new Error('OPENROUTER_API_KEY and OPENROUTER_MODEL are required');
    const base = this.env.OPENROUTER_BASE_URL ?? 'https://openrouter.ai/api/v1';
    this.calls.count++;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 60_000);
    try {
      const headers: Record<string, string> = {
        Authorization: `Bearer ${key}`,
        'Content-Type': 'application/json',
      };
      if (this.env.OPENROUTER_SITE_URL)
        headers['HTTP-Referer'] = this.env.OPENROUTER_SITE_URL;
      if (this.env.OPENROUTER_APP_NAME)
        headers['X-Title'] = this.env.OPENROUTER_APP_NAME;
      const res = await fetch(`${base}/chat/completions`, {
        method: 'POST',
        headers,
        signal: controller.signal,
        body: JSON.stringify({
          model,
          temperature: 0.1,
          reasoning: {
            effort: options.reasoning ?? 'medium',
          },
          messages: [
            {
              role: 'system',
              content: format.system,
            },
            { role: 'user', content: prompt },
          ],
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: format.name,
              strict: true,
              schema: format.schema,
            },
          },
        }),
      });
      if (!res.ok) throw new Error(`OpenRouter HTTP ${res.status}`);
      const body: unknown = await res.json();
      const content = (
        body as { choices?: { message?: { content?: string } }[] }
      ).choices?.[0]?.message?.content;
      if (!content)
        throw new Error('OpenRouter response contained no message content');
      return format.parse(JSON.parse(content));
    } finally {
      clearTimeout(timer);
    }
  }
}
