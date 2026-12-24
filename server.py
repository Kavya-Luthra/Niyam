"""
NIYAM SZN — Secure E-Commerce Storefront & Payment Gateway Server
Zero-dependency Python 3 server (works out of the box on Python 3.10+).

Supports:
  - Server-side price, promo code, shipping, and tax calculation (never trusts client totals!)
  - Razorpay Orders API + HMAC-SHA256 payment signature & webhook verification (UPI / Cards / Netbanking)
  - Stripe Checkout Sessions API + HMAC-SHA256 webhook verification (International USD cards)
  - Local Demo Sandbox mode when live keys are not yet configured
  - SQLite order, newsletter, and tour RSVP persistence (orders.db)
  - Strict static file security (blocks .env, *.db, server.py, path traversal)
"""

from __future__ import annotations

import base64
import hashlib
import hmac
import json
import mimetypes
import os
import re
import secrets
import sqlite3
import time
import urllib.error
import urllib.parse
import urllib.request
from datetime import datetime, timezone
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any

ROOT_DIR = Path(__file__).resolve().parent
DB_PATH = ROOT_DIR / "orders.db"
ENV_PATH = ROOT_DIR / ".env"

# Load .env file without external dependencies
def load_dotenv(path: Path) -> None:
    if not path.exists():
        return
    for raw_line in path.read_text(encoding="utf-8").splitlines():
        line = raw_line.strip()
        if not line or line.startswith("#") or "=" not in line:
            continue
        key, value = line.split("=", 1)
        key = key.strip()
        value = value.strip().strip('"').strip("'")
        if key and key not in os.environ:
            os.environ[key] = value


load_dotenv(ENV_PATH)

HOST = os.environ.get("HOST", "127.0.0.1")
PORT = int(os.environ.get("PORT", "8000"))
BASE_URL = os.environ.get("BASE_URL", f"http://{HOST}:{PORT}").rstrip("/")
REQUESTED_MODE = os.environ.get("PAYMENT_MODE", "auto").strip().lower()

RAZORPAY_KEY_ID = os.environ.get("RAZORPAY_KEY_ID", "").strip()
RAZORPAY_KEY_SECRET = os.environ.get("RAZORPAY_KEY_SECRET", "").strip()
RAZORPAY_WEBHOOK_SECRET = os.environ.get("RAZORPAY_WEBHOOK_SECRET", "").strip()

STRIPE_SECRET_KEY = os.environ.get("STRIPE_SECRET_KEY", "").strip()
STRIPE_WEBHOOK_SECRET = os.environ.get("STRIPE_WEBHOOK_SECRET", "").strip()

DEMO_SECRET = os.environ.get("DEMO_SIGNING_SECRET", "") or secrets.token_hex(32)

# Authoritative server-side catalog (prices in INR whole rupees and USD cents)
CATALOG: dict[str, dict[str, Any]] = {
    "niyam-archway-hoodie": {
        "name": "Tum Se Tum Tak Heavyweight Hoodie",
        "price_inr": 3499,
        "price_usd": 4500,
        "sizes": ["S", "M", "L", "XL", "XXL"],
        "stock": 42,
    },
    "niyam-dusk-arch-tee": {
        "name": "Dusk Archway Boxy Graphic Tee",
        "price_inr": 1599,
        "price_usd": 2200,
        "sizes": ["S", "M", "L", "XL", "XXL"],
        "stock": 68,
    },
    "niyam-anthology-vinyl": {
        "name": "Niyam Singles Vol. 1 — Amber Swirl 12\" Vinyl",
        "price_inr": 2499,
        "price_usd": 3400,
        "sizes": ["ONE SIZE"],
        "stock": 25,
    },
    "niyam-zikr-tour-jacket": {
        "name": "Zikr Window-Grid Tour Zip Jacket",
        "price_inr": 4299,
        "price_usd": 5600,
        "sizes": ["S", "M", "L", "XL"],
        "stock": 18,
    },
    "niyam-afsana-longsleeve": {
        "name": "Afsana Solitude Washed Crewneck",
        "price_inr": 2199,
        "price_usd": 2900,
        "sizes": ["S", "M", "L", "XL", "XXL"],
        "stock": 39,
    },
    "niyam-rose-cap-tote": {
        "name": "Niyam SZN Rose Cap + Zikr Tote Pack",
        "price_inr": 1899,
        "price_usd": 2600,
        "sizes": ["ONE SIZE"],
        "stock": 54,
    },
    "niyam-collector-box": {
        "name": "Niyam Midnight Cassette Collector's Box",
        "price_inr": 3999,
        "price_usd": 5200,
        "sizes": ["ONE SIZE"],
        "stock": 11,
    },
    "niyam-iraada-stage-tee": {
        "name": "Iraada Amber Glow Oversized Stage Tee",
        "price_inr": 1699,
        "price_usd": 2400,
        "sizes": ["S", "M", "L", "XL", "XXL"],
        "stock": 47,
    },
}

PROMO_CODES: dict[str, dict[str, Any]] = {
    "NIYAMSZN10": {"type": "percent", "value": 10, "label": "10% Inner Circle Discount"},
    "TUMSETUMTAK": {"type": "percent", "value": 15, "label": "15% Single Release Drop"},
    "FIRSTDROP": {"type": "flat_inr", "value": 250, "flat_usd": 500, "label": "First Drop Welcome Off"},
}

FREE_SHIPPING_INR = 2999
FLAT_SHIPPING_INR = 149
EXPRESS_SHIPPING_INR = 299
FREE_SHIPPING_USD_CENTS = 6500
FLAT_SHIPPING_USD_CENTS = 1200
EXPRESS_SHIPPING_USD_CENTS = 2400

ALLOWED_EXTENSIONS = {
    ".html", ".css", ".js", ".mjs", ".json", ".svg", ".png", ".jpg", ".jpeg",
    ".webp", ".gif", ".ico", ".mp4", ".webm", ".woff2", ".woff", ".txt",
}
BLOCKED_NAMES = {"server.py", ".env", ".env.example", "orders.db", ".gitignore"}


def utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def get_db() -> sqlite3.Connection:
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def init_db() -> None:
    with get_db() as conn:
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS orders (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                order_code TEXT UNIQUE NOT NULL,
                status TEXT NOT NULL DEFAULT 'PENDING_PAYMENT',
                payment_provider TEXT NOT NULL,
                provider_order_id TEXT,
                provider_payment_id TEXT,
                currency TEXT NOT NULL,
                subtotal INTEGER NOT NULL,
                discount INTEGER NOT NULL,
                shipping INTEGER NOT NULL,
                tax INTEGER NOT NULL,
                total INTEGER NOT NULL,
                promo_code TEXT,
                shipping_method TEXT NOT NULL,
                customer_name TEXT NOT NULL,
                customer_email TEXT NOT NULL,
                customer_phone TEXT,
                address_line1 TEXT NOT NULL,
                address_line2 TEXT,
                city TEXT NOT NULL,
                state TEXT NOT NULL,
                postal_code TEXT NOT NULL,
                country TEXT NOT NULL,
                items_json TEXT NOT NULL,
                created_at TEXT NOT NULL,
                paid_at TEXT
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS newsletter (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                email TEXT UNIQUE NOT NULL,
                created_at TEXT NOT NULL
            )
            """
        )
        conn.execute(
            """
            CREATE TABLE IF NOT EXISTS tour_rsvps (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                show_id TEXT NOT NULL,
                email TEXT NOT NULL,
                city TEXT,
                created_at TEXT NOT NULL,
                UNIQUE(show_id, email)
            )
            """
        )
        conn.commit()


def active_providers() -> dict[str, Any]:
    rzp_ready = bool(RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET)
    stripe_ready = bool(STRIPE_SECRET_KEY)

    if REQUESTED_MODE == "razorpay":
        mode = "razorpay" if rzp_ready else "demo"
    elif REQUESTED_MODE == "stripe":
        mode = "stripe" if stripe_ready else "demo"
    elif REQUESTED_MODE == "demo":
        mode = "demo"
    else:
        if rzp_ready and stripe_ready:
            mode = "hybrid"
        elif rzp_ready:
            mode = "razorpay"
        elif stripe_ready:
            mode = "stripe"
        else:
            mode = "demo"

    return {
        "mode": mode,
        "razorpayEnabled": rzp_ready and mode in ("razorpay", "hybrid"),
        "razorpayKeyId": RAZORPAY_KEY_ID if (rzp_ready and mode in ("razorpay", "hybrid")) else None,
        "stripeEnabled": stripe_ready and mode in ("stripe", "hybrid"),
        "demoEnabled": mode == "demo",
        "freeShippingInr": FREE_SHIPPING_INR,
        "freeShippingUsd": FREE_SHIPPING_USD_CENTS / 100,
    }


def compute_totals(
    items: list[dict[str, Any]],
    currency: str,
    shipping_method: str,
    promo_code: str,
) -> dict[str, Any]:
    currency = "USD" if str(currency).upper() == "USD" else "INR"
    if not isinstance(items, list) or not items:
        raise ValueError("Your bag is empty.")

    normalized_items = []
    subtotal = 0

    for entry in items:
        if not isinstance(entry, dict):
            raise ValueError("Invalid cart item.")
        pid = str(entry.get("id", "")).strip()
        if pid not in CATALOG:
            raise ValueError(f"Unknown product ID: {pid}")
        product = CATALOG[pid]
        size = str(entry.get("size", "ONE SIZE")).strip().upper()
        if size not in product["sizes"]:
            size = product["sizes"][0]
        try:
            qty = int(entry.get("qty", 1))
        except (TypeError, ValueError):
            raise ValueError("Invalid quantity.")
        if qty < 1 or qty > 10:
            raise ValueError("Quantity must be between 1 and 10 per item.")

        unit = product["price_usd"] if currency == "USD" else product["price_inr"]
        line_total = unit * qty
        subtotal += line_total
        normalized_items.append(
            {
                "id": pid,
                "name": product["name"],
                "size": size,
                "color": str(entry.get("color", "Default"))[:40],
                "qty": qty,
                "unit_amount": unit,
                "line_total": line_total,
            }
        )

    code = str(promo_code or "").strip().upper()
    discount = 0
    applied_promo = None
    if code and code in PROMO_CODES:
        promo = PROMO_CODES[code]
        applied_promo = code
        if promo["type"] == "percent":
            discount = round(subtotal * promo["value"] / 100)
        elif promo["type"] == "flat_inr":
            discount = promo["flat_usd"] if currency == "USD" else promo["value"]
        discount = min(discount, subtotal)

    after_discount = subtotal - discount

    method = "express" if str(shipping_method).lower() == "express" else "standard"
    if currency == "USD":
        if method == "express":
            shipping = EXPRESS_SHIPPING_USD_CENTS
        else:
            shipping = 0 if after_discount >= FREE_SHIPPING_USD_CENTS else FLAT_SHIPPING_USD_CENTS
        tax = round(after_discount * 0.08)  # estimated sales tax
    else:
        if method == "express":
            shipping = EXPRESS_SHIPPING_INR
        else:
            shipping = 0 if after_discount >= FREE_SHIPPING_INR else FLAT_SHIPPING_INR
        # 5% apparel/media GST shown cleanly (inclusive-style estimate added at checkout)
        tax = round(after_discount * 0.05)

    total = max(0, after_discount + shipping + tax)
    return {
        "currency": currency,
        "items": normalized_items,
        "subtotal": subtotal,
        "discount": discount,
        "promo_code": applied_promo,
        "shipping_method": method,
        "shipping": shipping,
        "tax": tax,
        "total": total,
    }


def create_razorpay_order(order_code: str, amount_inr: int, receipt_email: str) -> dict[str, Any]:
    """Calls Razorpay Orders API directly via stdlib urllib (amount in paise)."""
    auth_raw = f"{RAZORPAY_KEY_ID}:{RAZORPAY_KEY_SECRET}".encode("utf-8")
    auth_hdr = "Basic " + base64.b64encode(auth_raw).decode("ascii")
    payload = json.dumps(
        {
            "amount": int(amount_inr * 100),  # Razorpay expects paise
            "currency": "INR",
            "receipt": order_code,
            "notes": {"order_code": order_code, "email": receipt_email, "store": "NIYAM SZN"},
        }
    ).encode("utf-8")
    req = urllib.request.Request(
        "https://api.razorpay.com/v1/orders",
        data=payload,
        method="POST",
        headers={
            "Authorization": auth_hdr,
            "Content-Type": "application/json",
            "User-Agent": "NiyamStorefront/1.0",
        },
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode("utf-8"))


def create_stripe_checkout_session(order_code: str, totals: dict[str, Any], email: str) -> dict[str, Any]:
    """Calls Stripe Checkout Sessions API directly via stdlib urllib."""
    form_data: list[tuple[str, str]] = [
        ("mode", "payment"),
        ("customer_email", email),
        ("client_reference_id", order_code),
        ("metadata[order_code]", order_code),
        ("success_url", f"{BASE_URL}/?checkout=success&order={urllib.parse.quote(order_code)}"),
        ("cancel_url", f"{BASE_URL}/?checkout=cancelled&order={urllib.parse.quote(order_code)}"),
    ]
    currency_lower = totals["currency"].lower()
    # Charge exact computed server total as a single order line item when promos/shipping/tax apply
    amount_minor = totals["total"] if currency_lower == "usd" else totals["total"] * 100
    form_data.extend(
        [
            ("line_items[0][quantity]", "1"),
            ("line_items[0][price_data][currency]", currency_lower),
            ("line_items[0][price_data][unit_amount]", str(int(amount_minor))),
            ("line_items[0][price_data][product_data][name]", f"NIYAM SZN Order {order_code}"),
            (
                "line_items[0][price_data][product_data][description]",
                f"{sum(i['qty'] for i in totals['items'])} official merch item(s)",
            ),
        ]
    )

    body = urllib.parse.urlencode(form_data).encode("utf-8")
    req = urllib.request.Request(
        "https://api.stripe.com/v1/checkout/sessions",
        data=body,
        method="POST",
        headers={
            "Authorization": f"Bearer {STRIPE_SECRET_KEY}",
            "Content-Type": "application/x-www-form-urlencoded",
            "User-Agent": "NiyamStorefront/1.0",
        },
    )
    with urllib.request.urlopen(req, timeout=15) as resp:
        return json.loads(resp.read().decode("utf-8"))


def verify_razorpay_signature(order_id: str, payment_id: str, signature: str) -> bool:
    if not RAZORPAY_KEY_SECRET:
        return False
    msg = f"{order_id}|{payment_id}".encode("utf-8")
    expected = hmac.new(RAZORPAY_KEY_SECRET.encode("utf-8"), msg, hashlib.sha256).hexdigest()
    return hmac.compare_digest(expected, signature)


def verify_stripe_webhook(payload_bytes: bytes, sig_header: str) -> bool:
    if not STRIPE_WEBHOOK_SECRET or not sig_header:
        return False
    parts: dict[str, list[str]] = {}
    for item in sig_header.split(","):
        if "=" in item:
            k, v = item.strip().split("=", 1)
            parts.setdefault(k, []).append(v)
    timestamps = parts.get("t", [])
    signatures = parts.get("v1", [])
    if not timestamps or not signatures:
        return False
    try:
        ts = int(timestamps[0])
    except ValueError:
        return False
    if abs(time.time() - ts) > 300:
        return False
    signed_payload = f"{ts}.".encode("utf-8") + payload_bytes
    expected = hmac.new(
        STRIPE_WEBHOOK_SECRET.encode("utf-8"), signed_payload, hashlib.sha256
    ).hexdigest()
    return any(hmac.compare_digest(expected, sig) for sig in signatures)


def sign_demo_token(order_code: str, provider_order_id: str) -> str:
    msg = f"{order_code}|{provider_order_id}".encode("utf-8")
    return hmac.new(DEMO_SECRET.encode("utf-8"), msg, hashlib.sha256).hexdigest()


def is_valid_email(email: str) -> bool:
    return bool(re.match(r"^[^@\s]+@[^@\s]+\.[^@\s]+$", email.strip()))


def generate_order_code() -> str:
    return f"NYM-{datetime.now().strftime('%y%m%d')}-{secrets.token_hex(3).upper()}"


def row_to_order_dict(row: sqlite3.Row) -> dict[str, Any]:
    return {
        "orderCode": row["order_code"],
        "status": row["status"],
        "paymentProvider": row["payment_provider"],
        "currency": row["currency"],
        "subtotal": row["subtotal"],
        "discount": row["discount"],
        "shipping": row["shipping"],
        "tax": row["tax"],
        "total": row["total"],
        "promoCode": row["promo_code"],
        "shippingMethod": row["shipping_method"],
        "customerName": row["customer_name"],
        "customerEmail": row["customer_email"],
        "city": row["city"],
        "state": row["state"],
        "country": row["country"],
        "items": json.loads(row["items_json"]),
        "createdAt": row["created_at"],
        "paidAt": row["paid_at"],
    }


class StoreHandler(BaseHTTPRequestHandler):
    server_version = "NiyamStorefront/1.0"

    def log_message(self, format: str, *args: Any) -> None:
        print(f"[{datetime.now().strftime('%H:%M:%S')}] {self.address_string()} - {format % args}")

    def send_security_headers(self) -> None:
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("X-Frame-Options", "SAMEORIGIN")
        self.send_header("Referrer-Policy", "strict-origin-when-cross-origin")

    def send_json(self, status: int, data: dict[str, Any]) -> None:
        body = json.dumps(data).encode("utf-8")
        self.send_response(status)
        self.send_security_headers()
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def read_body(self, max_bytes: int = 128 * 1024) -> bytes:
        length = int(self.headers.get("Content-Length", "0"))
        if length > max_bytes:
            raise ValueError("Request payload too large.")
        return self.rfile.read(length) if length > 0 else b""

    def read_json(self) -> dict[str, Any]:
        raw = self.read_body()
        if not raw:
            return {}
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("JSON object expected.")
        return data

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        path = parsed.path

        if path == "/api/config":
            return self.send_json(HTTPStatus.OK, active_providers())

        if path == "/api/catalog":
            return self.send_json(HTTPStatus.OK, {"items": CATALOG})

        if path.startswith("/api/orders/"):
            order_code = urllib.parse.unquote(path.removeprefix("/api/orders/")).strip().upper()
            qs = urllib.parse.parse_qs(parsed.query)
            email = (qs.get("email", [""])[0] or "").strip().lower()
            if not order_code or not email:
                return self.send_json(
                    HTTPStatus.BAD_REQUEST,
                    {"error": "Provide both order code and matching email address."},
                )
            with get_db() as conn:
                row = conn.execute(
                    "SELECT * FROM orders WHERE order_code = ? AND LOWER(customer_email) = ?",
                    (order_code, email),
                ).fetchone()
            if not row:
                return self.send_json(
                    HTTPStatus.NOT_FOUND,
                    {"error": "No matching order found for that order ID and email."},
                )
            return self.send_json(HTTPStatus.OK, {"order": row_to_order_dict(row)})

        # Static file serving with strict traversal and secret protection
        rel_path = path.lstrip("/") or "index.html"
        if rel_path.endswith("/"):
            rel_path += "index.html"

        try:
            target = (ROOT_DIR / rel_path).resolve()
            target.relative_to(ROOT_DIR)
        except ValueError:
            return self.send_json(HTTPStatus.FORBIDDEN, {"error": "Forbidden"})

        if target.name in BLOCKED_NAMES or target.name.startswith("."):
            return self.send_json(HTTPStatus.FORBIDDEN, {"error": "Forbidden"})

        if not target.is_file() or target.suffix.lower() not in ALLOWED_EXTENSIONS:
            return self.send_json(HTTPStatus.NOT_FOUND, {"error": "Not found"})

        mime, _ = mimetypes.guess_type(str(target))
        if target.suffix.lower() == ".js":
            mime = "application/javascript; charset=utf-8"
        elif target.suffix.lower() == ".css":
            mime = "text/css; charset=utf-8"
        elif target.suffix.lower() == ".html":
            mime = "text/html; charset=utf-8"

        data = target.read_bytes()
        self.send_response(HTTPStatus.OK)
        self.send_security_headers()
        self.send_header("Content-Type", mime or "application/octet-stream")
        self.send_header("Content-Length", str(len(data)))
        cache = "no-cache" if target.suffix.lower() in (".html", ".js", ".css") else "public, max-age=3600"
        self.send_header("Cache-Control", cache)
        self.end_headers()
        self.wfile.write(data)

    def do_POST(self) -> None:
        path = urllib.parse.urlparse(self.path).path

        try:
            if path == "/api/orders/create":
                return self.handle_create_order()
            if path == "/api/payments/razorpay/verify":
                return self.handle_verify_razorpay()
            if path == "/api/payments/demo/confirm":
                return self.handle_demo_confirm()
            if path == "/api/webhooks/razorpay":
                return self.handle_webhook_razorpay()
            if path == "/api/webhooks/stripe":
                return self.handle_webhook_stripe()
            if path == "/api/newsletter":
                return self.handle_newsletter()
            if path == "/api/rsvp":
                return self.handle_rsvp()
            return self.send_json(HTTPStatus.NOT_FOUND, {"error": "Endpoint not found."})
        except ValueError as exc:
            return self.send_json(HTTPStatus.BAD_REQUEST, {"error": str(exc)})
        except urllib.error.HTTPError as exc:
            err_body = exc.read().decode("utf-8", errors="replace")
            print(f"[GATEWAY ERROR] HTTP {exc.code}: {err_body}")
            return self.send_json(
                HTTPStatus.BAD_GATEWAY,
                {"error": "Payment gateway rejected the request. Check API keys in .env."},
            )
        except Exception as exc:
            print(f"[SERVER ERROR] {exc}")
            return self.send_json(
                HTTPStatus.INTERNAL_SERVER_ERROR,
                {"error": "Unexpected server error while processing request."},
            )

    def handle_create_order(self) -> None:
        payload = self.read_json()
        shipping = payload.get("shipping") or {}
        if not isinstance(shipping, dict):
            raise ValueError("Shipping information is required.")

        required_fields = {
            "fullName": "Full name",
            "email": "Email address",
            "address1": "Street address",
            "city": "City",
            "state": "State",
            "postalCode": "PIN / Postal code",
            "country": "Country",
        }
        for key, label in required_fields.items():
            if not str(shipping.get(key, "")).strip():
                raise ValueError(f"{label} is required.")

        email = str(shipping["email"]).strip()
        if not is_valid_email(email):
            raise ValueError("Please enter a valid email address.")

        currency = str(payload.get("currency", "INR")).upper()
        totals = compute_totals(
            items=payload.get("items", []),
            currency=currency,
            shipping_method=payload.get("shippingMethod", "standard"),
            promo_code=payload.get("promoCode", ""),
        )

        providers = active_providers()
        requested_provider = str(payload.get("provider", "")).lower()

        # Select payment gateway safely
        if requested_provider == "stripe" and providers["stripeEnabled"]:
            provider = "stripe"
        elif requested_provider == "razorpay" and providers["razorpayEnabled"]:
            provider = "razorpay"
        elif providers["razorpayEnabled"] and currency == "INR":
            provider = "razorpay"
        elif providers["stripeEnabled"]:
            provider = "stripe"
        elif providers["razorpayEnabled"]:
            provider = "razorpay"
        else:
            provider = "demo"

        order_code = generate_order_code()
        provider_order_id = None
        response_extra: dict[str, Any] = {}

        if provider == "razorpay":
            if currency != "INR":
                raise ValueError("Razorpay checkout requires INR currency. Switch to INR or Stripe.")
            rzp_order = create_razorpay_order(order_code, totals["total"], email)
            provider_order_id = rzp_order["id"]
            response_extra = {
                "razorpay": {
                    "keyId": RAZORPAY_KEY_ID,
                    "orderId": provider_order_id,
                    "amount": rzp_order["amount"],
                    "currency": "INR",
                }
            }
        elif provider == "stripe":
            session = create_stripe_checkout_session(order_code, totals, email)
            provider_order_id = session["id"]
            response_extra = {"stripe": {"sessionId": session["id"], "url": session["url"]}}
        else:
            provider_order_id = f"demo_ord_{secrets.token_hex(6)}"
            response_extra = {
                "demo": {
                    "orderId": provider_order_id,
                    "token": sign_demo_token(order_code, provider_order_id),
                }
            }

        with get_db() as conn:
            conn.execute(
                """
                INSERT INTO orders (
                    order_code, status, payment_provider, provider_order_id,
                    currency, subtotal, discount, shipping, tax, total, promo_code,
                    shipping_method, customer_name, customer_email, customer_phone,
                    address_line1, address_line2, city, state, postal_code, country,
                    items_json, created_at
                ) VALUES (?, 'PENDING_PAYMENT', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    order_code,
                    provider,
                    provider_order_id,
                    totals["currency"],
                    totals["subtotal"],
                    totals["discount"],
                    totals["shipping"],
                    totals["tax"],
                    totals["total"],
                    totals["promo_code"],
                    totals["shipping_method"],
                    str(shipping["fullName"]).strip()[:100],
                    email[:120],
                    str(shipping.get("phone", "")).strip()[:30],
                    str(shipping["address1"]).strip()[:200],
                    str(shipping.get("address2", "")).strip()[:200],
                    str(shipping["city"]).strip()[:80],
                    str(shipping["state"]).strip()[:80],
                    str(shipping["postalCode"]).strip()[:24],
                    str(shipping["country"]).strip()[:60],
                    json.dumps(totals["items"]),
                    utc_now(),
                ),
            )
            conn.commit()

        return self.send_json(
            HTTPStatus.CREATED,
            {
                "orderCode": order_code,
                "provider": provider,
                "totals": totals,
                **response_extra,
            },
        )

    def handle_verify_razorpay(self) -> None:
        data = self.read_json()
        order_code = str(data.get("orderCode", "")).strip().upper()
        rzp_order_id = str(data.get("razorpay_order_id", "")).strip()
        rzp_payment_id = str(data.get("razorpay_payment_id", "")).strip()
        rzp_signature = str(data.get("razorpay_signature", "")).strip()

        if not all([order_code, rzp_order_id, rzp_payment_id, rzp_signature]):
            raise ValueError("Missing Razorpay payment verification fields.")

        if not verify_razorpay_signature(rzp_order_id, rzp_payment_id, rzp_signature):
            return self.send_json(
                HTTPStatus.UNAUTHORIZED,
                {"error": "Payment signature verification failed. Order was NOT marked paid."},
            )

        with get_db() as conn:
            row = conn.execute(
                "SELECT * FROM orders WHERE order_code = ? AND provider_order_id = ?",
                (order_code, rzp_order_id),
            ).fetchone()
            if not row:
                return self.send_json(HTTPStatus.NOT_FOUND, {"error": "Order not found."})
            paid_at = utc_now()
            conn.execute(
                "UPDATE orders SET status = 'PAID', provider_payment_id = ?, paid_at = ? WHERE id = ?",
                (rzp_payment_id, paid_at, row["id"]),
            )
            conn.commit()
            updated = conn.execute("SELECT * FROM orders WHERE id = ?", (row["id"],)).fetchone()

        return self.send_json(HTTPStatus.OK, {"verified": True, "order": row_to_order_dict(updated)})

    def handle_demo_confirm(self) -> None:
        if active_providers()["mode"] != "demo":
            return self.send_json(
                HTTPStatus.FORBIDDEN,
                {"error": "Demo confirmation is disabled when a live payment gateway is active."},
            )
        data = self.read_json()
        order_code = str(data.get("orderCode", "")).strip().upper()
        demo_order_id = str(data.get("demoOrderId", "")).strip()
        token = str(data.get("token", "")).strip()
        method_label = str(data.get("method", "UPI / Card (Sandbox)")).strip()[:40]

        expected = sign_demo_token(order_code, demo_order_id)
        if not hmac.compare_digest(expected, token):
            return self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "Invalid sandbox token."})

        with get_db() as conn:
            row = conn.execute(
                "SELECT * FROM orders WHERE order_code = ? AND provider_order_id = ? AND payment_provider = 'demo'",
                (order_code, demo_order_id),
            ).fetchone()
            if not row:
                return self.send_json(HTTPStatus.NOT_FOUND, {"error": "Sandbox order not found."})
            paid_at = utc_now()
            payment_ref = f"demo_pay_{secrets.token_hex(5)} ({method_label})"
            conn.execute(
                "UPDATE orders SET status = 'PAID_SANDBOX', provider_payment_id = ?, paid_at = ? WHERE id = ?",
                (payment_ref, paid_at, row["id"]),
            )
            conn.commit()
            updated = conn.execute("SELECT * FROM orders WHERE id = ?", (row["id"],)).fetchone()

        return self.send_json(HTTPStatus.OK, {"verified": True, "order": row_to_order_dict(updated)})

    def handle_webhook_razorpay(self) -> None:
        raw = self.read_body()
        sig = self.headers.get("X-Razorpay-Signature", "")
        if not RAZORPAY_WEBHOOK_SECRET:
            return self.send_json(HTTPStatus.SERVICE_UNAVAILABLE, {"error": "Webhook secret not set."})
        expected = hmac.new(RAZORPAY_WEBHOOK_SECRET.encode("utf-8"), raw, hashlib.sha256).hexdigest()
        if not hmac.compare_digest(expected, sig):
            return self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "Invalid webhook signature."})

        event = json.loads(raw.decode("utf-8"))
        if event.get("event") in ("payment.captured", "order.paid"):
            pay_entity = event.get("payload", {}).get("payment", {}).get("entity", {})
            rzp_order_id = pay_entity.get("order_id")
            rzp_payment_id = pay_entity.get("id")
            if rzp_order_id:
                with get_db() as conn:
                    conn.execute(
                        "UPDATE orders SET status = 'PAID', provider_payment_id = COALESCE(provider_payment_id, ?), paid_at = COALESCE(paid_at, ?) WHERE provider_order_id = ?",
                        (rzp_payment_id, utc_now(), rzp_order_id),
                    )
                    conn.commit()
        return self.send_json(HTTPStatus.OK, {"received": True})

    def handle_webhook_stripe(self) -> None:
        raw = self.read_body()
        sig = self.headers.get("Stripe-Signature", "")
        if not verify_stripe_webhook(raw, sig):
            return self.send_json(HTTPStatus.UNAUTHORIZED, {"error": "Invalid Stripe signature."})

        event = json.loads(raw.decode("utf-8"))
        if event.get("type") == "checkout.session.completed":
            session = event.get("data", {}).get("object", {})
            session_id = session.get("id")
            payment_intent = session.get("payment_intent")
            if session_id:
                with get_db() as conn:
                    conn.execute(
                        "UPDATE orders SET status = 'PAID', provider_payment_id = COALESCE(provider_payment_id, ?), paid_at = COALESCE(paid_at, ?) WHERE provider_order_id = ?",
                        (payment_intent, utc_now(), session_id),
                    )
                    conn.commit()
        return self.send_json(HTTPStatus.OK, {"received": True})

    def handle_newsletter(self) -> None:
        data = self.read_json()
        email = str(data.get("email", "")).strip().lower()
        if not is_valid_email(email):
            raise ValueError("Please enter a valid email address.")
        with get_db() as conn:
            conn.execute(
                "INSERT OR IGNORE INTO newsletter (email, created_at) VALUES (?, ?)",
                (email, utc_now()),
            )
            conn.commit()
        return self.send_json(
            HTTPStatus.OK,
            {"subscribed": True, "message": "Welcome to the Inner Circle. Use code NIYAMSZN10 for 10% off."},
        )

    def handle_rsvp(self) -> None:
        data = self.read_json()
        show_id = str(data.get("showId", "")).strip()[:60]
        email = str(data.get("email", "")).strip().lower()
        city = str(data.get("city", "")).strip()[:80]
        if not show_id or not is_valid_email(email):
            raise ValueError("Provide a valid email address.")
        with get_db() as conn:
            conn.execute(
                "INSERT OR IGNORE INTO tour_rsvps (show_id, email, city, created_at) VALUES (?, ?, ?, ?)",
                (show_id, email, city, utc_now()),
            )
            conn.commit()
        return self.send_json(
            HTTPStatus.OK,
            {"saved": True, "message": "You're on the early-access list. We'll notify you before tickets drop."},
        )


def main() -> None:
    init_db()
    providers = active_providers()
    server = ThreadingHTTPServer((HOST, PORT), StoreHandler)
    print("=" * 64)
    print("  NIYAM SZN — Official Merch Storefront & Payment Backend")
    print("=" * 64)
    print(f"  Store URL     : {BASE_URL}")
    print(f"  Payment Mode  : {providers['mode'].upper()}")
    print(f"  Razorpay Live : {'YES' if providers['razorpayEnabled'] else 'NO (add keys to .env)'}")
    print(f"  Stripe Live   : {'YES' if providers['stripeEnabled'] else 'NO (add keys to .env)'}")
    print(f"  Database      : {DB_PATH.name}")
    print("=" * 64)
    print("  Press Ctrl+C to stop the server.\n")
    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nShutting down NIYAM SZN server...")
        server.server_close()


if __name__ == "__main__":
    main()
