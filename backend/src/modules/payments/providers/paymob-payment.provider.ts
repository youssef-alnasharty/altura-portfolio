import {
  BadGatewayException,
  Injectable,
  ServiceUnavailableException,
  UnauthorizedException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { PaymentProvider, PaymentStatus } from '@prisma/client';
import { createHmac, timingSafeEqual } from 'node:crypto';
import {
  PaymentProviderAdapter,
  ProviderCreatePaymentInput,
  ProviderCreatePaymentResult,
  ProviderWebhookEvent,
} from '../payment.types';

interface PaymobIntentionResponse {
  id?: string;
  intention_order_id?: number | string;
  client_secret?: string;
  status?: string;
  confirmed?: boolean;
  detail?: string;
  message?: string;
}

type JsonObject = Record<string, unknown>;

// Paymob can sign a wall-clock value with no UTC offset. Keep the original bytes
// for HMAC verification and only record a provider instant if its zone is known.
function providerInstant(value: unknown): Date | undefined {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/i.test(value)) {
    return undefined;
  }
  const instant = new Date(value);
  return Number.isFinite(instant.getTime()) ? instant : undefined;
}

@Injectable()
export class PaymobPaymentProvider implements PaymentProviderAdapter {
  readonly provider = PaymentProvider.PAYMOB;

  constructor(private readonly config: ConfigService) {}

  async createPayment(
    input: ProviderCreatePaymentInput,
  ): Promise<ProviderCreatePaymentResult> {
    const secretKey = this.config.get<string>('PAYMOB_SECRET_KEY')?.trim();
    if (!secretKey) throw new ServiceUnavailableException('Paymob is not configured');

    const paymentMethods = this.paymentMethodIds();
    if (!paymentMethods.length) {
      throw new ServiceUnavailableException('Paymob payment methods are not configured');
    }

    const billing = input.order.billingAddress;
    const [firstName, ...lastParts] = (billing?.recipientName ?? 'ALTURA Customer')
      .trim()
      .split(/\s+/);
    const lastName = lastParts.join(' ') || 'Customer';
    const expirationSeconds = input.order.reservationExpiresAt
      ? Math.max(60, Math.floor((input.order.reservationExpiresAt.getTime() - Date.now()) / 1000))
      : 1800;

    const body = {
      amount: input.order.amountMinor,
      currency: input.order.currency.toUpperCase(),
      payment_methods: paymentMethods,
      billing_data: {
        apartment: billing?.line2 ?? 'NA',
        first_name: firstName || 'ALTURA',
        last_name: lastName,
        street: billing?.line1 ?? 'NA',
        building: 'NA',
        phone_number: billing?.phone ?? input.order.phone ?? 'NA',
        city: billing?.city ?? 'NA',
        country: billing?.countryCode ?? 'NA',
        email: input.order.email,
        floor: 'NA',
        state: billing?.region ?? 'NA',
        postal_code: billing?.postalCode ?? 'NA',
      },
      extras: {
        altura_order_id: input.order.id,
        altura_order_number: input.order.orderNumber,
        altura_payment_id: input.paymentId,
      },
      special_reference: `altura_${input.paymentId}`,
      expiration: expirationSeconds,
      notification_url: this.config.get<string>('PAYMOB_NOTIFICATION_URL'),
      redirection_url: this.config.get<string>('PAYMOB_REDIRECTION_URL'),
    };

    const baseUrl = this.config.get<string>('PAYMOB_BASE_URL', 'https://accept.paymob.com').replace(/\/$/, '');
    let response: Response;
    try {
      response = await fetch(`${baseUrl}/v1/intention/`, {
        method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
        headers: {
          Authorization: `Token ${secretKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify(body),
      });
    } catch {
      throw new BadGatewayException('Paymob could not be reached');
    }

    const payload = (await response.json().catch(() => ({}))) as PaymobIntentionResponse;
    if (!response.ok || !payload.id || !payload.client_secret || !this.integerValue(payload.intention_order_id)) {
      throw new BadGatewayException(
        'Paymob payment initialization failed',
      );
    }

    return {
      providerPaymentId: payload.id,
      providerOrderId:
        payload.intention_order_id === undefined ? undefined : String(payload.intention_order_id),
      checkoutSecret: payload.client_secret,
      publicKey: this.config.get<string>('PAYMOB_PUBLIC_KEY')?.trim() || undefined,
      status: PaymentStatus.REQUIRES_ACTION,
      metadata: {
        paymobStatus: payload.status ?? null,
        specialReference: `altura_${input.paymentId}`,
      },
    };
  }

  parseTransactionWebhook(body: unknown, hmac: string | undefined): {
    payload: JsonObject;
    event: ProviderWebhookEvent;
  } {
    const secret = this.config.get<string>('PAYMOB_HMAC_SECRET')?.trim();
    if (!secret) throw new ServiceUnavailableException('Paymob HMAC secret is not configured');
    if (typeof hmac !== 'string' || !hmac) throw new UnauthorizedException('Missing Paymob hmac query parameter');
    if (!body || typeof body !== 'object') throw new UnauthorizedException('Malformed Paymob webhook');

    const payload = body as JsonObject;
    const obj = this.objectField(payload, 'obj');
    this.verifyHmac(obj, hmac, secret);
    return { payload, event: this.transactionEvent(obj) };
  }

  private async post(path: string, body: JsonObject): Promise<JsonObject> {
    const response = await fetch('https://accept.paymob.com' + path, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    }).catch(() => null);
    if (!response?.ok) throw new BadGatewayException('Paymob inquiry failed');
    return await response.json() as JsonObject;
  }

  private async sale(id: string, token: string): Promise<JsonObject> {
    if (!/^[1-9]\d*$/.test(id)) throw new BadGatewayException('Invalid Paymob transaction');
    const response = await fetch('https://accept.paymob.com/api/acceptance/transactions/' + id, {
      method: 'GET', headers: { Authorization: 'Bearer ' + token },
      redirect: 'error', signal: AbortSignal.timeout(8000),
    }).catch(() => null);
    if (!response?.ok) throw new BadGatewayException('Paymob transaction inquiry failed');
    return await response.json() as JsonObject;
  }

  async inquire(order: string | null, paymentId: string, transactionId?: string | null): Promise<ProviderWebhookEvent> {
    const apiKey = this.config.get<string>('PAYMOB_API_KEY');
    if (!apiKey) throw new ServiceUnavailableException('Paymob inquiry is not configured');
    const auth = await this.post('/api/auth/tokens', { api_key: apiKey });
    if (typeof auth.token !== 'string' || !auth.token) throw new BadGatewayException('Missing inquiry token');
    const ref = 'altura_' + paymentId;
    // Order lookup returns the most recent transaction, which may be a refund child.
    const data = transactionId ? await this.sale(transactionId, auth.token)
      : await this.post('/api/ecommerce/orders/transaction_inquiry', {
      auth_token: auth.token, ...(order ? { order_id: order } : { merchant_order_id: ref }),
    });
    const event = this.transactionEvent(data);
    if (data.is_live !== false || data.is_refund === true ||
        (transactionId && event.providerTransactionId !== transactionId) || (order ? event.providerOrderId !== order : event.merchantReference !== ref)) {
      throw new BadGatewayException('Unexpected Paymob order');
    }
    if (event.status === PaymentStatus.REFUNDED) {
      // Only the authenticated inquiry can supply the cumulative refund amount.
      const cents = this.integerValue(data.refunded_amount_cents);
      const alternate = this.integerValue(data.refunded_amount_cents_int);
      const total = cents ?? alternate;
      if (!total || total < 0 || !event.amountMinor || total > event.amountMinor ||
          (data.refunded_amount_cents != null && cents !== total) ||
          (data.refunded_amount_cents_int != null && alternate !== total) ||
          data.success !== true || data.pending !== false || data.is_voided !== false ||
          data.error_occured === true) {
        throw new BadGatewayException('Unconfirmed Paymob refund');
      }
      event.refundedAmountMinor = total;
      event.status = total === event.amountMinor ? PaymentStatus.REFUNDED : PaymentStatus.PARTIALLY_REFUNDED;
      event.externalEventId += ':' + total;
    }
    return { ...event, eventType: 'paymob.inquiry', externalEventId: 'inquiry:' + event.externalEventId };
  }

  private transactionEvent(obj: JsonObject): ProviderWebhookEvent {
    const methods = this.paymentMethodIds();
    if (methods.length && !methods.includes(Number(obj.integration_id))) {
      throw new UnauthorizedException('Unexpected Paymob integration');
    }
    if (!this.integerValue(obj.id) || typeof obj.pending !== 'boolean' || typeof obj.success !== 'boolean' ||
        typeof obj.is_voided !== 'boolean' || typeof obj.is_refunded !== 'boolean') {
      throw new UnauthorizedException('Invalid Paymob transaction');
    }

    const transactionId = this.stringValue(obj.id);
    const paymobOrder = this.objectField(obj, 'order');
    // Current Paymob transaction callbacks expose merchant_order_id on the
    // nested order object; accepting the top-level location as a compatibility
    // fallback keeps correlation resilient across callback variants.
    const merchantOrderId = this.stringValue(
      obj.merchant_order_id ?? paymobOrder.merchant_order_id,
    );
    const providerOrderId = this.stringValue(paymobOrder.id);
    if (!this.integerValue(providerOrderId)) throw new UnauthorizedException('Invalid Paymob order');
    const amountMinor = this.integerValue(obj.amount_cents);
    const currency = typeof obj.currency === 'string' ? obj.currency.toUpperCase() : undefined;
    const success = obj.success === true;
    const pending = obj.pending === true;
    const refunded = obj.is_refunded === true;
    const voided = obj.is_voided === true;

    let status: PaymentStatus;
    if (refunded) {
      // refunded_amount_cents is not part of Paymob's HMAC field list. The
      // service therefore refuses to change local refund state from this
      // callback until an authenticated cumulative amount is available.
      status = PaymentStatus.REFUNDED;
    } else if (voided) {
      status = PaymentStatus.CANCELLED;
    } else if (pending) {
      status = PaymentStatus.REQUIRES_ACTION;
    } else if (success && obj.error_occured === false && (obj.is_capture === true || (obj.is_standalone_payment === true && obj.is_auth === false))) {
      status = PaymentStatus.PAID;
    } else if (success) {
      status = PaymentStatus.REQUIRES_ACTION;
    } else {
      status = PaymentStatus.FAILED;
    }

    const externalEventId = [
      transactionId,
      String(pending),
      String(success),
      String(refunded),
      String(voided),
      status,
    ].join(':');

    return {
        provider: PaymentProvider.PAYMOB,
        externalEventId,
        eventType: 'TRANSACTION',
        merchantReference: merchantOrderId || undefined,
        providerOrderId,
        // Paymob's HMAC-authenticated obj.id is the transaction identifier.
        // It is not the intention id returned by the initialization call.
        providerTransactionId: transactionId,
        status,
        amountMinor,
        currency,
        failureReason: success ? undefined : this.paymobFailureReason(obj),
        occurredAt: providerInstant(obj.created_at),
    };
  }

  private verifyHmac(obj: JsonObject, receivedHmac: string, secret: string): void {
    const order = this.objectField(obj, 'order');
    const sourceData = this.objectField(obj, 'source_data');
    // Paymob's documented transaction HMAC field order (June 2026).
    const values = [
      obj.amount_cents,
      obj.created_at,
      obj.currency,
      obj.error_occured,
      obj.has_parent_transaction,
      obj.id,
      obj.integration_id,
      obj.is_3d_secure,
      obj.is_auth,
      obj.is_capture,
      obj.is_refunded,
      obj.is_standalone_payment,
      obj.is_voided,
      order.id,
      obj.owner,
      obj.pending,
      sourceData.pan,
      sourceData.sub_type,
      sourceData.type,
      obj.success,
    ];
    const concatenated = values.map((value) => this.stringValue(value)).join('');
    const expected = createHmac('sha512', secret).update(concatenated).digest('hex');
    if (!/^[0-9a-f]{128}$/i.test(receivedHmac)) {
      throw new UnauthorizedException('Invalid Paymob HMAC');
    }
    const expectedBuffer = Buffer.from(expected, 'hex');
    const receivedBuffer = Buffer.from(receivedHmac, 'hex');
    if (
      receivedBuffer.length !== expectedBuffer.length ||
      !timingSafeEqual(receivedBuffer, expectedBuffer)
    ) {
      throw new UnauthorizedException('Invalid Paymob HMAC');
    }
  }

  private paymentMethodIds(): number[] {
    const raw = this.config.get<string>('PAYMOB_PAYMENT_METHOD_IDS', '');
    return raw
      .split(',')
      .map((value) => Number(value.trim()))
      .filter((value) => Number.isSafeInteger(value) && value > 0);
  }

  private objectField(object: JsonObject, key: string): JsonObject {
    const value = object[key];
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new UnauthorizedException(`Malformed Paymob webhook field: ${key}`);
    }
    return value as JsonObject;
  }

  private stringValue(value: unknown): string {
    if (value === null || value === undefined) return '';
    if (typeof value === 'boolean') return value ? 'true' : 'false';
    return String(value);
  }

  private integerValue(value: unknown): number | undefined {
    if (typeof value === 'number' && Number.isSafeInteger(value)) return value;
    if (typeof value === 'string' && /^\d+$/.test(value)) {
      const parsed = Number(value);
      return Number.isSafeInteger(parsed) ? parsed : undefined;
    }
    return undefined;
  }

  private paymobFailureReason(obj: JsonObject): string | undefined {
    const data = obj.data;
    if (!data || typeof data !== 'object') return 'Paymob transaction failed';
    const message = (data as JsonObject).message;
    return typeof message === 'string' ? message.slice(0, 500) : 'Paymob transaction failed';
  }
}
