import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  query: vi.fn(),
  getCliBin: vi.fn(),
}));

vi.mock('../../src/db/client', () => ({ query: mocks.query }));
vi.mock('../../src/services/pty-runtime', () => ({ getCliBin: mocks.getCliBin }));

import { isAssistantInstalled } from '../../src/services/assistant-discovery';

describe('assistant installation detection', () => {
  beforeEach(() => {
    mocks.query.mockReset();
    mocks.getCliBin.mockReset();
  });

  it('shows Codex when its binary resolves outside the API PATH', async () => {
    mocks.query.mockResolvedValue([{ count: '1' }]);
    mocks.getCliBin.mockReturnValue('/nvm/versions/node/v22.21.1/bin/codex');

    expect(await isAssistantInstalled('codex-cli')).toBe(true);
    expect(mocks.getCliBin).toHaveBeenCalledWith('codex');
  });

  it('rechecks binary availability after an earlier miss', async () => {
    mocks.query.mockResolvedValue([{ count: '1' }]);
    mocks.getCliBin.mockReturnValueOnce(null).mockReturnValueOnce('/nvm/bin/codex');

    expect(await isAssistantInstalled('codex-cli')).toBe(false);
    expect(await isAssistantInstalled('codex-cli')).toBe(true);
    expect(mocks.getCliBin).toHaveBeenCalledTimes(2);
  });
});
