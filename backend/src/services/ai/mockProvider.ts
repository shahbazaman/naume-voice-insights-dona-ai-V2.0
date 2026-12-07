import type { AiProvider, GenerateArgs, GenerateResult } from './provider.js';

/** Deterministic fake AI for UI development and automated tests. Results are flagged `mock` everywhere. */
export class MockProvider implements AiProvider {
  readonly name = 'mock';
  async generateJson<T>(args: GenerateArgs<T>): Promise<GenerateResult<T>> {
    const data = this.fixture(args.task, args.prompt) as unknown;
    const parsed = args.schema.parse(data);
    return { data: parsed, usage: { inputTokens: 0, outputTokens: 0 }, model: 'mock', mock: true };
  }
  private fixture(task: string, prompt: string): unknown {
    switch (task) {
      case 'transcribe':
        return {
          language: 'en', timestamps_available: true,
          speakers: [{ id: 'S1', role: 'agent' }, { id: 'S2', role: 'customer' }],
          segments: [
            { speaker: 'S1', text: '[MOCK] Hello, thanks for calling. How can I help you today?', start_seconds: 0, end_seconds: 4 },
            { speaker: 'S2', text: '[MOCK] I need the login details for the demo before tomorrow\'s meeting.', start_seconds: 4, end_seconds: 9 },
            { speaker: 'S1', text: '[MOCK] Sure, I will send the demo access link right after this call.', start_seconds: 9, end_seconds: 14 },
          ],
        };
      case 'translate': {
        const idx = [...prompt.matchAll(/"index":\s*(\d+)/g)].map((m) => Number(m[1]));
        return { segments: idx.map((i) => ({ index: i, text: `[MOCK TRANSLATION ${i}]` })) };
      }
      case 'analyze':
        return {
          summary: this.fixture('summarize', prompt),
          insights: this.fixture('insights', prompt),
          performance: this.fixture('performance', prompt),
        };
      case 'summarize':
        return {
          overview: '[MOCK] The customer asked for demo login details ahead of a meeting; the agent agreed to send them.',
          key_points: ['Customer needs demo access', 'Meeting is tomorrow'], customer_requirements: ['Demo login link'],
          decisions: ['Agent will send access link'], action_items: ['Agent to send the demo access link'],
          follow_up_suggestions: ['Confirm the customer could log in'], important_events: [], outcome: 'Request accepted',
          key_highlights: ['Customer requested login credentials', 'Agent committed to sending them'], keywords: ['demo', 'login', 'access'],
        };
      case 'insights':
        return {
          call_type: 'work', sentiment: 'positive', customer_intent: 'Obtain demo access', topics: ['Demo access', 'Meeting preparation'],
          customer_concerns: ['Time pressure'], urgency: 'medium', resolution_status: 'follow_up_needed',
          recommended_actions: ['Send access link today'], risk_indicators: [],
        };
      default:
        return {
          dimensions: [
            { dimension: 'communication_clarity', insufficient_evidence: false, score: 85, reason: '[MOCK] Clear, concise replies.', evidence: [{ quote: 'I will send the demo access link right after this call', at_seconds: 9 }] },
            { dimension: 'professionalism', insufficient_evidence: false, score: 90, reason: '[MOCK] Polite greeting and closing.', evidence: [{ quote: 'thanks for calling', at_seconds: 0 }] },
            { dimension: 'empathy', insufficient_evidence: true, reason: '[MOCK] Not enough evidence in this short call.', evidence: [] },
          ],
          headline: { professional: 90, happiness: 85, service: 85 },
        };
    }
  }
}
