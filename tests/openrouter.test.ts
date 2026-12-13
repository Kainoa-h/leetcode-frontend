import { expect, it, vi } from 'vitest';
import { OpenRouterClient } from '../scripts/lib/openrouter';

it('makes one narrative request and leaves failures for the next ingestion', async () => {
  const fetchMock = vi
    .fn()
    .mockResolvedValue(new Response('', { status: 429 }));
  vi.stubGlobal('fetch', fetchMock);
  try {
    const client = new OpenRouterClient({
      OPENROUTER_API_KEY: 'test-key',
      OPENROUTER_MODEL: 'test-model',
    });
    await expect(client.generate('prompt')).rejects.toThrow('429');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
