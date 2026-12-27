// Discard all provider query parameters. Only server-side events determine the order status.
export function GET() {
  return new Response(null, {
    status: 303,
    headers: { Location: "/account/orders", "Cache-Control": "no-store", "Referrer-Policy": "no-referrer" },
  });
}
