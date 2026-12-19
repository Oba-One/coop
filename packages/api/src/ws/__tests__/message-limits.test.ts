import { createCoop, createCoopDoc, encodeCoopDoc } from '@coop/shared';
import type { WSContext } from 'hono/ws';
import { describe, expect, it, vi } from 'vitest';
import { MAX_SIGNALING_MESSAGE_BYTES, createWSHandlers } from '../handler';
import { TopicRegistry } from '../topics';

vi.mock('hono/bun', () => ({
  createBunWebSocket: () => ({ upgradeWebSocket: vi.fn(), websocket: {} }),
}));

const { websocket } = await import('../index');

/** The size at which the extension starts warning that a document needs compaction. */
const documentWarningBytes = 1024 * 1024;

describe('websocket message limits', () => {
  it('accepts the first sync of a new coop, with room to grow', () => {
    const { state } = createCoop({
      coopName: 'Forest Coop',
      purpose: 'Coordinate forest stewardship and shared funding context.',
      creatorDisplayName: 'June',
      captureMode: 'manual',
      seedContribution: 'I want our research and field notes to stay visible.',
      setupInsights: {
        summary: 'Notes are scattered across tabs and chats.',
        crossCuttingPainPoints: ['Scattered notes'],
        crossCuttingOpportunities: ['Shared memory'],
        lenses: [
          'capital-formation',
          'impact-reporting',
          'governance-coordination',
          'knowledge-garden-resources',
        ].map((lens) => ({
          lens,
          currentState: 'Manual.',
          painPoints: 'Slow.',
          improvements: 'Shared.',
        })),
      },
    } as Parameters<typeof createCoop>[0]);

    expect(encodeCoopDoc(createCoopDoc(state)).byteLength).toBeLessThan(websocket.maxPayloadLength);
    expect(websocket.maxPayloadLength).toBeGreaterThan(documentWarningBytes);
  });

  it('still closes a signaling connection that sends an oversized message', () => {
    const handlers = createWSHandlers(new TopicRegistry());
    const ws = { readyState: 1, send: vi.fn(), close: vi.fn(), raw: {} };
    const message = JSON.stringify({
      type: 'ping',
      padding: 'x'.repeat(MAX_SIGNALING_MESSAGE_BYTES),
    });

    handlers.onMessage({ data: message } as MessageEvent, ws as unknown as WSContext);

    expect(ws.close).toHaveBeenCalledWith(1009, 'Message too large.');
    expect(ws.send).not.toHaveBeenCalled();
  });
});
