"use client";

import Link from "next/link";
import Script from "next/script";
import { useEffect, useRef, useState } from "react";

export type SandboxSession = {
  mode: string;
  publicKey?: string;
  clientSecret?: string;
  orderNumber: string;
};

type Elements = {
  create(type: "payment"): {
    mount(target: HTMLElement): void;
    destroy(): void;
    on(event: "ready" | "loaderror", callback: () => void): void;
  };
};
type StripeFactory = (key: string) => {
  elements(options: { clientSecret: string }): Elements;
  confirmPayment(options: { elements: Elements; confirmParams: { return_url: string } }): Promise<unknown>;
};

export function SandboxPayment({ session }: { session: SandboxSession }) {
  const { mode, clientSecret, publicKey, orderNumber } = session;
  const mount = useRef<HTMLDivElement>(null);
  const confirm = useRef<(() => Promise<unknown>) | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [ready, setReady] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const stripe = mode === "stripe_client_secret" && publicKey?.startsWith("pk_test_");
  const paymob = mode === "paymob_intention" && /^egy_pk_test_/i.test(publicKey ?? "");
  const available = !!(clientSecret && publicKey && (stripe || paymob));
  const fail = () => setError("Payment could not be confirmed. Check your order before trying again.");

  useEffect(() => {
    if (!stripe || !loaded || !mount.current || !clientSecret || !publicKey) return;
    try {
      const factory = (window as Window & { Stripe?: StripeFactory }).Stripe;
      if (!factory) throw new Error();
      const api = factory(publicKey);
      const elements = api.elements({ clientSecret });
      const widget = elements.create("payment");
      widget.on("ready", () => setReady(true));
      widget.on("loaderror", fail);
      widget.mount(mount.current);
      confirm.current = () => api.confirmPayment({
        elements, confirmParams: { return_url: window.location.origin + "/payment-return" },
      });
      return () => { confirm.current = null; widget.destroy(); };
    } catch { fail(); }
  }, [stripe, loaded, clientSecret, publicKey]);

  async function proceed() {
    if (busy || !available || !publicKey || !clientSecret) return;
    setBusy(true);
    if (paymob) {
      const url = new URL("https://accept.paymob.com/unifiedcheckout/");
      url.search = new URLSearchParams({ publicKey, clientSecret }).toString();
      window.location.assign(url.href);
      return;
    }
    try { await confirm.current?.(); } catch { /* Keep SDK details private. */ }
    fail();
    setBusy(false);
  }

  return (
    <main className="bchk customer-checkout">
      <section style={{ maxWidth: 500, margin: "5vh auto", padding: 24 }}>
        <h1 className="bchk-h2">Sandbox checkout</h1>
        <p>Order {orderNumber} · Use test details only. Check order history for confirmation.</p>
        {available && stripe && <Script src="https://js.stripe.com/v3/" onReady={() => setLoaded(true)} onError={fail} />}
        <div ref={mount} style={{ marginBlock: 24 }} />
        {available && <button className="bchk-pay" type="button" disabled={busy || (!paymob && !ready)} onClick={proceed}>
          {busy ? "Processing…" : paymob ? "Continue to Paymob test checkout" : "Confirm test payment"}
        </button>}
        {(!available || error) && <p role="alert">{error || "Payment session unavailable. Check your order before retrying."}</p>}
        <Link href="/account/orders">View order history</Link>
      </section>
    </main>
  );
}
