# NIYAM SZN — Step-by-Step Launch & Payment Gateway Guide

Welcome! Your professional **Niyam** merch e-commerce website is built with a zero-dependency **Python 3 secure backend** (`server.py`), SQLite order database (`orders.db`), embedded **Spotify Web Player**, **Instagram `@niyamszn`** media support, and real **Razorpay (India)** + **Stripe (International)** payment gateway integrations.

---

## Step 1 — Run Your Store Locally Right Now
No Node.js or `npm install` needed! Python 3 is already installed on your PC.

Open PowerShell in `c:\Users\kavya\Documents\antigravity\Niyam` and run:
```powershell
python server.py
```
Then open **http://127.0.0.1:8000** in your browser.

> Right now the store starts in **Sandbox Test Mode**, so you can safely test:
> - Filtering products, Quick View, size & color selection, Wishlist
> - Shopping Bag + Promo Codes (`NIYAMSZN10`, `TUMSETUMTAK`, `FIRSTDROP`)
> - Switching between `INR ₹` and `USD $`
> - Streaming all 7 Niyam singles directly inside the Spotify player
> - Complete checkout + order receipt + **Track My Order** lookup from `orders.db`

---

## Step 2 — Add Your Real Instagram Photos & Reels Videos
Because Instagram login-gates full post grids and videos, we generated bespoke editorial visuals so your store looks launch-ready immediately. Whenever you're ready to swap in your real `@niyamszn` shoots:

1. Save your compressed photos (`.jpg` / `.webp`) and Reels (`.mp4`, H.264, under 15 MB) inside:
   ```
   c:\Users\kavya\Documents\antigravity\Niyam\assets\media\
   ```
2. Follow the filenames in `assets/media/README.md`, then update `image` / `videoUrl` in `data.js`.
3. Update product photos, names, prices, and stock in **both** `data.js` (display) and `CATALOG` in `server.py` (authoritative payment pricing!).

---

## Step 3 — Connect a Real Secure Payment Gateway

Copy `.env.example` to `.env`:
```powershell
Copy-Item .env.example .env
```

### Option A: Razorpay (Recommended for India — UPI, GPay, PhonePe, Cards, Netbanking)
1. Create a merchant account at https://razorpay.com and complete KYC.
2. Go to **Dashboard → Settings → API Keys → Generate Key** (start in **Test Mode** first!).
3. Paste into `.env`:
   ```env
   PAYMENT_MODE=razorpay
   RAZORPAY_KEY_ID=rzp_test_xxxxxxxxxxxx
   RAZORPAY_KEY_SECRET=xxxxxxxxxxxxxxxxxxxx
   RAZORPAY_WEBHOOK_SECRET=whsec_xxxxxxxxxxxx
   ```
4. Set up a Webhook in Razorpay pointing to:
   `https://YOUR-DOMAIN.com/api/webhooks/razorpay`
   Enable events: `order.paid` and `payment.captured`.
5. Restart `python server.py` — the checkout automatically switches to **Razorpay Checkout** with real HMAC-SHA256 signature verification!

### Option B: Stripe (Recommended for International Fans — USD/EUR/GBP Cards, Apple Pay)
1. Sign up at https://stripe.com and grab your API keys from **Developers → API Keys**.
2. Paste into `.env`:
   ```env
   PAYMENT_MODE=stripe
   STRIPE_SECRET_KEY=sk_test_xxxxxxxxxxxx
   STRIPE_WEBHOOK_SECRET=whsec_xxxxxxxxxxxx
   ```
3. Add a Webhook endpoint pointing to:
   `https://YOUR-DOMAIN.com/api/webhooks/stripe`
   Enable event: `checkout.session.completed`.

### Option C: Hybrid (Both!)
Fill in **both** Razorpay and Stripe keys with `PAYMENT_MODE=auto` — Indian fans (`INR ₹`) automatically get **Razorpay (UPI/Cards)** and international fans (`USD $`) get **Stripe Checkout**!

---

## Step 4 — Security Checklist Before Going Live
- ✅ **Never commit `.env` or `orders.db`** to Git (`.gitignore` already blocks them).
- ✅ **Prices & totals are always recomputed server-side** inside `server.py` — users cannot tamper with prices in browser DevTools.
- ✅ **HMAC-SHA256 signature verification** ensures no order is ever marked `PAID` without cryptographic proof from Razorpay or Stripe.
- ✅ **Use HTTPS** in production (automatically provided by Render, Railway, Fly.io, or Cloudflare).
- ✅ Switch `rzp_test_` / `sk_test_` keys to `rzp_live_` / `sk_live_` **only after** testing one full end-to-end payment and webhook.

---

## Step 5 — Deploy Online & Connect a Custom Domain (e.g. `shop.niyamszn.com`)
1. Push this folder to a **private GitHub repository**.
2. Deploy `server.py` on **Render** or **Railway**:
   - Build command: *(leave empty — zero external dependencies!)*
   - Start command: `python server.py`
   - Environment variables: copy all keys from your `.env` (set `HOST=0.0.0.0` and `BASE_URL=https://shop.niyamszn.com`).
3. Add your custom domain (e.g., `shop.niyamszn.com`) in Render/Railway DNS settings.
4. Put the link in your **Instagram `@niyamszn` bio** and **Spotify Artist Merch / About link**!

---

## Quick Reference
| Promo Code | Discount |
|---|---|
| `NIYAMSZN10` | 10% off (unlocked via Inner Circle newsletter) |
| `TUMSETUMTAK` | 15% off single release drop |
| `FIRSTDROP` | ₹250 off (INR) / $5 off (USD) |
