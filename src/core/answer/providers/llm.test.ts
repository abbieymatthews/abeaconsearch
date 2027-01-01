import { describe, expect, it } from 'vitest';
import { loadConfig } from '../../config.js';
import { AnthropicSynthesizer } from './llm.js';

describe('answer synthesis guidance', () => {
  it('asks the provider to select cited evidence without adding outside knowledge', async () => {
    const prompts: string[] = [];
    const fetchImpl: typeof fetch = async (_input, init) => {
      const request = JSON.parse(String(init?.body)) as { system: string };
      prompts.push(request.system);
      return new Response(JSON.stringify({ content: [{ type: 'text', text: 'An answer.' }] }));
    };
    const synthesizer = new AnthropicSynthesizer(
      loadConfig({ answer: { anthropicApiKey: 'test-key' } }).answer,
      fetchImpl,
    );
    const input = { query: 'Which claims have verifiable evidence?', extracts: [] };

    await synthesizer.weave(input);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toMatch(/verbatim/);
    expect(prompts[0]).toMatch(/no outside knowledge/);
    expect(prompts[0]).toMatch(/do not combine identities/i);
  });
});
