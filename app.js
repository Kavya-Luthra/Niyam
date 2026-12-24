/**
 * NIYAM — Modern Minimalist Dark Editorial Storefront Engine
 */

import {
  BRAND,
  DISCOGRAPHY,
  PRODUCTS,
  PROMO_HINTS,
  SMART_SEARCH_CHIPS,
  TOUR_DATES,
  VISUALS,
} from "./data.js";
import {
  confirmDemoPayment,
  createServerOrder,
  fetchGatewayConfig,
  getGatewayConfig,
  launchRazorpayCheckout,
  lookupOrder,
} from "./payment.js";

const STORAGE_KEYS = {
  cart: "niyam_cart_v2",
  wishlist: "niyam_wishlist_v2",
  currency: "niyam_currency_v2",
  orders: "niyam_orders_v2",
};

const PROMO_RULES = {
  NIYAMSZN10: { type: "percent", value: 10 },
  TUMSETUMTAK: { type: "percent", value: 15 },
  FIRSTDROP: { type: "flat", inr: 250, usd: 5 },
};

const state = {
  category: "all",
  collection: "all",
  sort: "featured",
  currency: loadJSON(STORAGE_KEYS.currency, "INR") === "USD" ? "USD" : "INR",
  cart: loadJSON(STORAGE_KEYS.cart, []),
  wishlist: loadJSON(STORAGE_KEYS.wishlist, []),
  recentOrders: loadJSON(STORAGE_KEYS.orders, []),
  promoCode: "",
  activeTrackId: DISCOGRAPHY[0].id,
  igFilter: "all",
  spotlightQty: 1,
  checkoutShipping: null,
  selectedGateway: "razorpay",
  selectedDemoMethod: "UPI / GPay (Sandbox)",
};

function loadJSON(key, fallback) {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch {
    return fallback;
  }
}

function saveJSON(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // ignore storage errors
  }
}

function esc(value) {
  return String(value ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#039;");
}

function formatMoney(amount, currency = state.currency) {
  if (currency === "USD") {
    return `$${Number(amount).toLocaleString("en-US", {
      minimumFractionDigits: Number.isInteger(amount) ? 0 : 2,
      maximumFractionDigits: 2,
    })}`;
  }
  return `₹${Math.round(Number(amount)).toLocaleString("en-IN")}`;
}

function unitPrice(product, currency = state.currency) {
  return currency === "USD" ? product.priceUsd : product.priceInr;
}

function getProduct(id) {
  return PRODUCTS.find((p) => p.id === id);
}

function toast(message) {
  const stack = document.getElementById("toastStack");
  if (!stack) return;
  const el = document.createElement("div");
  el.className = "toast";
  el.textContent = message;
  stack.appendChild(el);
  setTimeout(() => {
    el.style.opacity = "0";
    el.style.transform = "translateY(8px)";
    el.style.transition = "all 0.25s ease";
    setTimeout(() => el.remove(), 250);
  }, 2600);
}

// ---------- Overlays ----------

const backdrop = document.getElementById("globalBackdrop");
const PANELS = [
  "bagDrawer",
  "ordersDrawer",
  "mobileNavDrawer",
  "quickviewModal",
  "searchModal",
  "checkoutModal",
  "lightboxModal",
  "rsvpModal",
];

function closeAllOverlays() {
  PANELS.forEach((id) => document.getElementById(id)?.classList.remove("open"));
  backdrop.classList.remove("open");
  document.body.style.overflow = "";
  const vid = document.querySelector("#lightboxModal video");
  if (vid) vid.pause();
}

function openOverlay(id) {
  closeAllOverlays();
  document.getElementById(id)?.classList.add("open");
  backdrop.classList.add("open");
  document.body.style.overflow = "hidden";
}

function switchOrdersTab(tab) {
  document.querySelectorAll("[data-orders-tab]").forEach((b) => {
    b.classList.toggle("active", b.dataset.ordersTab === tab);
  });
  document.getElementById("ordersTrackPanel").classList.toggle("hidden", tab !== "track");
  document.getElementById("ordersWishlistPanel").classList.toggle("hidden", tab !== "wishlist");
}

// ---------- Totals (mirrors server.py) ----------

function calculateBagTotals(shippingMethod = "standard") {
  const currency = state.currency;
  let subtotal = 0;
  for (const item of state.cart) {
    const p = getProduct(item.id);
    if (p) subtotal += unitPrice(p, currency) * item.qty;
  }

  let discount = 0;
  const code = state.promoCode.trim().toUpperCase();
  const rule = PROMO_RULES[code];
  if (rule && subtotal > 0) {
    discount =
      rule.type === "percent"
        ? Math.round((subtotal * rule.value) / 100)
        : currency === "USD"
        ? rule.usd
        : rule.inr;
    discount = Math.min(discount, subtotal);
  }

  const afterDiscount = subtotal - discount;
  const freeThreshold = currency === "USD" ? 65 : 2999;
  const stdRate = currency === "USD" ? 12 : 149;
  const expRate = currency === "USD" ? 24 : 299;
  const shipping =
    subtotal === 0
      ? 0
      : shippingMethod === "express"
      ? expRate
      : afterDiscount >= freeThreshold
      ? 0
      : stdRate;
  const tax = Math.round(afterDiscount * (currency === "USD" ? 0.08 : 0.05));
  const total = Math.max(0, afterDiscount + shipping + tax);

  return {
    currency,
    subtotal,
    discount,
    appliedPromo: rule ? code : "",
    freeThreshold,
    afterDiscount,
    shipping,
    stdShipDisplay: afterDiscount >= freeThreshold ? 0 : stdRate,
    expShipDisplay: expRate,
    tax,
    total,
  };
}

// ---------- Rendering ----------

function getFilteredProducts() {
  let list = [...PRODUCTS];
  if (state.category !== "all") list = list.filter((p) => p.category === state.category);
  if (state.collection !== "all") list = list.filter((p) => p.collection === state.collection);
  switch (state.sort) {
    case "price-asc":
      list.sort((a, b) => unitPrice(a) - unitPrice(b));
      break;
    case "price-desc":
      list.sort((a, b) => unitPrice(b) - unitPrice(a));
      break;
    case "limited":
      list.sort((a, b) => a.stock - b.stock);
      break;
    default:
      list.sort((a, b) => a.sortOrder - b.sortOrder);
  }
  return list;
}

function renderProducts() {
  const grid = document.getElementById("productGrid");
  const list = getFilteredProducts();

  if (!list.length) {
    grid.innerHTML = `<p class="muted" style="grid-column:1/-1;padding:3rem 0;text-align:center;">No pieces match that filter.</p>`;
    return;
  }

  grid.innerHTML = list
    .map((p) => {
      const saved = state.wishlist.includes(p.id);
      const defaultSize = p.sizes[0];
      const defaultColor = p.colors[0].name;

      return `
      <article class="product-card">
        <div class="product-media" data-quickview="${esc(p.id)}">
          <span class="card-badge">${esc(p.badge)}</span>
          <button
            type="button"
            class="card-wish ${saved ? "saved" : ""}"
            data-wishlist="${esc(p.id)}"
            aria-label="${saved ? "Remove from saved" : "Save item"}"
          >${saved ? "♥" : "♡"}</button>
          <img src="${esc(p.image)}" alt="${esc(p.name)}" class="main-img" loading="lazy" />
          <img src="${esc(p.altImage)}" alt="" class="alt-img" loading="lazy" aria-hidden="true" />
          <button
            type="button"
            class="card-quick-bag"
            data-quick-add="${esc(p.id)}"
            data-size="${esc(defaultSize)}"
            data-color="${esc(defaultColor)}"
            aria-label="Quick add ${esc(p.name)} to bag"
            title="Add to bag"
          >
            <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8">
              <path d="M6 2 3 6v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2V6l-3-4z"></path>
              <line x1="3" y1="6" x2="21" y2="6"></line>
              <path d="M16 10a4 4 0 0 1-8 0"></path>
            </svg>
          </button>
        </div>
        <div class="card-meta">
          <h3 class="card-title" data-quickview="${esc(p.id)}">${esc(p.name)}</h3>
          <span class="card-price">${formatMoney(unitPrice(p))}</span>
        </div>
        <span class="card-sub">${esc(p.collection)}</span>
      </article>
      `;
    })
    .join("");
}

function renderSpotlight() {
  const vinyl = getProduct("niyam-anthology-vinyl");
  if (!vinyl) return;
  document.getElementById("spotlightPrice").textContent = formatMoney(unitPrice(vinyl));
  document.getElementById("spotQtyVal").textContent = String(state.spotlightQty);
}

function renderDiscography() {
  document.getElementById("trackList").innerHTML = DISCOGRAPHY.map(
    (t, i) => `
      <button type="button" class="track-row ${t.id === state.activeTrackId ? "active" : ""}" data-track-id="${esc(t.id)}">
        <span class="track-idx">${String(i + 1).padStart(2, "0")}</span>
        <div>
          <div class="track-name">${esc(t.title)}</div>
          <div class="track-meta">${esc(t.streams)} · ${esc(t.mood)}</div>
        </div>
        <span class="track-dur">${esc(t.duration)}</span>
      </button>
    `
  ).join("");

  const active = DISCOGRAPHY.find((t) => t.id === state.activeTrackId) || DISCOGRAPHY[0];
  document.getElementById("activeTrackCover").src = active.cover;
  document.getElementById("activeTrackType").textContent = active.type;
  document.getElementById("activeTrackTitle").textContent = active.title;
  document.getElementById("activeTrackStats").textContent = `${active.streams} · ${active.duration} · ${active.year}`;
  document.getElementById("activeTrackSpotifyUrl").href = active.spotifyUrl;

  const frame = document.getElementById("spotifyEmbedFrame");
  const nextSrc = `https://open.spotify.com/embed/track/${active.trackId}?utm_source=generator&theme=0`;
  if (frame.src !== nextSrc) frame.src = nextSrc;
}

function renderVisuals() {
  const items =
    state.igFilter === "all"
      ? VISUALS
      : VISUALS.filter((item) => item.type === state.igFilter);

  document.getElementById("visualsGrid").innerHTML = items
    .map(
      (item) => `
      <article class="ig-card" data-ig-type="${esc(item.type)}">
        <div class="ig-card-head">
          <a
            href="${esc(item.url)}"
            target="_blank"
            rel="noopener noreferrer"
            class="ig-card-link"
          >${esc(item.index)} / ${esc(item.typeLabel)} · Open on Instagram ↗</a>
          <span class="ig-card-type">${esc(item.typeLabel)}</span>
        </div>
        <div class="ig-frame-wrap">
          <iframe
            src="${esc(item.embedUrl)}"
            title="Niyam Instagram ${esc(item.typeLabel)} — ${esc(item.title)}"
            loading="lazy"
            allow="encrypted-media; picture-in-picture"
            allowfullscreen
            scrolling="yes"
          ></iframe>
        </div>
      </article>
    `
    )
    .join("");
}

function renderTourDates() {
  document.getElementById("tourTable").innerHTML = TOUR_DATES.map(
    (s) => `
      <div class="tour-row">
        <div>
          <div class="tour-date">${esc(s.date)}</div>
          <span class="micro-label">${esc(s.meta)}</span>
        </div>
        <div>
          <div class="tour-city">${esc(s.city)}</div>
          <span class="micro-label">${esc(s.venue)}</span>
        </div>
        <div class="tour-note">${esc(s.note)}</div>
        <div>
          <button type="button" class="btn ${s.featured ? "btn-primary" : "btn-outline"}" data-rsvp-id="${esc(s.id)}">
            ${s.featured ? "RSVP ↗" : "Notify"}
          </button>
        </div>
      </div>
    `
  ).join("");
}

function renderBag() {
  const count = state.cart.reduce((s, i) => s + i.qty, 0);
  document.getElementById("bagCount").textContent = String(count);
  const mCount = document.getElementById("mnavBagCount");
  if (mCount) mCount.textContent = String(count);
  document.getElementById("bagSubtotalMeta").textContent = `${count} item${count === 1 ? "" : "s"}`;

  const totals = calculateBagTotals("standard");
  const rem = Math.max(0, totals.freeThreshold - totals.afterDiscount);
  const pct = Math.min(100, Math.round((totals.afterDiscount / totals.freeThreshold) * 100));

  document.getElementById("shippingProgressText").textContent =
    totals.subtotal === 0
      ? `Free standard shipping above ${formatMoney(totals.freeThreshold)}`
      : rem === 0
      ? "Free standard shipping unlocked"
      : `Add ${formatMoney(rem)} more for free shipping`;
  document.getElementById("shippingProgressFill").style.width = `${pct}%`;

  const itemsEl = document.getElementById("bagItems");
  if (!state.cart.length) {
    itemsEl.innerHTML = `<p class="muted center-text" style="padding:3rem 0;">Your bag is empty.</p>`;
  } else {
    itemsEl.innerHTML = state.cart
      .map((item, idx) => {
        const p = getProduct(item.id);
        if (!p) return "";
        return `
          <div class="bag-item">
            <img src="${esc(p.image)}" alt="${esc(p.name)}" />
            <div>
              <h4 class="bag-item-title">${esc(p.name)}</h4>
              <div class="bag-item-meta">${esc(item.color)} · ${esc(item.size)}</div>
              <div class="bag-item-bottom">
                <div class="qty-mini">
                  <button type="button" data-qty-idx="${idx}" data-delta="-1" aria-label="Decrease">−</button>
                  <span>${item.qty}</span>
                  <button type="button" data-qty-idx="${idx}" data-delta="1" aria-label="Increase">+</button>
                </div>
                <span class="mono">${formatMoney(unitPrice(p) * item.qty)}</span>
              </div>
            </div>
          </div>
        `;
      })
      .join("");
  }

  document.getElementById("bagSummaryRows").innerHTML = `
    <div class="summary-row"><span>Subtotal</span><span>${formatMoney(totals.subtotal)}</span></div>
    ${
      totals.discount > 0
        ? `<div class="summary-row" style="color:var(--accent)"><span>Promo (${esc(
            totals.appliedPromo
          )})</span><span>−${formatMoney(totals.discount)}</span></div>`
        : ""
    }
    <div class="summary-row"><span>Shipping</span><span>${
      totals.subtotal === 0 ? "—" : totals.shipping === 0 ? "Free" : formatMoney(totals.shipping)
    }</span></div>
    <div class="summary-row"><span>Est. Tax</span><span>${formatMoney(totals.tax)}</span></div>
    <div class="summary-row total"><span>Total</span><span>${formatMoney(totals.total)}</span></div>
  `;

  document.getElementById("checkoutOpenBtn").disabled = state.cart.length === 0;
}

function addToCart(productId, size, color, qty = 1) {
  const p = getProduct(productId);
  if (!p) return;
  const finalSize = size && p.sizes.includes(size) ? size : p.sizes[0];
  const finalColor = color || p.colors[0].name;
  const existing = state.cart.find(
    (i) => i.id === productId && i.size === finalSize && i.color === finalColor
  );
  if (existing) existing.qty = Math.min(10, existing.qty + qty);
  else state.cart.push({ id: productId, size: finalSize, color: finalColor, qty });
  saveJSON(STORAGE_KEYS.cart, state.cart);
  renderBag();
  toast(`Added ${p.name} (${finalSize})`);
}

function updateCartQty(idx, delta) {
  const item = state.cart[idx];
  if (!item) return;
  item.qty += delta;
  if (item.qty <= 0) state.cart.splice(idx, 1);
  else if (item.qty > 10) item.qty = 10;
  saveJSON(STORAGE_KEYS.cart, state.cart);
  renderBag();
}

function toggleWishlist(id) {
  const i = state.wishlist.indexOf(id);
  if (i >= 0) {
    state.wishlist.splice(i, 1);
    toast("Removed from saved");
  } else {
    state.wishlist.push(id);
    toast("Saved to wishlist");
  }
  saveJSON(STORAGE_KEYS.wishlist, state.wishlist);
  renderProducts();
  renderWishlist();
}

function renderWishlist() {
  const count = state.wishlist.length;
  document.getElementById("wishlistCount").textContent = String(count);
  document.getElementById("wishlistDot").classList.toggle("hidden", count === 0);

  const el = document.getElementById("wishlistItems");
  if (!count) {
    el.innerHTML = `<p class="muted center-text" style="padding:2rem 0;">No saved items yet.</p>`;
    return;
  }
  el.innerHTML = state.wishlist
    .map((id) => {
      const p = getProduct(id);
      if (!p) return "";
      return `
        <div class="wish-row">
          <img src="${esc(p.image)}" alt="${esc(p.name)}" />
          <div>
            <strong style="display:block;font-size:0.86rem;">${esc(p.name)}</strong>
            <span class="micro-label">${formatMoney(unitPrice(p))}</span>
          </div>
          <div style="display:flex;flex-direction:column;gap:0.35rem;">
            <button type="button" class="micro-label" style="color:var(--ink)" data-quickview="${esc(p.id)}">View</button>
            <button type="button" class="micro-label" data-wishlist="${esc(p.id)}">Remove</button>
          </div>
        </div>
      `;
    })
    .join("");
}

// ---------- Quick View Modal (Flat Editorial Split) ----------

function openQuickView(productId) {
  const p = getProduct(productId);
  if (!p) return;
  let size = p.sizes[0];
  let color = p.colors[0].name;
  let qty = 1;

  const body = document.getElementById("quickviewBody");
  body.innerHTML = `
    <div class="qv-left">
      <img src="${esc(p.image)}" alt="${esc(p.name)}" class="qv-main" id="qvMainImg" />
      <div class="qv-thumbs">
        <button type="button" class="qv-thumb active" data-img="${esc(p.image)}"><img src="${esc(p.image)}" alt="" /></button>
        <button type="button" class="qv-thumb" data-img="${esc(p.altImage)}"><img src="${esc(p.altImage)}" alt="" /></button>
      </div>
    </div>
    <div class="qv-right">
      <div>
        <span class="micro-label">${esc(p.sku)} · ${esc(p.badge)}</span>
        <h2 class="qv-title">${esc(p.name)}</h2>
        <p class="spotlight-price" style="margin:0.4rem 0 0;">${formatMoney(unitPrice(p))}</p>
      </div>

      <div>
        <span class="micro-label">Color: <strong id="qvColorLbl" style="color:var(--ink)">${esc(color)}</strong></span>
        <div class="color-row">
          ${p.colors
            .map(
              (c, i) => `
              <button type="button" class="color-pill ${i === 0 ? "active" : ""}" data-color="${esc(c.name)}">
                <span class="color-dot" style="background:${esc(c.hex)}"></span>
                <span>${esc(c.name)}</span>
              </button>
            `
            )
            .join("")}
        </div>
      </div>

      <div>
        <span class="micro-label">Size</span>
        <div class="size-row">
          ${p.sizes
            .map((s, i) => `<button type="button" class="size-box ${i === 0 ? "active" : ""}" data-size="${esc(s)}">${esc(s)}</button>`)
            .join("")}
        </div>
      </div>

      <p style="margin:0;font-size:0.88rem;color:var(--ink-soft);line-height:1.6;">${esc(p.description)}</p>

      <div class="accordion-group" style="margin:0.25rem 0 0.5rem;">
        <details>
          <summary><span>Specifications</span><span class="acc-icon">+</span></summary>
          <p>${esc(p.fabric)} · ${esc(p.fit)}. ${esc(p.specs.join(" · "))}</p>
        </details>
        <details>
          <summary><span>Shipping &amp; Returns</span><span class="acc-icon">+</span></summary>
          <p>${esc(p.shippingNote)}</p>
        </details>
      </div>

      <div class="spotlight-buy-bar">
        <div class="flat-qty">
          <button type="button" id="qvMinus" aria-label="Decrease">−</button>
          <span id="qvQty">1</span>
          <button type="button" id="qvPlus" aria-label="Increase">+</button>
        </div>
        <button type="button" class="btn btn-primary btn-flex" id="qvAddBtn">Add to Cart</button>
      </div>
    </div>
  `;

  body.querySelectorAll(".qv-thumb").forEach((t) =>
    t.addEventListener("click", () => {
      body.querySelectorAll(".qv-thumb").forEach((x) => x.classList.remove("active"));
      t.classList.add("active");
      document.getElementById("qvMainImg").src = t.dataset.img;
    })
  );
  body.querySelectorAll(".color-pill").forEach((btn) =>
    btn.addEventListener("click", () => {
      body.querySelectorAll(".color-pill").forEach((x) => x.classList.remove("active"));
      btn.classList.add("active");
      color = btn.dataset.color;
      document.getElementById("qvColorLbl").textContent = color;
    })
  );
  body.querySelectorAll(".size-box").forEach((btn) =>
    btn.addEventListener("click", () => {
      body.querySelectorAll(".size-box").forEach((x) => x.classList.remove("active"));
      btn.classList.add("active");
      size = btn.dataset.size;
    })
  );
  document.getElementById("qvMinus").addEventListener("click", () => {
    qty = Math.max(1, qty - 1);
    document.getElementById("qvQty").textContent = String(qty);
  });
  document.getElementById("qvPlus").addEventListener("click", () => {
    qty = Math.min(10, qty + 1);
    document.getElementById("qvQty").textContent = String(qty);
  });
  document.getElementById("qvAddBtn").addEventListener("click", () => {
    addToCart(p.id, size, color, qty);
    openOverlay("bagDrawer");
  });

  openOverlay("quickviewModal");
}

// ---------- Search with Smart Chips ----------

function renderSearchChips() {
  document.getElementById("searchChips").innerHTML = SMART_SEARCH_CHIPS.map(
    (chip) => `<button type="button" class="search-chip" data-chip="${esc(chip)}">${esc(chip)}</button>`
  ).join("");
}

function renderSearchResults(query) {
  const q = query.trim().toLowerCase();
  let matchingProducts = PRODUCTS;
  if (q === "hoodie under ₹4,000") {
    matchingProducts = PRODUCTS.filter((p) => p.name.toLowerCase().includes("hoodie") && p.priceInr < 4000);
  } else if (q) {
    matchingProducts = PRODUCTS.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        p.category.toLowerCase().includes(q) ||
        p.collection.toLowerCase().includes(q) ||
        p.description.toLowerCase().includes(q)
    );
  }
  const matchingTracks = DISCOGRAPHY.filter(
    (t) => !q || t.title.toLowerCase().includes(q) || t.mood.toLowerCase().includes(q)
  );

  let html = "";
  if (matchingProducts.length) {
    html += `<p class="micro-label" style="padding:0.4rem 0.75rem;">Releases</p>`;
    html += matchingProducts
      .map(
        (p) => `
        <button type="button" class="search-row" data-search-product="${esc(p.id)}">
          <img src="${esc(p.image)}" alt="" />
          <div style="flex:1;">
            <strong style="display:block;font-size:0.88rem;">${esc(p.name)}</strong>
            <span class="micro-label">${esc(p.collection)}</span>
          </div>
          <span class="mono">${formatMoney(unitPrice(p))}</span>
        </button>
      `
      )
      .join("");
  }
  if (matchingTracks.length) {
    html += `<p class="micro-label" style="padding:0.75rem 0.75rem 0.25rem;">Music</p>`;
    html += matchingTracks
      .slice(0, 4)
      .map(
        (t) => `
        <button type="button" class="search-row" data-search-track="${esc(t.id)}">
          <img src="${esc(t.cover)}" alt="" />
          <div style="flex:1;">
            <strong style="display:block;font-size:0.88rem;">${esc(t.title)}</strong>
            <span class="micro-label">${esc(t.streams)}</span>
          </div>
          <span class="micro-label" style="color:var(--ink)">Play ↗</span>
        </button>
      `
      )
      .join("");
  }
  document.getElementById("searchResults").innerHTML =
    html || `<p class="muted center-text" style="padding:2rem;">No results found.</p>`;
}

// ---------- Secure Multi-Step Checkout ----------

function setCheckoutStep(step) {
  document.querySelectorAll("[data-step-ind]").forEach((el) => {
    el.classList.toggle("active", Number(el.dataset.stepInd) === step);
  });
  document.querySelectorAll("[data-step-view]").forEach((el) => {
    el.classList.toggle("hidden", Number(el.dataset.stepView) !== step);
  });
}

function openCheckout() {
  if (!state.cart.length) return toast("Add an item first.");
  const totals = calculateBagTotals("standard");
  document.getElementById("stdShipPrice").textContent =
    totals.stdShipDisplay === 0 ? "Free" : formatMoney(totals.stdShipDisplay);
  document.getElementById("expShipPrice").textContent = formatMoney(totals.expShipDisplay);

  const cfg = getGatewayConfig();
  document.getElementById("checkoutGatewayBanner").textContent = cfg.razorpayEnabled
    ? "Razorpay Secure Checkout"
    : cfg.stripeEnabled
    ? "Stripe Secure Checkout"
    : "Sandbox Test Mode — No real charge";

  document.getElementById("checkoutError").classList.add("hidden");
  setCheckoutStep(1);
  openOverlay("checkoutModal");
}

function renderPaymentStep() {
  const method = state.checkoutShipping.shippingMethod;
  const totals = calculateBagTotals(method);
  const cfg = getGatewayConfig();

  document.getElementById("checkoutOrderRecap").innerHTML = `
    <div class="summary-row"><span>Recipient</span><span>${esc(state.checkoutShipping.fullName)}, ${esc(state.checkoutShipping.city)}</span></div>
    <div class="summary-row"><span>Subtotal</span><span>${formatMoney(totals.subtotal)}</span></div>
    ${
      totals.discount > 0
        ? `<div class="summary-row" style="color:var(--accent)"><span>Promo (${esc(totals.appliedPromo)})</span><span>−${formatMoney(totals.discount)}</span></div>`
        : ""
    }
    <div class="summary-row"><span>Shipping (${esc(method)})</span><span>${totals.shipping === 0 ? "Free" : formatMoney(totals.shipping)}</span></div>
    <div class="summary-row"><span>Tax</span><span>${formatMoney(totals.tax)}</span></div>
    <div class="summary-row total"><span>Total Due</span><span>${formatMoney(totals.total)}</span></div>
  `;

  const wrap = document.getElementById("paymentOptionsWrap");
  const btn = document.getElementById("payNowBtn");

  if (cfg.razorpayEnabled || cfg.stripeEnabled) {
    let html = "";
    if (cfg.razorpayEnabled && state.currency === "INR") {
      state.selectedGateway = "razorpay";
      html += `
        <label class="option-row">
          <input type="radio" name="gwChoice" value="razorpay" checked />
          <div><strong>Razorpay (UPI / Cards / Netbanking)</strong><span>HMAC-SHA256 verified</span></div>
          <span class="mono">INR</span>
        </label>`;
    }
    if (cfg.stripeEnabled) {
      const checked = !cfg.razorpayEnabled || state.currency === "USD" ? "checked" : "";
      if (checked) state.selectedGateway = "stripe";
      html += `
        <label class="option-row">
          <input type="radio" name="gwChoice" value="stripe" ${checked} />
          <div><strong>Stripe Checkout (Global Cards)</strong><span>Hosted PCI-DSS checkout</span></div>
          <span class="mono">${state.currency}</span>
        </label>`;
    }
    wrap.innerHTML = html;
    wrap.querySelectorAll('input[name="gwChoice"]').forEach((r) => {
      r.addEventListener("change", () => (state.selectedGateway = r.value));
    });
    btn.textContent = `Pay ${formatMoney(totals.total)} →`;
  } else {
    state.selectedGateway = "demo";
    wrap.innerHTML = `
      <div class="sandbox-note">
        Sandbox Test Mode is active because live Razorpay/Stripe keys aren’t set in <code>.env</code> yet. Completing this order tests real server-side order creation, HMAC verification, and SQLite receipt storage without charging real money.
      </div>
      <label class="option-row">
        <input type="radio" name="demoMethod" value="UPI / GPay (Sandbox)" checked />
        <div><strong>Simulate UPI / GPay / PhonePe</strong><span>Switches to Razorpay with live keys</span></div>
        <span class="mono">TEST</span>
      </label>
      <label class="option-row">
        <input type="radio" name="demoMethod" value="Card (Sandbox)" />
        <div><strong>Simulate Visa / Mastercard</strong><span>Supports Razorpay &amp; Stripe</span></div>
        <span class="mono">TEST</span>
      </label>`;
    wrap.querySelectorAll('input[name="demoMethod"]').forEach((r) => {
      r.addEventListener("change", () => (state.selectedDemoMethod = r.value));
    });
    btn.textContent = `Complete Order (${formatMoney(totals.total)}) →`;
  }
}

function renderReceipt(order) {
  const isSandbox = order.status === "PAID_SANDBOX";
  const displayTotal = order.currency === "USD" ? order.total / 100 : order.total;

  document.getElementById("checkoutSuccessStep").innerHTML = `
    <div class="center-text" style="padding:1rem 0;">
      <p class="micro-label" style="color:var(--success);">${isSandbox ? "Sandbox Order Verified" : "Payment Verified"}</p>
      <h3 class="drawer-serif" style="font-size:2.4rem;margin:0.5rem 0;">Thank you, ${esc(order.customerName)}.</h3>
      <p class="mono" style="display:inline-block;padding:0.4rem 0.9rem;border:1px solid var(--teal-line-strong);margin:0.5rem 0 1.25rem;">${esc(order.orderCode)}</p>
      <div class="recap-box" style="text-align:left;">
        <div class="summary-row"><span>Status</span><strong style="color:var(--success)">${esc(order.status)}</strong></div>
        <div class="summary-row"><span>Email</span><span>${esc(order.customerEmail)}</span></div>
        <div class="summary-row"><span>Destination</span><span>${esc(order.city)}, ${esc(order.country)}</span></div>
        <div class="summary-row total"><span>Total</span><span>${formatMoney(displayTotal, order.currency)}</span></div>
      </div>
      <button type="button" class="btn btn-primary" id="receiptDoneBtn">Continue Exploring</button>
    </div>
  `;
  document.getElementById("receiptDoneBtn").addEventListener("click", closeAllOverlays);

  state.recentOrders.unshift({
    orderCode: order.orderCode,
    email: order.customerEmail,
    status: order.status,
    total: displayTotal,
    currency: order.currency,
  });
  state.recentOrders = state.recentOrders.slice(0, 6);
  saveJSON(STORAGE_KEYS.orders, state.recentOrders);

  state.cart = [];
  state.promoCode = "";
  saveJSON(STORAGE_KEYS.cart, state.cart);
  renderBag();
  renderRecentOrders();
  setCheckoutStep(3);
}

async function handlePayNow() {
  const errEl = document.getElementById("checkoutError");
  const btn = document.getElementById("payNowBtn");
  errEl.classList.add("hidden");
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = "Processing...";

  try {
    const orderResp = await createServerOrder({
      items: state.cart.map((i) => ({ id: i.id, size: i.size, color: i.color, qty: i.qty })),
      currency: state.currency,
      shippingMethod: state.checkoutShipping.shippingMethod,
      promoCode: state.promoCode,
      provider: state.selectedGateway,
      shipping: state.checkoutShipping,
    });

    if (orderResp.provider === "razorpay") {
      const verified = await launchRazorpayCheckout(orderResp, state.checkoutShipping);
      renderReceipt(verified);
    } else if (orderResp.provider === "stripe") {
      window.location.href = orderResp.stripe.url;
    } else {
      const verified = await confirmDemoPayment(orderResp, state.selectedDemoMethod);
      renderReceipt(verified);
    }
  } catch (err) {
    errEl.textContent = err.message || "Payment failed.";
    errEl.classList.remove("hidden");
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

function renderRecentOrders() {
  const wrap = document.getElementById("recentOrdersWrap");
  if (!state.recentOrders.length) {
    wrap.innerHTML = "";
    return;
  }
  wrap.innerHTML = `<span class="micro-label">Recent Orders</span>` +
    state.recentOrders
      .map(
        (o) => `
        <div class="status-card">
          <div style="display:flex;justify-content:space-between;">
            <strong class="mono">${esc(o.orderCode)}</strong>
            <span class="micro-label" style="color:var(--success)">${esc(o.status)}</span>
          </div>
          <span class="micro-label">${formatMoney(o.total, o.currency)} · ${esc(o.email)}</span>
        </div>`
      )
      .join("");
}

// ---------- Lightbox & RSVP ----------

function openReelLightbox(id) {
  const v = VISUALS.find((x) => x.id === id);
  if (!v) return;
  document.getElementById("lightboxBody").innerHTML = `
    ${
      v.videoUrl
        ? `<video src="${esc(v.videoUrl)}" poster="${esc(v.poster)}" controls autoplay playsinline></video>`
        : `<img src="${esc(v.poster)}" alt="${esc(v.title)}" />`
    }
    <div class="lightbox-copy">
      <span class="micro-label">( ${esc(v.index)} ) · ${esc(v.handle)}</span>
      <h3 class="drawer-serif" style="margin:0.35rem 0 0.5rem;">${esc(v.title)}</h3>
      <p class="muted" style="margin:0 0 1.15rem;font-size:0.86rem;">${esc(v.caption)}</p>
      <a href="${esc(v.externalUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-primary">
        Watch on Instagram ↗
      </a>
    </div>
  `;
  openOverlay("lightboxModal");
}

function openRsvpModal(showId) {
  const s = TOUR_DATES.find((x) => x.id === showId);
  if (!s) return;
  document.getElementById("rsvpShowId").value = s.id;
  document.getElementById("rsvpShowCity").value = s.city;
  document.getElementById("rsvpShowTitle").textContent = `${s.city} — ${s.venue}`;
  document.getElementById("rsvpShowMeta").textContent = `${s.date} · ${s.meta}`;
  document.getElementById("rsvpMsg").textContent = "";
  openOverlay("rsvpModal");
}

// ---------- Events ----------

function bindEvents() {
  const header = document.getElementById("siteHeader");
  window.addEventListener("scroll", () => {
    header.classList.toggle("scrolled", window.scrollY > 30);
  });

  // Spotlight gallery & buy controls
  document.querySelectorAll("[data-spot-img]").forEach((btn) =>
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-spot-img]").forEach((x) => x.classList.remove("active"));
      btn.classList.add("active");
      document.getElementById("spotlightMainImg").src = btn.dataset.spotImg;
    })
  );
  document.getElementById("spotQtyMinus").addEventListener("click", () => {
    state.spotlightQty = Math.max(1, state.spotlightQty - 1);
    document.getElementById("spotQtyVal").textContent = String(state.spotlightQty);
  });
  document.getElementById("spotQtyPlus").addEventListener("click", () => {
    state.spotlightQty = Math.min(10, state.spotlightQty + 1);
    document.getElementById("spotQtyVal").textContent = String(state.spotlightQty);
  });
  document.getElementById("spotAddBtn").addEventListener("click", () => {
    addToCart("niyam-anthology-vinyl", "ONE SIZE", "Amber Swirl", state.spotlightQty);
    openOverlay("bagDrawer");
  });

  // Mobile nav
  document.getElementById("mobileMenuBtn").addEventListener("click", () => openOverlay("mobileNavDrawer"));
  document.getElementById("mobileNavClose").addEventListener("click", closeAllOverlays);
  document.querySelectorAll(".mobile-nav-list a").forEach((a) => a.addEventListener("click", closeAllOverlays));
  document.getElementById("mobileSpotifyLink").href = BRAND.spotifyArtistUrl;
  document.getElementById("mobileIgLink").href = BRAND.instagramUrl;

  // Mobile bottom nav
  document.getElementById("mnavSearchBtn").addEventListener("click", () => {
    openOverlay("searchModal");
    renderSearchChips();
    renderSearchResults("");
    setTimeout(() => document.getElementById("searchInput").focus(), 40);
  });
  document.getElementById("mnavBagBtn").addEventListener("click", () => openOverlay("bagDrawer"));
  document.getElementById("mnavSavedBtn").addEventListener("click", () => {
    switchOrdersTab("wishlist");
    openOverlay("ordersDrawer");
  });
  document.getElementById("mnavOrdersBtn").addEventListener("click", () => {
    switchOrdersTab("track");
    renderRecentOrders();
    openOverlay("ordersDrawer");
  });

  // Backdrop & keyboard shortcuts
  backdrop.addEventListener("click", closeAllOverlays);
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape") closeAllOverlays();
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
      e.preventDefault();
      openOverlay("searchModal");
      renderSearchChips();
      renderSearchResults("");
      document.getElementById("searchInput").focus();
    }
  });

  // Currency switch
  document.getElementById("currencyToggle").addEventListener("click", () => {
    state.currency = state.currency === "INR" ? "USD" : "INR";
    saveJSON(STORAGE_KEYS.currency, state.currency);
    document.getElementById("currencyLabel").textContent = state.currency;
    renderProducts();
    renderSpotlight();
    renderBag();
    renderWishlist();
    toast(`Switched currency to ${state.currency}`);
  });

  // Header triggers
  document.getElementById("searchOpenBtn").addEventListener("click", () => {
    openOverlay("searchModal");
    renderSearchChips();
    renderSearchResults("");
    setTimeout(() => document.getElementById("searchInput").focus(), 40);
  });
  document.getElementById("searchCloseBtn").addEventListener("click", closeAllOverlays);
  document.getElementById("searchInput").addEventListener("input", (e) => renderSearchResults(e.target.value));

  document.getElementById("bagOpenBtn").addEventListener("click", () => openOverlay("bagDrawer"));
  document.getElementById("bagCloseBtn").addEventListener("click", closeAllOverlays);
  document.getElementById("ordersOpenBtn").addEventListener("click", () => {
    renderRecentOrders();
    openOverlay("ordersDrawer");
  });
  document.getElementById("ordersCloseBtn").addEventListener("click", closeAllOverlays);
  document.getElementById("footerTrackBtn").addEventListener("click", () => {
    switchOrdersTab("track");
    openOverlay("ordersDrawer");
  });

  ["quickviewClose", "checkoutCloseBtn", "lightboxClose", "rsvpClose"].forEach((id) =>
    document.getElementById(id).addEventListener("click", closeAllOverlays)
  );

  // Orders tabs
  document.querySelectorAll("[data-orders-tab]").forEach((btn) =>
    btn.addEventListener("click", () => switchOrdersTab(btn.dataset.ordersTab))
  );

  // Shop filters
  document.querySelectorAll("[data-category]").forEach((btn) =>
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-category]").forEach((b) => {
        b.classList.remove("active");
        b.setAttribute("aria-selected", "false");
      });
      btn.classList.add("active");
      btn.setAttribute("aria-selected", "true");
      state.category = btn.dataset.category;
      renderProducts();
    })
  );
  document.querySelectorAll("[data-footer-cat]").forEach((a) =>
    a.addEventListener("click", () => {
      state.category = a.dataset.footerCat;
      document.querySelectorAll("[data-category]").forEach((b) => {
        const active = b.dataset.category === state.category;
        b.classList.toggle("active", active);
        b.setAttribute("aria-selected", String(active));
      });
      renderProducts();
    })
  );
  document.getElementById("collectionFilter").addEventListener("change", (e) => {
    state.collection = e.target.value;
    renderProducts();
  });
  document.getElementById("sortFilter").addEventListener("change", (e) => {
    state.sort = e.target.value;
    renderProducts();
  });

  // Instagram All / Posts / Reels filter
  document.querySelectorAll("[data-ig-filter]").forEach((btn) =>
    btn.addEventListener("click", () => {
      document.querySelectorAll("[data-ig-filter]").forEach((b) => {
        b.classList.remove("active");
        b.setAttribute("aria-selected", "false");
      });
      btn.classList.add("active");
      btn.setAttribute("aria-selected", "true");
      state.igFilter = btn.dataset.igFilter;
      renderVisuals();
    })
  );

  // Delegated interactions
  document.addEventListener("click", (e) => {
    const qa = e.target.closest("[data-quick-add]");
    if (qa) {
      e.stopPropagation();
      addToCart(qa.dataset.quickAdd, qa.dataset.size, qa.dataset.color, 1);
      openOverlay("bagDrawer");
      return;
    }
    const wl = e.target.closest("[data-wishlist]");
    if (wl) {
      e.stopPropagation();
      toggleWishlist(wl.dataset.wishlist);
      return;
    }
    const qv = e.target.closest("[data-quickview]");
    if (qv) {
      openQuickView(qv.dataset.quickview);
      return;
    }
    const qty = e.target.closest("[data-qty-idx]");
    if (qty) {
      updateCartQty(Number(qty.dataset.qtyIdx), Number(qty.dataset.delta));
      return;
    }
    const tr = e.target.closest("[data-track-id]");
    if (tr) {
      state.activeTrackId = tr.dataset.trackId;
      renderDiscography();
      return;
    }
    const reel = e.target.closest("[data-reel-id]");
    if (reel) {
      openReelLightbox(reel.dataset.reelId);
      return;
    }
    const rsvp = e.target.closest("[data-rsvp-id]");
    if (rsvp) {
      openRsvpModal(rsvp.dataset.rsvpId);
      return;
    }
    const chip = e.target.closest("[data-chip]");
    if (chip) {
      document.getElementById("searchInput").value = chip.dataset.chip;
      renderSearchResults(chip.dataset.chip);
      return;
    }
    const sp = e.target.closest("[data-search-product]");
    if (sp) {
      openQuickView(sp.dataset.searchProduct);
      return;
    }
    const st = e.target.closest("[data-search-track]");
    if (st) {
      state.activeTrackId = st.dataset.searchTrack;
      renderDiscography();
      closeAllOverlays();
      document.getElementById("music").scrollIntoView({ behavior: "smooth" });
    }
  });

  // Promo
  document.getElementById("promoForm").addEventListener("submit", (e) => {
    e.preventDefault();
    const raw = document.getElementById("promoInput").value.trim().toUpperCase();
    const msg = document.getElementById("promoMsg");
    if (!raw) {
      state.promoCode = "";
      msg.textContent = "";
      renderBag();
      return;
    }
    if (PROMO_RULES[raw]) {
      state.promoCode = raw;
      msg.textContent = `Applied ${raw} — ${PROMO_HINTS[raw]}`;
      renderBag();
    } else {
      msg.textContent = "Invalid code. Try NIYAMSZN10 or TUMSETUMTAK.";
    }
  });

  // Checkout
  document.getElementById("checkoutOpenBtn").addEventListener("click", openCheckout);
  document.getElementById("checkoutBackBtn").addEventListener("click", () => setCheckoutStep(1));
  document.getElementById("payNowBtn").addEventListener("click", handlePayNow);
  document.getElementById("checkoutShippingForm").addEventListener("submit", (e) => {
    e.preventDefault();
    if (!e.target.checkValidity()) return e.target.reportValidity();
    const ship = e.target.querySelector('input[name="shippingMethod"]:checked');
    state.checkoutShipping = {
      fullName: document.getElementById("coName").value.trim(),
      email: document.getElementById("coEmail").value.trim(),
      phone: document.getElementById("coPhone").value.trim(),
      country: document.getElementById("coCountry").value,
      address1: document.getElementById("coAddress1").value.trim(),
      address2: document.getElementById("coAddress2").value.trim(),
      city: document.getElementById("coCity").value.trim(),
      state: document.getElementById("coState").value.trim(),
      postalCode: document.getElementById("coPostal").value.trim(),
      shippingMethod: ship ? ship.value : "standard",
    };
    renderPaymentStep();
    setCheckoutStep(2);
  });

  // Order Lookup
  document.getElementById("orderLookupForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const el = document.getElementById("lookupResult");
    el.innerHTML = `<p class="micro-label" style="margin-top:0.75rem;">Checking...</p>`;
    try {
      const order = await lookupOrder(
        document.getElementById("lookupCode").value.trim(),
        document.getElementById("lookupEmail").value.trim()
      );
      const total = order.currency === "USD" ? order.total / 100 : order.total;
      el.innerHTML = `
        <div class="status-card">
          <div style="display:flex;justify-content:space-between;">
            <strong class="mono">${esc(order.orderCode)}</strong>
            <span class="micro-label" style="color:var(--success)">${esc(order.status)}</span>
          </div>
          <p class="micro-label" style="margin:0.4rem 0 0;">${esc(order.city)}, ${esc(order.country)} · ${formatMoney(total, order.currency)}</p>
        </div>`;
    } catch (err) {
      el.innerHTML = `<p class="checkout-error">${esc(err.message)}</p>`;
    }
  });

  // Newsletter
  document.getElementById("newsletterForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = document.getElementById("newsletterEmail");
    const msg = document.getElementById("newsletterMsg");
    try {
      const res = await fetch("/api/newsletter", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: input.value.trim() }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Unable to subscribe.");
      msg.textContent = data.message;
      input.value = "";
      toast("Subscribed — code NIYAMSZN10 unlocked");
    } catch (err) {
      msg.textContent = err.message;
    }
  });

  // RSVP
  document.getElementById("rsvpForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const msg = document.getElementById("rsvpMsg");
    try {
      const res = await fetch("/api/rsvp", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          showId: document.getElementById("rsvpShowId").value,
          city: document.getElementById("rsvpShowCity").value,
          email: document.getElementById("rsvpEmail").value.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || "Unable to save RSVP.");
      msg.textContent = data.message;
      document.getElementById("rsvpEmail").value = "";
      toast("Early-access alert saved");
    } catch (err) {
      msg.textContent = err.message;
    }
  });
}

async function init() {
  document.getElementById("currencyLabel").textContent = state.currency;
  renderProducts();
  renderSpotlight();
  renderDiscography();
  renderVisuals();
  renderTourDates();
  renderBag();
  renderWishlist();
  bindEvents();

  const cfg = await fetchGatewayConfig();
  const pill = document.getElementById("gatewayStatusPill");
  if (cfg.mode === "hybrid") pill.textContent = "Gateway: Razorpay + Stripe Live";
  else if (cfg.mode === "razorpay") pill.textContent = "Gateway: Razorpay Live";
  else if (cfg.mode === "stripe") pill.textContent = "Gateway: Stripe Live";
  else pill.textContent = "Gateway: Sandbox Test Mode";
}

init();
