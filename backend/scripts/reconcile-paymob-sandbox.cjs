// Private operator check. Reads one existing Paymob sale and runs the same
// reconciliation as the admin endpoint. Never creates a charge or a refund.
const { NestFactory } = require('@nestjs/core');
const { AppModule } = require('../dist/src/app.module');
const { PaymentsService } = require('../dist/src/modules/payments/payments.service');
const { PrismaService } = require('../dist/src/common/prisma/prisma.service');

async function main() {
  const [order, transaction] = process.argv.slice(2);
  if (process.env.RAILWAY_ENVIRONMENT_NAME !== 'sandbox' ||
      process.env.PAYMENT_MODE !== 'paymob' ||
      !/^egy_sk_test_/i.test(process.env.PAYMOB_SECRET_KEY || '') ||
      new URL(process.env.DATABASE_URL).pathname !== '/altura_sandbox' ||
      ![order, transaction].every(id => /^[1-9]\d*$/.test(id || ''))) {
    throw Error('Wrong sandbox');
  }
  const app = await NestFactory.createApplicationContext(AppModule, { logger: false, abortOnError: false });
  try {
    const rows = await app.get(PrismaService).payment.findMany({
      where: { provider: 'PAYMOB', providerOrderId: order, providerTransactionId: transaction,
        currency: 'EGP', amount: 94, status: { in: ['PAID', 'REFUNDED'] } },
      select: { id: true }, take: 2,
    });
    if (rows.length !== 1) throw Error('Unknown fixture');
    const service = app.get(PaymentsService);
    const first = await service.reconcile(rows[0].id);
    if (first.status !== 'REFUNDED' || first.orderStatus !== 'REFUNDED') throw Error('Refund pending');
    const repeat = await service.reconcile(rows[0].id);
    if (!repeat.duplicate || repeat.status !== 'REFUNDED') throw Error('Replay failed');
    console.log('Paymob sandbox refund confirmed and duplicate inquiry ignored');
  } finally {
    await app.close();
  }
}

main().catch(() => {
  console.error('Paymob sandbox reconciliation incomplete');
  process.exitCode = 1;
});
