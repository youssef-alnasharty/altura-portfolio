import { ServiceUnavailableException } from '@nestjs/common';
import { retryTransaction } from './retry-transaction';

describe('transaction retry boundary', () => {
  test.each([
    { code: 'P2034' },
    { code: 'P2010', meta: { code: '40001' } },
    { code: 'P2010', meta: { code: '40P01' } },
  ])('retries %j', async (error) => {
    const run = jest.fn().mockRejectedValueOnce(error).mockResolvedValueOnce(42);
    await expect(retryTransaction(run)).resolves.toBe(42);
    expect(run).toHaveBeenCalledTimes(2);
  });
  test.each([{ code: 'P2010' }, { code: 'P2010', meta: { code: '23514' } }, { code: 'P2002' }, null])(
    'propagates %j',
    async (error) => {
      const run = jest.fn().mockRejectedValue(error);
      await expect(retryTransaction(run)).rejects.toBe(error);
      expect(run).toHaveBeenCalledTimes(1);
    },
  );
  it('reports exhausted contention as temporary, never as sold out', async () => {
    const run = jest.fn().mockRejectedValue({ code: 'P2034' });
    await expect(retryTransaction(run)).rejects.toBeInstanceOf(ServiceUnavailableException);
    expect(run).toHaveBeenCalledTimes(7);
  });
});
