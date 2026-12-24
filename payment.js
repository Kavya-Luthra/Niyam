/**
 * NIYAM SZN — Secure Payment Gateway Client
 *
 * Talks exclusively to our backend (`server.py`) which recomputes all totals,
 * creates orders with Razorpay / Stripe, and cryptographically verifies signatures.
 * Secret API keys are NEVER placed in frontend JavaScript.
 */

let gatewayConfig = {
  mode: "demo",
  razorpayEnabled: false,
  razorpayKeyId: null,
  stripeEnabled: false,
  demoEnabled: true,
  freeShippingInr: 2999,
  freeShippingUsd: 65,
};

export async function fetchGatewayConfig() {
  try {
    const res = await fetch("/api/config", { cache: "no-store" });
    if (res.ok) {
      gatewayConfig = await res.json();
    }
  } catch {
    // Graceful fallback if opened without backend running
    gatewayConfig = { ...gatewayConfig, mode: "offline", demoEnabled: true };
  }
  return gatewayConfig;
}

export function getGatewayConfig() {
  return gatewayConfig;
}

function loadExternalScript(src) {
  return new Promise((resolve, reject) => {
    if (document.querySelector(`script[src="${src}"]`)) {
      return resolve(true);
    }
    const script = document.createElement("script");
    script.src = src;
    script.async = true;
    script.onload = () => resolve(true);
    script.onerror = () => reject(new Error("Could not load payment SDK."));
    document.body.appendChild(script);
  });
}

export async function createServerOrder(payload) {
  const res = await fetch("/api/orders/create", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
  });
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || "Unable to create order. Please try again.");
  }
  return data;
}

/**
 * Opens official Razorpay Checkout modal (UPI, GPay, PhonePe, RuPay, Cards, Netbanking)
 * and sends the signed response to `/api/payments/razorpay/verify` for HMAC verification.
 */
export async function launchRazorpayCheckout(orderResponse, customer) {
  await loadExternalScript("https://checkout.razorpay.com/v1/checkout.js");

  const rzp = orderResponse.razorpay;
  return new Promise((resolve, reject) => {
    const options = {
      key: rzp.keyId,
      amount: rzp.amount,
      currency: rzp.currency,
      name: "NIYAM SZN",
      description: `Official Merch Order ${orderResponse.orderCode}`,
      order_id: rzp.orderId,
      prefill: {
        name: customer.fullName,
        email: customer.email,
        contact: customer.phone || "",
      },
      theme: {
        color: "#E2A44D",
        backdrop_color: "#0B0A09",
      },
      modal: {
        ondismiss: () => reject(new Error("Payment window closed before completion.")),
      },
      handler: async (paymentResponse) => {
        try {
          const verifyRes = await fetch("/api/payments/razorpay/verify", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              orderCode: orderResponse.orderCode,
              razorpay_order_id: paymentResponse.razorpay_order_id,
              razorpay_payment_id: paymentResponse.razorpay_payment_id,
              razorpay_signature: paymentResponse.razorpay_signature,
            }),
          });
          const verified = await verifyRes.json();
          if (!verifyRes.ok || !verified.verified) {
            throw new Error(verified.error || "Signature verification failed.");
          }
          resolve(verified.order);
        } catch (err) {
          reject(err);
        }
      },
    };

    const checkout = new window.Razorpay(options);
    checkout.on("payment.failed", (resp) => {
      reject(new Error(resp?.error?.description || "Payment failed. Please retry."));
    });
    checkout.open();
  });
}

/**
 * Confirms a local Sandbox / Demo payment via the HMAC-signed backend endpoint.
 * Disabled automatically when live Razorpay or Stripe keys are active.
 */
export async function confirmDemoPayment(orderResponse, methodLabel) {
  const res = await fetch("/api/payments/demo/confirm", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      orderCode: orderResponse.orderCode,
      demoOrderId: orderResponse.demo.orderId,
      token: orderResponse.demo.token,
      method: methodLabel,
    }),
  });
  const data = await res.json();
  if (!res.ok || !data.verified) {
    throw new Error(data.error || "Sandbox confirmation failed.");
  }
  return data.order;
}

export async function lookupOrder(orderCode, email) {
  const qs = new URLSearchParams({ email: email.trim() });
  const res = await fetch(
    `/api/orders/${encodeURIComponent(orderCode.trim().toUpperCase())}?${qs.toString()}`,
    { cache: "no-store" }
  );
  const data = await res.json();
  if (!res.ok) {
    throw new Error(data.error || "Order not found.");
  }
  return data.order;
}
