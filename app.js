const SUPABASE_URL = "https://dlapwemckfhxklytbqkk.supabase.co";
const SUPABASE_KEY = "sb_publishable_VeeQLARNn-sULZ4snvp3HA_Hd78H5RN";
const SESSION_KEY = "haviko-admin-session";

const $ = (id) => document.getElementById(id);

// Illustrationen für Leerzustände (haviko.-Satz), per dynamischem Import von der eigenen Adresse (CSP script-src 'self').
// Jede .sec-empty-card bekommt ihr Motiv (Standard "success", data-illu überschreibt) statt des kleinen Häkchens.
let illustrate = null;
function decorateEmptyStates() {
  if (!illustrate) return;
  document.querySelectorAll(".sec-empty-card:not([data-illu-done])").forEach((el) => {
    el.dataset.illuDone = "1";
    el.querySelector(":scope > svg:not(.hv-illu)")?.remove();
    el.classList.add("has-illu");
    el.insertAdjacentHTML("afterbegin", illustrate(el.dataset.illu || "success", { size: 120 }));
  });
}
import("./illustrations.js?v=1").then((m) => {
  illustrate = m.illustration;
  decorateEmptyStates();
  new MutationObserver(decorateEmptyStates).observe(document.documentElement, { childList: true, subtree: true });
}).catch(() => {});

const app = {
  session: null,
  restaurants: [],
};

function saveSession(session) {
  app.session = session;
  try { sessionStorage.setItem(SESSION_KEY, JSON.stringify(session)); } catch {}
}

function readStoredSession() {
  try { return JSON.parse(sessionStorage.getItem(SESSION_KEY) || "null"); } catch { return null; }
}

function clearSession() {
  app.session = null;
  try { sessionStorage.removeItem(SESSION_KEY); } catch {}
}

async function authFetch(path, options = {}) {
  if (app.session?.expires_at && app.session.expires_at < Math.floor(Date.now() / 1000) + 30) {
    await refreshSession();
  }
  const headers = {
    apikey: SUPABASE_KEY,
    Authorization: `Bearer ${app.session?.access_token || SUPABASE_KEY}`,
    "Content-Type": "application/json",
    ...(options.headers || {}),
  };
  return fetch(`${SUPABASE_URL}${path}`, { ...options, headers });
}

async function refreshSession() {
  if (!app.session?.refresh_token) return;
  let response;
  try {
    response = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=refresh_token`, {
      method: "POST",
      headers: { apikey: SUPABASE_KEY, "Content-Type": "application/json" },
      body: JSON.stringify({ refresh_token: app.session.refresh_token }),
    });
  } catch {
    // Network hiccup - keep the (soon-to-expire) session as-is rather than
    // wiping it; the next authFetch will just retry the refresh.
    return;
  }
  if (!response.ok) {
    // Only a real 4xx from Supabase means the refresh token itself is
    // actually invalid/revoked - anything else (5xx, etc.) shouldn't nuke
    // a session that might still be perfectly usable.
    if (response.status >= 400 && response.status < 500) {
      clearSession();
    }
    return;
  }
  const data = await response.json();
  data.expires_at = Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600);
  saveSession(data);
}

function apiError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function rpc(name, body = {}) {
  let response;
  try {
    response = await authFetch(`/rest/v1/rpc/${name}`, {
      method: "POST",
      body: JSON.stringify(body),
    });
  } catch {
    // Network hiccup (offline, DNS blip, CORS preflight timeout, etc.) -
    // never treated as an auth failure, so callers can retry without
    // losing a perfectly good session.
    throw apiError("Netzwerkfehler. Bitte erneut versuchen.", 0);
  }
  const text = await response.text();
  const data = text ? JSON.parse(text) : null;
  if (!response.ok) {
    throw apiError(data?.message || data?.error || "Anfrage fehlgeschlagen.", response.status);
  }
  return data;
}

async function invokeFunction(name, body = {}) {
  const response = await authFetch(`/functions/v1/${name}`, {
    method: "POST",
    body: JSON.stringify(body),
  });
  const text = await response.text();
  const data = text ? JSON.parse(text) : null;
  if (!response.ok) {
    throw new Error(data?.error || "Anfrage fehlgeschlagen.");
  }
  return data;
}

function escapeHTML(value) {
  return String(value ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[c]));
}

function escapeAttr(value) {
  return escapeHTML(value).replace(/`/g, "&#96;");
}

function showScreen(loggedIn) {
  $("login-screen").classList.toggle("hidden", loggedIn);
  $("app-screen").classList.toggle("hidden", !loggedIn);
}

async function login(email, password) {
  const response = await fetch(`${SUPABASE_URL}/auth/v1/token?grant_type=password`, {
    method: "POST",
    headers: { apikey: SUPABASE_KEY, "Content-Type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data?.error_description || data?.msg || "Anmeldung fehlgeschlagen.");
  }
  data.expires_at = Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600);
  saveSession(data);
}

async function boot() {
  const stored = readStoredSession();
  if (stored) {
    app.session = stored;
    if (tokenClaims().aal !== "aal2") {
      if (!(await mfaGate())) return;
    } else {
      refreshMfaUi();
    }
    // Show the app immediately on a stored session rather than waiting on
    // the network - a valid session shouldn't flash back to the login
    // screen just because the first data fetch is slow. Only an actual
    // auth failure (401, e.g. a truly expired/revoked session) forces a
    // fresh login; any other error (offline, transient 5xx, CORS hiccup)
    // just shows a retryable error in the list.
    $("admin-email").textContent = stored.user?.email || "";
    showScreen(true);
    loadSecurityAlerts();
    openTabFromHash();
    try {
      await loadRestaurants();
    } catch (error) {
      if (error.status === 401) {
        clearSession();
        showScreen(false);
      } else {
        $("list-error").textContent = error.message;
        $("list-error").classList.remove("hidden");
      }
    }
    return;
  }
  showScreen(false);
}

const SUSPENSION_REASON_PRESETS = [
  "Wiederholte Verstöße gegen die haviko.-Richtlinien",
  "Falsche oder irreführende Angaben zum Restaurant",
  "Unangemessenes Verhalten gegenüber Gästen oder Support",
  "Verdacht auf Missbrauch der Plattform (Fake-Bestellungen, Betrug)",
  "Verstoß gegen geltendes Recht (z. B. Lebensmittelsicherheit)",
];

function restaurantStatusBadges(r) {
  const badges = [];
  if (r.deleted_at) {
    badges.push(`<span class="badge status-rejected">Gelöscht (bis ${new Date(r.scheduled_purge_at).toLocaleDateString("de-DE")})</span>`);
    return badges.join(" ");
  }
  if (r.suspension_reason) {
    badges.push(`<span class="badge status-suspended">Gesperrt</span>`);
  }
  if (r.needs_review) {
    badges.push(`<span class="badge status-pending">Prüfung nötig</span>`);
  } else if (r.is_activated) {
    badges.push(`<span class="badge status-approved">Freigeschaltet</span>`);
  }
  if (r.claim_review_status === "rejected") {
    badges.push(`<span class="badge status-rejected">Antrag abgelehnt</span>`);
  }
  badges.push(`<span class="badge activated-${r.is_activated}">${r.is_activated ? "Aktiv" : "Nicht aktiv"}</span>`);
  return badges.join(" ");
}

async function loadRestaurants() {
  $("list-error").classList.add("hidden");
  const data = await rpc("admin_list_restaurants");
  app.restaurants = data || [];
  renderList();
}

function renderList() {
  const query = $("search-input").value.trim().toLowerCase();
  const statusFilter = $("status-filter").value;
  const filtered = app.restaurants.filter((r) => {
    if (statusFilter === "needs_review" && !r.needs_review) return false;
    if (statusFilter === "activated" && !r.is_activated) return false;
    if (statusFilter === "suspended" && !r.suspension_reason) return false;
    if (statusFilter === "deleted" && !r.deleted_at) return false;
    if (!query) return true;
    return [r.name, r.code, r.owner_username, r.owner_display_name, r.recovery_email, r.phone_number]
      .filter(Boolean)
      .some((field) => String(field).toLowerCase().includes(query));
  });

  $("restaurant-list").innerHTML = filtered.length
    ? filtered.map((r) => `
      <div class="restaurant-row" data-id="${escapeAttr(r.restaurant_id)}">
        <div class="restaurant-row-main">
          <div class="restaurant-row-name">${escapeHTML(r.name)} <span class="muted">(${escapeHTML(r.code)})</span></div>
          <div class="restaurant-row-meta">${escapeHTML(r.owner_display_name || r.owner_username || "—")} · ${escapeHTML(r.recovery_email || "keine E-Mail")}${r.recovery_email ? (r.recovery_email_verified ? " ✓" : " · unbestätigt") : ""} · ${r.member_count} Mitglieder</div>
        </div>
        <div style="display:flex;gap:6px;align-items:center;flex-wrap:wrap;justify-content:flex-end;">
          ${restaurantStatusBadges(r)}
        </div>
      </div>`).join("")
    : `<div class="sec-card sec-empty-card" data-illu="no-results"><p>Keine Restaurants gefunden.</p></div>`;

  $("restaurant-list").querySelectorAll(".restaurant-row").forEach((row) => {
    row.addEventListener("click", () => openDetail(row.dataset.id));
  });
}

let currentDetail = null;

async function openDetail(restaurantId) {
  $("list-view").classList.add("hidden");
  $("detail-view").classList.remove("hidden");
  $("detail-content").innerHTML = `<p class="muted">Lädt …</p>`;
  try {
    const detail = await rpc("admin_get_restaurant_detail", { p_restaurant_id: restaurantId });
    currentDetail = { restaurantId, detail };
    let menu = { categories: [], products: [] };
    try { menu = await rpc("admin_list_menu", { p_restaurant_id: restaurantId }); } catch {}
    renderDetail(restaurantId, detail, menu);
  } catch (error) {
    $("detail-content").innerHTML = `<p class="form-error">${escapeHTML(error.message)}</p>`;
  }
}

async function refreshDetail() {
  if (!currentDetail) return;
  await openDetail(currentDetail.restaurantId);
}

function renderDetail(restaurantId, detail, menu) {
  const restaurant = detail.restaurant;
  const credential = detail.credential || {};
  const members = detail.members || [];
  const isDeleted = Boolean(restaurant.deleted_at);

  const duplicates = findPossibleDuplicates(
    { restaurant_id: restaurantId, name: restaurant.name, address: detail.location?.address },
    app.restaurants
  );

  $("detail-content").innerHTML = `
    ${isDeleted ? `
      <div class="detail-card" style="border-color:var(--red);background:var(--red-soft);">
        <strong style="color:var(--red);">Gelöscht</strong>
        <p class="muted">Wird endgültig gelöscht am ${new Date(restaurant.scheduled_purge_at).toLocaleString("de-DE")}, sofern sich der Besitzer nicht vorher anmeldet.</p>
      </div>
    ` : ""}
    ${duplicates.length ? `
      <div class="duplicate-warning" style="margin-top:0;margin-bottom:14px;">
        ⚠️ Möglicherweise bereits bekannt / Betrugsverdacht: ähnelt ${duplicates.map((d) => `"${escapeHTML(d.name)}" (${escapeHTML(d.code)})`).join(", ")}
      </div>
    ` : ""}

    <div class="detail-card">
      <h2>${escapeHTML(restaurant.name)}</h2>
      <p class="muted">Kennung ${escapeHTML(restaurant.code)} · erstellt ${new Date(restaurant.created_at).toLocaleString("de-DE")}</p>
      <div class="detail-row"><span>Status</span><span>${restaurantStatusBadges({ ...restaurant, restaurant_id: restaurant.id, is_activated: restaurant.is_activated, needs_review: !restaurant.is_activated && !restaurant.deleted_at, deleted_at: restaurant.deleted_at, scheduled_purge_at: restaurant.scheduled_purge_at, claim_review_status: restaurant.claim_review_status })}</span></div>

      <form id="form-restaurant" style="margin-top:14px;">
        <label class="field"><span>Name</span><input name="name" value="${escapeAttr(restaurant.name)}"></label>
        <label class="field"><span>Betriebsart</span><input name="restaurant_type" value="${escapeAttr(restaurant.restaurant_type || "")}"></label>
        <button class="confirm" type="submit">Restaurant-Daten speichern</button>
      </form>

      <div class="detail-actions">
        ${!restaurant.is_activated ? `<button class="confirm" data-action="activate">Freischalten</button>` : `<button class="danger" data-action="deactivate">Freischaltung entfernen</button>`}
        ${restaurant.claim_review_status !== "rejected" ? `<button class="danger" data-action="reject-claim">Beanspruchungs-Antrag ablehnen</button>` : `<button class="confirm" data-action="approve-claim">Beanspruchungs-Antrag freigeben</button>`}
      </div>
    </div>

    <div class="detail-card" ${restaurant.suspension_reason ? `style="border-color:var(--red);"` : ""}>
      <h3 style="margin-top:0;${restaurant.suspension_reason ? "color:var(--red);" : ""}">Sperrung</h3>
      ${restaurant.suspension_reason ? `
        <p class="muted">Aktueller Grund:</p>
        <p style="margin:4px 0 14px;">${escapeHTML(restaurant.suspension_reason)}</p>
        <div class="detail-actions">
          <button class="confirm" data-action="lift-suspension">Entsperren</button>
        </div>
      ` : `
        <form id="form-suspend">
          <div class="reason-presets">
            ${SUSPENSION_REASON_PRESETS.map((reason, i) => `
              <label><input type="radio" name="reasonPreset" value="${escapeAttr(reason)}" ${i === 0 ? "checked" : ""}> ${escapeHTML(reason)}</label>
            `).join("")}
            <label><input type="radio" name="reasonPreset" value="__custom__"> Eigener Grund:</label>
          </div>
          <label class="field"><span>Eigener Grund (falls ausgewählt)</span><textarea name="customReason" rows="2" style="font:inherit;padding:8px 10px;border:1px solid var(--line);border-radius:8px;"></textarea></label>
          <button class="danger" type="submit">Restaurant sperren</button>
        </form>
      `}
      ${renderSuspensionHistory(detail.suspensionHistory || [])}
    </div>

    ${renderLegalInfoCard(detail.legalInfo)}
    ${renderLocationCard(detail.location)}
    ${renderAnalyticsCard(detail.analytics)}

    <div class="detail-card">
      <h3 style="margin-top:0;">Restaurantleitung</h3>
      <form id="form-owner">
        <label class="field"><span>Anzeigename</span><input name="displayName" value="${escapeAttr(credential.displayName || "")}"></label>
        <label class="field"><span>Benutzername</span><input name="username" value="${escapeAttr(credential.username || "")}"></label>
        <label class="field"><span>Wiederherstellungs-E-Mail</span><input name="recoveryEmail" type="email" value="${escapeAttr(credential.recoveryEmail || "")}"></label>
        <label class="field"><span>Telefonnummer</span><input name="phoneNumber" value="${escapeAttr(credential.phoneNumber || "")}"></label>
        <label class="field" style="flex-direction:row;align-items:center;gap:8px;">
          <input type="checkbox" name="markVerified" ${credential.recoveryEmailVerifiedAt ? "checked" : ""} style="width:auto;">
          <span>E-Mail als bestätigt markieren</span>
        </label>
        <button class="confirm" type="submit">Restaurantleitung speichern</button>
      </form>
      <p class="muted" style="margin-top:8px;">Muss Passwort ändern: ${credential.mustChangePassword ? "Ja" : "Nein"} · 2FA: ${credential.twoFactorEnabled ? "Aktiv" : "Aus"}</p>
    </div>

    <div class="detail-card">
      <h3 style="margin-top:0;">Team (${members.length})</h3>
      <div class="member-list">
        ${members.map((m) => `
          <form class="member-edit-form" data-username="${escapeAttr(m.username)}" style="display:flex;gap:8px;align-items:center;padding:8px 0;border-bottom:1px solid var(--page);flex-wrap:wrap;">
            <input name="displayName" value="${escapeAttr(m.displayName)}" style="flex:1;min-width:120px;padding:6px 8px;border:1px solid var(--line);border-radius:6px;">
            <span class="muted">(${escapeHTML(m.username)})</span>
            <select name="role" style="padding:6px 8px;border:1px solid var(--line);border-radius:6px;">
              ${["restaurant_manager", "management", "service", "kitchen", "bar", "Station"].map((role) => `<option value="${role}" ${m.role === role ? "selected" : ""}>${role}</option>`).join("")}
            </select>
            <label style="display:flex;align-items:center;gap:4px;font-size:12px;"><input type="checkbox" name="isActive" ${m.isActive ? "checked" : ""}> aktiv</label>
            <button class="secondary small" type="submit">Speichern</button>
          </form>
        `).join("") || `<p class="muted">Kein Team.</p>`}
      </div>
    </div>

    <div class="detail-card">
      <h3 style="margin-top:0;">Speisekarte</h3>
      <div id="menu-editor">
        ${renderMenuEditor(menu)}
      </div>
    </div>

    <div class="detail-card" style="border-color:var(--red);">
      <h3 style="margin-top:0;color:var(--red);">Löschen</h3>
      ${isDeleted
        ? `<p class="muted">Dieses Restaurant ist bereits zur Löschung vorgemerkt.</p>`
        : `
          <p class="muted">Normale Löschung: 30 Tage Frist, der Besitzer kann sich in der Zeit anmelden und alles wiederherstellen. Endgültige Löschung: sofort und unwiderruflich, inklusive aller Daten.</p>
          <div class="detail-actions">
            <button class="danger" data-action="soft-delete">Normal löschen (30 Tage Frist)</button>
            <button class="danger" data-action="hard-delete">Endgültig löschen (sofort)</button>
          </div>
        `}
    </div>
  `;

  $("detail-content").querySelectorAll("[data-action]").forEach((button) => {
    button.addEventListener("click", () => handleDetailAction(restaurantId, button.dataset.action, restaurant.name));
  });

  $("form-restaurant").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.target);
    try {
      await rpc("admin_update_restaurant", {
        p_restaurant_id: restaurantId,
        p_name: form.get("name"),
        p_restaurant_type: form.get("restaurant_type"),
      });
      await loadRestaurants();
      await refreshDetail();
    } catch (error) {
      alert(error.message);
    }
  });

  $("form-owner").addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.target);
    try {
      await rpc("admin_update_owner_credential", {
        p_restaurant_id: restaurantId,
        p_display_name: form.get("displayName"),
        p_username: form.get("username"),
        p_recovery_email: form.get("recoveryEmail"),
        p_phone_number: form.get("phoneNumber"),
        p_mark_email_verified: form.get("markVerified") === "on",
      });
      await loadRestaurants();
      await refreshDetail();
    } catch (error) {
      alert(error.message);
    }
  });

  $("detail-content").querySelectorAll(".member-edit-form").forEach((form) => {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const data = new FormData(form);
      try {
        await rpc("admin_update_team_member", {
          p_restaurant_id: restaurantId,
          p_username: form.dataset.username,
          p_display_name: data.get("displayName"),
          p_role: data.get("role"),
          p_is_active: data.get("isActive") === "on",
        });
        await refreshDetail();
      } catch (error) {
        alert(error.message);
      }
    });
  });

  $("form-suspend")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const form = new FormData(event.target);
    const preset = form.get("reasonPreset");
    const reason = preset === "__custom__" ? String(form.get("customReason") || "").trim() : preset;
    if (!reason) {
      alert("Bitte einen Grund angeben.");
      return;
    }
    if (!confirm(`"${restaurant.name}" wirklich sperren?\n\nGrund: ${reason}`)) return;
    try {
      await rpc("admin_suspend_restaurant", { p_restaurant_id: restaurantId, p_reason: reason });
      await loadRestaurants();
      await refreshDetail();
    } catch (error) {
      alert(error.message);
    }
  });

  wireMenuEditor(restaurantId, menu);
}

const SUSPENSION_EVENT_LABEL = {
  suspended: "Gesperrt",
  lifted_by_admin: "Von Admin entsperrt",
  appeal_upheld: "Widerspruch abgelehnt (Sperrung bleibt)",
  appeal_overturned: "Widerspruch angenommen (entsperrt)",
};

function renderSuspensionHistory(history) {
  if (!history.length) return "";
  return `
    <div style="margin-top:16px;padding-top:14px;border-top:1px solid var(--page);">
      <h4 style="margin:0 0 8px;font-size:13px;color:var(--muted);text-transform:uppercase;">Verlauf</h4>
      ${history.map((event) => `
        <div style="padding:6px 0;border-bottom:1px solid var(--page);font-size:13px;">
          <strong>${SUSPENSION_EVENT_LABEL[event.eventType] || event.eventType}</strong>
          <span class="muted"> · ${new Date(event.createdAt).toLocaleString("de-DE")}</span>
          ${event.reason ? `<div class="muted" style="margin-top:2px;">${escapeHTML(event.reason)}</div>` : ""}
        </div>
      `).join("")}
    </div>
  `;
}

function renderLegalInfoCard(legalInfo) {
  if (!legalInfo || !legalInfo.legalName) return "";
  const rows = [
    ["Firmierung", legalInfo.legalName],
    ["Rechtsform", legalInfo.legalForm],
    ["Inhaber / Geschäftsführer", legalInfo.representativeName],
    ["Steuernummer", legalInfo.taxNumber],
    ["USt-IdNr.", legalInfo.vatID],
    ["Handelsregisternummer", legalInfo.commercialRegisterNumber],
  ];
  return `
    <div class="detail-card">
      <h3 style="margin-top:0;">Rechtliche Angaben</h3>
      ${rows.map(([label, value]) => value ? `
        <div class="detail-row"><span>${label}</span><span>${escapeHTML(value)}</span></div>
      ` : "").join("")}
    </div>
  `;
}

function renderLocationCard(location) {
  if (!location) return "";
  const hasCoords = location.latitude != null && location.longitude != null;
  const hasAnything = location.address || location.phone || location.website || hasCoords;
  if (!hasAnything) return "";
  const mapsQuery = hasCoords
    ? `${location.latitude},${location.longitude}`
    : location.address;
  const mapsLink = mapsQuery
    ? `https://www.google.com/maps/search/?api=1&query=${encodeURIComponent(mapsQuery)}`
    : null;
  const priceLabel = location.priceClass ? "€".repeat(location.priceClass) : null;
  return `
    <div class="detail-card">
      <h3 style="margin-top:0;">Standort &amp; öffentlicher Auftritt</h3>
      ${location.address ? `<p style="margin:0 0 6px;">${escapeHTML(location.address)}</p>` : `<p class="muted" style="margin:0 0 6px;">Keine Adresse hinterlegt.</p>`}
      ${location.phone ? `<p class="muted" style="margin:0 0 4px;">Tel. ${escapeHTML(location.phone)}</p>` : ""}
      ${location.email ? `<p class="muted" style="margin:0 0 4px;">${escapeHTML(location.email)}</p>` : ""}
      ${location.website ? `<p class="muted" style="margin:0 0 4px;">${escapeHTML(location.website)}</p>` : ""}
      ${priceLabel ? `<p class="muted" style="margin:0 0 4px;">Preisklasse ${priceLabel}</p>` : ""}
      ${location.openingHoursText ? `<p class="muted" style="margin:0 0 4px;white-space:pre-wrap;">${escapeHTML(location.openingHoursText)}</p>` : ""}
      ${location.description ? `<p style="margin:8px 0 0;">${escapeHTML(location.description)}</p>` : ""}
      <p class="muted" style="margin:8px 0 0;font-size:12.5px;">Online-Reservierung: ${location.bookingEnabled ? "aktiviert" : "nicht aktiviert"}</p>
      ${hasCoords ? `
        <div style="margin-top:10px;border-radius:10px;overflow:hidden;border:1px solid var(--line);">
          <iframe
            width="100%" height="220" style="border:0;display:block;"
            loading="lazy"
            src="https://www.openstreetmap.org/export/embed.html?bbox=${location.longitude - 0.01}%2C${location.latitude - 0.01}%2C${location.longitude + 0.01}%2C${location.latitude + 0.01}&marker=${location.latitude}%2C${location.longitude}"
          ></iframe>
        </div>
      ` : ""}
      ${mapsLink ? `<a href="${escapeAttr(mapsLink)}" target="_blank" rel="noopener" class="muted" style="display:inline-block;margin-top:8px;font-size:13px;">In Google Maps öffnen ↗</a>` : ""}
    </div>
  `;
}

function renderAnalyticsCard(analytics) {
  if (!analytics) return "";
  const rows = [
    ["Produkte", analytics.productCount],
    ["Tische", analytics.tableCount],
    ["Reservierungen gesamt", analytics.reservationCount],
    ["davon abgeschlossen", analytics.completedReservationCount],
    ["Bewertungen", analytics.reviewCount],
    ["Ø Bewertung", analytics.averageRating != null ? `${analytics.averageRating} / 5` : "—"],
    ["Digitale Belege", analytics.receiptCount],
  ];
  return `
    <div class="detail-card">
      <h3 style="margin-top:0;">Analysen</h3>
      <div style="display:grid;grid-template-columns:1fr 1fr;gap:8px 20px;">
        ${rows.map(([label, value]) => `
          <div class="detail-row" style="border-bottom:none;padding:4px 0;">
            <span>${label}</span><span><strong>${value ?? "—"}</strong></span>
          </div>
        `).join("")}
      </div>
    </div>
  `;
}

function renderMenuEditor(menu) {
  const categories = menu.categories || [];
  const products = menu.products || [];
  const categoryOptions = (selectedId) => categories.map((c) =>
    `<option value="${escapeAttr(c.id)}" ${c.id === selectedId ? "selected" : ""}>${escapeHTML(c.name)}</option>`
  ).join("");

  return `
    <div style="margin-bottom:14px;">
      <h4 style="margin:0 0 8px;font-size:13px;color:var(--muted);text-transform:uppercase;">Kategorien</h4>
      ${categories.map((c) => `
        <form class="category-edit-form" data-id="${escapeAttr(c.id)}" style="display:flex;gap:8px;margin-bottom:6px;">
          <input name="name" value="${escapeAttr(c.name)}" style="flex:1;padding:6px 8px;border:1px solid var(--line);border-radius:6px;">
          <button class="secondary small" type="submit">Speichern</button>
          <button class="danger small" type="button" data-delete-category="${escapeAttr(c.id)}">Löschen</button>
        </form>
      `).join("")}
      <form id="form-new-category" style="display:flex;gap:8px;">
        <input name="name" placeholder="Neue Kategorie" style="flex:1;padding:6px 8px;border:1px solid var(--line);border-radius:6px;">
        <button class="confirm small" type="submit">Hinzufügen</button>
      </form>
    </div>
    <div>
      <h4 style="margin:0 0 8px;font-size:13px;color:var(--muted);text-transform:uppercase;">Produkte</h4>
      ${products.map((p) => `
        <form class="product-edit-form" data-id="${escapeAttr(p.id)}" style="display:flex;gap:6px;align-items:center;margin-bottom:6px;flex-wrap:wrap;">
          <input name="name" value="${escapeAttr(p.name)}" style="flex:1;min-width:100px;padding:6px 8px;border:1px solid var(--line);border-radius:6px;">
          <select name="categoryId" style="padding:6px 8px;border:1px solid var(--line);border-radius:6px;">${categoryOptions(p.categoryId)}</select>
          <input name="price" type="number" step="0.01" value="${p.price}" style="width:80px;padding:6px 8px;border:1px solid var(--line);border-radius:6px;">
          <label style="display:flex;align-items:center;gap:4px;font-size:12px;"><input type="checkbox" name="isAvailable" ${p.isAvailable ? "checked" : ""}> verfügbar</label>
          <button class="secondary small" type="submit">Speichern</button>
          <button class="danger small" type="button" data-delete-product="${escapeAttr(p.id)}">Löschen</button>
        </form>
      `).join("") || `<p class="muted">Keine Produkte.</p>`}
      <form id="form-new-product" style="display:flex;gap:6px;flex-wrap:wrap;margin-top:8px;">
        <input name="name" placeholder="Neues Produkt" style="flex:1;min-width:100px;padding:6px 8px;border:1px solid var(--line);border-radius:6px;">
        <select name="categoryId" style="padding:6px 8px;border:1px solid var(--line);border-radius:6px;">${categoryOptions(null)}</select>
        <input name="price" type="number" step="0.01" placeholder="Preis" style="width:80px;padding:6px 8px;border:1px solid var(--line);border-radius:6px;">
        <button class="confirm small" type="submit">Hinzufügen</button>
      </form>
    </div>
  `;
}

function wireMenuEditor(restaurantId, menu) {
  $("detail-content").querySelectorAll(".category-edit-form").forEach((form) => {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      try {
        await rpc("admin_upsert_category", {
          p_restaurant_id: restaurantId,
          p_category_id: form.dataset.id,
          p_name: new FormData(form).get("name"),
          p_sort_order: null,
        });
        await refreshDetail();
      } catch (error) { alert(error.message); }
    });
  });
  $("detail-content").querySelectorAll("[data-delete-category]").forEach((button) => {
    button.addEventListener("click", async () => {
      if (!confirm("Kategorie wirklich löschen? Zugehörige Produkte verlieren ihre Kategorie.")) return;
      try {
        await rpc("admin_delete_category", { p_category_id: button.dataset.deleteCategory });
        await refreshDetail();
      } catch (error) { alert(error.message); }
    });
  });
  $("form-new-category")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const name = new FormData(event.target).get("name");
    if (!name) return;
    try {
      await rpc("admin_upsert_category", { p_restaurant_id: restaurantId, p_category_id: null, p_name: name, p_sort_order: (menu.categories || []).length });
      await refreshDetail();
    } catch (error) { alert(error.message); }
  });

  $("detail-content").querySelectorAll(".product-edit-form").forEach((form) => {
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const data = new FormData(form);
      try {
        await rpc("admin_upsert_product", {
          p_product_id: form.dataset.id,
          p_restaurant_id: restaurantId,
          p_category_id: data.get("categoryId") || null,
          p_name: data.get("name"),
          p_description: null,
          p_price: Number(data.get("price") || 0),
          p_is_available: data.get("isAvailable") === "on",
        });
        await refreshDetail();
      } catch (error) { alert(error.message); }
    });
  });
  $("detail-content").querySelectorAll("[data-delete-product]").forEach((button) => {
    button.addEventListener("click", async () => {
      if (!confirm("Produkt wirklich löschen?")) return;
      try {
        await rpc("admin_delete_product", { p_product_id: button.dataset.deleteProduct });
        await refreshDetail();
      } catch (error) { alert(error.message); }
    });
  });
  $("form-new-product")?.addEventListener("submit", async (event) => {
    event.preventDefault();
    const data = new FormData(event.target);
    const name = data.get("name");
    if (!name) return;
    try {
      await rpc("admin_upsert_product", {
        p_product_id: null,
        p_restaurant_id: restaurantId,
        p_category_id: data.get("categoryId") || null,
        p_name: name,
        p_description: null,
        p_price: Number(data.get("price") || 0),
        p_is_available: true,
      });
      await refreshDetail();
    } catch (error) { alert(error.message); }
  });
}

async function handleDetailAction(restaurantId, action, restaurantName) {
  try {
    if (action === "activate") {
      await rpc("admin_set_restaurant_activated", { p_restaurant_id: restaurantId, p_activated: true });
    } else if (action === "deactivate") {
      if (!confirm("Freischaltung wirklich entfernen? Das Restaurant sieht dann wieder den Nicht-aktiviert-Banner.")) return;
      await rpc("admin_set_restaurant_activated", { p_restaurant_id: restaurantId, p_activated: false });
    } else if (action === "approve-claim") {
      await rpc("admin_set_restaurant_review_status", { p_restaurant_id: restaurantId, p_status: "approved" });
    } else if (action === "reject-claim") {
      if (!confirm("Beanspruchungs-Antrag wirklich ablehnen?")) return;
      await rpc("admin_set_restaurant_review_status", { p_restaurant_id: restaurantId, p_status: "rejected" });
    } else if (action === "lift-suspension") {
      if (!confirm("Sperrung wirklich aufheben?")) return;
      await rpc("admin_lift_suspension", { p_restaurant_id: restaurantId });
    } else if (action === "soft-delete") {
      if (!confirm(`"${restaurantName}" wirklich löschen? Der Besitzer hat 30 Tage Zeit, sich anzumelden und alles wiederherzustellen.`)) return;
      await invokeFunction("admin-delete-restaurant", { restaurantId, mode: "soft" });
    } else if (action === "hard-delete") {
      const typed = prompt(`ACHTUNG: Das kann NICHT rückgängig gemacht werden. Gib zur Bestätigung den exakten Namen ein:\n\n${restaurantName}`);
      if (typed === null) return;
      if (typed.trim() !== restaurantName) {
        alert("Name stimmt nicht überein. Abgebrochen.");
        return;
      }
      await invokeFunction("admin-delete-restaurant", { restaurantId, mode: "hard", confirmName: typed.trim() });
      await loadRestaurants();
      $("detail-view").classList.add("hidden");
      $("list-view").classList.remove("hidden");
      return;
    }
    await loadRestaurants();
    await refreshDetail();
  } catch (error) {
    alert(error.message);
  }
}

async function loadAppeals() {
  $("appeals-error").classList.add("hidden");
  try {
    const data = await rpc("admin_list_appeals");
    renderAppeals(data || []);
  } catch (error) {
    $("appeals-error").textContent = error.message;
    $("appeals-error").classList.remove("hidden");
  }
}

const APPEAL_STATUS_LABEL = { pending: "Wird geprüft", upheld: "Abgelehnt", overturned: "Angenommen" };

function renderAppeals(appeals) {
  $("appeals-list").innerHTML = appeals.length
    ? appeals.map((a) => `
      <div class="appeal-row appeal-row--big">
        <div class="appeal-row-top">
          <span class="appeal-row-name">${escapeHTML(a.restaurant_name)} <span class="muted">(${escapeHTML(a.restaurant_code)})</span></span>
          <span class="badge status-${a.status}">${APPEAL_STATUS_LABEL[a.status] || a.status}</span>
        </div>
        <p class="appeal-reason">Grund der Sperrung:</p>
        <p class="appeal-text">${escapeHTML(a.reason_snapshot)}</p>
        <p class="appeal-reason">Widerspruchstext:</p>
        <p class="appeal-text">${escapeHTML(a.appeal_text)}</p>
        <p class="muted" style="font-size:12px;">Eingereicht ${new Date(a.created_at).toLocaleString("de-DE")}${a.resolved_at ? ` · Entschieden ${new Date(a.resolved_at).toLocaleString("de-DE")}` : ""}</p>
        <div class="appeal-actions">
          ${a.status === "pending" ? `
            <button class="confirm" data-appeal-id="${escapeAttr(a.appeal_id)}" data-resolve="overturned">Widerspruch annehmen</button>
            <button class="danger" data-appeal-id="${escapeAttr(a.appeal_id)}" data-resolve="upheld">Widerspruch ablehnen</button>
          ` : ""}
          <button class="secondary" data-open-restaurant="${escapeAttr(a.restaurant_id)}">Restaurant-Details ansehen ↗</button>
        </div>
      </div>
    `).join("")
    : `<p class="muted">Keine Widersprüche vorhanden.</p>`;

  $("appeals-list").querySelectorAll("[data-resolve]").forEach((button) => {
    button.addEventListener("click", async () => {
      const status = button.dataset.resolve;
      const confirmText = status === "overturned"
        ? "Widerspruch annehmen? Das Restaurant wird sofort entsperrt."
        : "Widerspruch ablehnen? Die Sperrung bleibt bestehen.";
      if (!confirm(confirmText)) return;
      try {
        await rpc("admin_resolve_appeal", { p_appeal_id: button.dataset.appealId, p_status: status });
        await loadAppeals();
      } catch (error) {
        alert(error.message);
      }
    });
  });

  $("appeals-list").querySelectorAll("[data-open-restaurant]").forEach((button) => {
    button.addEventListener("click", () => {
      showTab("restaurants");
      openDetail(button.dataset.openRestaurant);
    });
  });
}

function showTab(tab) {
  $("list-view").classList.toggle("hidden", tab !== "restaurants");
  $("detail-view").classList.add("hidden");
  $("appeals-view").classList.toggle("hidden", tab !== "appeals");
  $("submissions-view").classList.toggle("hidden", tab !== "submissions");
  $("reports-view").classList.toggle("hidden", tab !== "reports");
  $("websites-view").classList.toggle("hidden", tab !== "websites");
  $("platform-view").classList.toggle("hidden", tab !== "platform");
  $("security-view").classList.toggle("hidden", tab !== "security");
  document.querySelectorAll(".tab-button").forEach((button) => {
    button.classList.toggle("active", button.dataset.tab === tab);
  });
  document.querySelector(".tab-button.active")?.scrollIntoView({ block: "nearest", inline: "nearest" });
  if (tab === "appeals") loadAppeals();
  if (tab === "submissions") loadSubmissions();
  if (tab === "reports") loadReports();
  if (tab === "websites") loadWebsites();
  if (tab === "platform") loadPlatform();
  if (tab === "security") loadSecurity();
}

document.querySelectorAll(".tab-button").forEach((button) => {
  button.addEventListener("click", () => showTab(button.dataset.tab));
});

// Direkt-Link auf einen Reiter, z. B. admin.haviko.de/#sicherheit aus der Warn-Mail
function openTabFromHash() {
  if (location.hash === "#sicherheit") showTab("security");
  if (location.hash === "#systemstatus") { sec.view = "health"; showTab("security"); }
  if (location.hash === "#bildpruefung") { sec.view = "images"; showTab("security"); }
  if (location.hash === "#meldungen") showTab("reports");
}

$("appeals-refresh-button").addEventListener("click", () => loadAppeals());

// --- Einreichungen (new-restaurant review queue) ---

function normalizeForCompare(value) {
  return String(value || "")
    .toLowerCase()
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
}

// Deliberately simple (not a real fuzzy-match library): flags a submission
// whose normalized name or address exactly matches, or is a substring of,
// another restaurant's - good enough to catch "same place registered
// twice" or "copied an existing restaurant's details" without false-positiving
// on every restaurant named e.g. "Bella Italia".
function findPossibleDuplicates(candidate, allRestaurants) {
  const candidateName = normalizeForCompare(candidate.name);
  const candidateAddress = normalizeForCompare(candidate.address);
  return allRestaurants.filter((other) => {
    if (other.restaurant_id === candidate.restaurant_id) return false;
    if (other.deleted_at) return false;
    const otherName = normalizeForCompare(other.name);
    const otherAddress = normalizeForCompare(other.address);
    const nameMatches = candidateName.length >= 3 && otherName.length >= 3
      && (candidateName === otherName || otherName.includes(candidateName) || candidateName.includes(otherName));
    const addressMatches = candidateAddress.length >= 6 && otherAddress.length >= 6
      && (candidateAddress === otherAddress || otherAddress.includes(candidateAddress) || candidateAddress.includes(otherAddress));
    return nameMatches || addressMatches;
  });
}

async function loadSubmissions() {
  $("submissions-error").classList.add("hidden");
  try {
    const data = await rpc("admin_list_restaurants");
    app.restaurants = data || [];
    const pending = app.restaurants.filter((r) => r.needs_review && !r.deleted_at);
    renderSubmissions(pending);
  } catch (error) {
    $("submissions-error").textContent = error.message;
    $("submissions-error").classList.remove("hidden");
  }
}

function renderSubmissions(pending) {
  $("submissions-list").innerHTML = pending.length
    ? pending.map((r) => {
        const duplicates = findPossibleDuplicates(r, app.restaurants);
        return `
      <div class="appeal-row appeal-row--big">
        <div class="appeal-row-top">
          <span class="appeal-row-name">${escapeHTML(r.name)} <span class="muted">(${escapeHTML(r.code)})</span></span>
          <span class="badge status-pending">Prüfung nötig</span>
        </div>
        <p class="appeal-reason">Betriebsart · Adresse</p>
        <p class="appeal-text">${escapeHTML(r.restaurant_type || "—")} · ${escapeHTML(r.address || "keine Adresse hinterlegt")}</p>
        <p class="appeal-reason">Restaurantleitung</p>
        <p class="appeal-text">${escapeHTML(r.owner_display_name || r.owner_username || "—")} · ${escapeHTML(r.recovery_email || "keine E-Mail")}${r.recovery_email ? (r.recovery_email_verified ? " ✓ bestätigt" : " · unbestätigt") : ""} · ${escapeHTML(r.phone_number || "keine Telefonnummer")}</p>
        <p class="muted" style="font-size:12px;">Eingereicht ${new Date(r.created_at).toLocaleString("de-DE")} · ${r.member_count} Mitglieder</p>
        ${duplicates.length ? `
          <div class="duplicate-warning">
            ⚠️ Möglicherweise bereits bekannt / Betrugsverdacht: ähnelt ${duplicates.map((d) => `"${escapeHTML(d.name)}" (${escapeHTML(d.code)})`).join(", ")}
          </div>
        ` : ""}
        <div class="appeal-actions">
          <button class="secondary" data-open-restaurant="${escapeAttr(r.restaurant_id)}">Restaurant-Details ansehen ↗</button>
        </div>
      </div>
    `;
      }).join("")
    : `<p class="muted">Keine Einreichungen zu prüfen.</p>`;

  $("submissions-list").querySelectorAll("[data-open-restaurant]").forEach((button) => {
    button.addEventListener("click", () => {
      showTab("restaurants");
      openDetail(button.dataset.openRestaurant);
    });
  });
}

$("submissions-refresh-button").addEventListener("click", () => loadSubmissions());

$("login-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  $("login-error").classList.add("hidden");
  const submitButton = event.target.querySelector('button[type="submit"]');
  submitButton.disabled = true;
  const originalLabel = submitButton.textContent;
  submitButton.textContent = "Anmelden …";
  try {
    await login($("login-email").value.trim(), $("login-password").value);
  } catch (error) {
    $("login-error").textContent = error.message.includes("Access denied")
      ? "Kein Admin-Zugriff für dieses Konto."
      : error.message;
    $("login-error").classList.remove("hidden");
    clearSession();
    submitButton.disabled = false;
    submitButton.textContent = originalLabel;
    return;
  }
  submitButton.disabled = false;
  submitButton.textContent = originalLabel;
  $("login-password").value = "";
  if (!(await mfaGate())) return;
  await showAppAfterLogin();
});

// The login itself already succeeded and the session is valid at this
// point - show the app right away. A hiccup in the follow-up restaurant
// fetch is not a login failure and must never throw away a good session
// (that was the "works maybe every 10th try" bug: any transient error
// here used to wipe the session and bounce back to the password form).
async function showAppAfterLogin() {
  $("admin-email").textContent = app.session.user?.email || "";
  showScreen(true);
  loadSecurityAlerts();
  openTabFromHash();
  try {
    await loadRestaurants();
  } catch (error) {
    $("list-error").textContent = error.message;
    $("list-error").classList.remove("hidden");
  }
}

/* ---------- Zwei-Faktor für den Admin-Zugang (A-04, Vorbereitung) ----------
   Einrichtung und Abfrage über Supabase MFA (TOTP). Die Seite fragt den Code ab, sobald eine
   Authenticator-App eingerichtet ist. Verbindlich wird es erst, wenn die Datenbank für Admin-Funktionen
   aal2 verlangt (eigene Migration, nur nach Allens Freigabe). */
const mfa = { factorId: null, enrollId: null };

function tokenClaims() {
  try {
    const part = (app.session?.access_token || "").split(".")[1] || "";
    const bin = atob(part.replace(/-/g, "+").replace(/_/g, "/"));
    return JSON.parse(decodeURIComponent(Array.from(bin, (c) => "%" + c.charCodeAt(0).toString(16).padStart(2, "0")).join("")));
  } catch { return {}; }
}

async function authApi(path, method = "GET", body) {
  let response;
  try {
    response = await authFetch(`/auth/v1/${path}`, { method, body: body ? JSON.stringify(body) : undefined });
  } catch {
    throw apiError("Netzwerkfehler. Bitte erneut versuchen.", 0);
  }
  const text = await response.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch {}
  if (!response.ok) {
    const error = apiError(data?.msg || data?.message || data?.error_description || "Anfrage fehlgeschlagen.", response.status);
    error.code = data?.error_code || data?.code || "";
    throw error;
  }
  return data;
}

async function mfaStatus() {
  const user = await authApi("user");
  const totp = (user?.factors || []).filter((f) => f.factor_type === "totp");
  return {
    aal: tokenClaims().aal || "aal1",
    verified: totp.find((f) => f.status === "verified") || null,
    unverified: totp.filter((f) => f.status !== "verified"),
  };
}

function mfaErrorText(error) {
  if (error.status === 0) return "Netzwerkfehler. Bitte erneut versuchen.";
  if (error.code === "mfa_verification_failed" || /invalid totp/i.test(error.message)) return "Der Code stimmt nicht. Bitte den aktuellen Code aus der App eingeben.";
  if (error.code === "mfa_challenge_expired") return "Der Code ist abgelaufen. Bitte den neuen Code aus der App eingeben.";
  if (/not_enabled/.test(error.code || "")) return "Authenticator-Apps sind im Supabase-Projekt ausgeschaltet (Authentication > Multi-Factor).";
  if (error.status === 429 || /rate_limit/.test(error.code || "")) return "Zu viele Versuche. Bitte kurz warten.";
  return error.message || "Das hat nicht geklappt.";
}

function readCode(input) {
  const code = input.value.replace(/\s/g, "");
  return /^\d{6}$/.test(code) ? code : null;
}

async function mfaVerify(factorId, code) {
  const challenge = await authApi(`factors/${encodeURIComponent(factorId)}/challenge`, "POST", {});
  const data = await authApi(`factors/${encodeURIComponent(factorId)}/verify`, "POST", { challenge_id: challenge.id, code });
  data.expires_at = Math.floor(Date.now() / 1000) + Number(data.expires_in || 3600);
  if (!data.user && app.session?.user) data.user = app.session.user;
  saveSession(data);
}

function updateMfaUi(status) {
  const active = Boolean(status?.verified);
  $("mfa-chip").classList.toggle("hidden", !active);
  $("mfa-banner").classList.toggle("hidden", active || !status);
}

function refreshMfaUi() {
  mfaStatus().then(updateMfaUi).catch(() => {});
}

// true: App darf angezeigt werden. Ist eine Authenticator-App eingerichtet, kommt erst die Code-Abfrage.
// Bei Netzwerkfehlern geht es weiter: Die eigentliche Sperre ist serverseitig (aal2), die Seite ist nur die Oberfläche dafür.
async function mfaGate() {
  let status;
  try {
    status = await mfaStatus();
  } catch (error) {
    if (error.status === 401 || error.status === 403) {
      clearSession();
      showScreen(false);
      return false;
    }
    updateMfaUi(null);
    return true;
  }
  mfa.factorId = status.verified?.id || null;
  if (status.verified && status.aal !== "aal2") {
    showMfaForm();
    return false;
  }
  updateMfaUi(status);
  return true;
}

function showMfaForm(message = "") {
  showScreen(false);
  $("login-form").classList.add("hidden");
  $("mfa-form").classList.remove("hidden");
  $("mfa-error").textContent = message;
  $("mfa-error").classList.toggle("hidden", !message);
  $("mfa-code").value = "";
  $("mfa-code").focus();
}

function hideMfaForm() {
  $("mfa-form").classList.add("hidden");
  $("login-form").classList.remove("hidden");
}

$("mfa-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  const code = readCode($("mfa-code"));
  if (!code) {
    $("mfa-error").textContent = "Bitte die 6 Ziffern aus der App eingeben.";
    $("mfa-error").classList.remove("hidden");
    return;
  }
  const button = event.target.querySelector('button[type="submit"]');
  button.disabled = true;
  $("mfa-error").classList.add("hidden");
  try {
    await mfaVerify(mfa.factorId, code);
  } catch (error) {
    $("mfa-error").textContent = mfaErrorText(error);
    $("mfa-error").classList.remove("hidden");
    $("mfa-code").select();
    button.disabled = false;
    return;
  }
  button.disabled = false;
  hideMfaForm();
  updateMfaUi({ verified: { id: mfa.factorId } });
  await showAppAfterLogin();
});

$("mfa-cancel").addEventListener("click", () => {
  clearSession();
  hideMfaForm();
  showScreen(false);
});

function setupError(message) {
  $("mfa-setup-error").textContent = message;
  $("mfa-setup-error").classList.toggle("hidden", !message);
}

async function openMfaSetup() {
  const dialog = $("mfa-dialog");
  mfa.enrollId = null;
  $("mfa-qr").classList.add("hidden");
  $("mfa-qr").removeAttribute("src");
  $("mfa-qr-load").classList.remove("hidden");
  $("mfa-qr-load").textContent = "Wird vorbereitet …";
  $("mfa-secret").textContent = "…";
  $("mfa-copy").disabled = true;
  $("mfa-setup-verify").disabled = true;
  $("mfa-setup-code").value = "";
  setupError("");
  dialog.showModal();
  try {
    const status = await mfaStatus();
    if (status.verified) {
      dialog.close();
      updateMfaUi(status);
      return;
    }
    // Abgebrochene Einrichtungen vorher entfernen, sonst lehnt Supabase eine neue ab.
    for (const factor of status.unverified) {
      try { await authApi(`factors/${encodeURIComponent(factor.id)}`, "DELETE"); } catch {}
    }
    const stamp = new Date().toLocaleString("de-DE", { dateStyle: "short", timeStyle: "short" });
    const data = await authApi("factors", "POST", { factor_type: "totp", friendly_name: `haviko. Admin ${stamp}`, issuer: "haviko. Admin" });
    mfa.enrollId = data.id;
    $("mfa-qr").src = data.totp.qr_code;
    $("mfa-qr").classList.remove("hidden");
    $("mfa-qr-load").classList.add("hidden");
    $("mfa-secret").textContent = String(data.totp.secret || "").replace(/(.{4})/g, "$1 ").trim();
    $("mfa-copy").disabled = false;
    $("mfa-setup-verify").disabled = false;
    $("mfa-setup-code").focus();
  } catch (error) {
    $("mfa-qr-load").textContent = "Nicht verfügbar";
    setupError(`Die Einrichtung konnte nicht starten. ${mfaErrorText(error)}`);
  }
}

async function cancelMfaSetup() {
  const pending = mfa.enrollId;
  mfa.enrollId = null;
  if (pending) {
    try { await authApi(`factors/${encodeURIComponent(pending)}`, "DELETE"); } catch {}
  }
}

$("mfa-setup-open").addEventListener("click", openMfaSetup);
$("mfa-setup-cancel").addEventListener("click", () => {
  cancelMfaSetup();
  $("mfa-dialog").close();
});
$("mfa-dialog").addEventListener("close", cancelMfaSetup);
$("mfa-copy").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText($("mfa-secret").textContent.replace(/\s/g, ""));
    $("mfa-copy").textContent = "Kopiert";
    setTimeout(() => { $("mfa-copy").textContent = "Kopieren"; }, 1500);
  } catch {}
});
$("mfa-setup-code").addEventListener("keydown", (event) => {
  if (event.key === "Enter") {
    event.preventDefault();
    $("mfa-setup-verify").click();
  }
});
$("mfa-setup-verify").addEventListener("click", async () => {
  const code = readCode($("mfa-setup-code"));
  if (!code) return setupError("Bitte die 6 Ziffern aus der App eingeben.");
  if (!mfa.enrollId) return;
  const button = $("mfa-setup-verify");
  button.disabled = true;
  setupError("");
  try {
    await mfaVerify(mfa.enrollId, code);
  } catch (error) {
    setupError(mfaErrorText(error));
    button.disabled = false;
    $("mfa-setup-code").select();
    return;
  }
  mfa.factorId = mfa.enrollId;
  mfa.enrollId = null;
  $("mfa-dialog").close();
  updateMfaUi({ verified: { id: mfa.factorId } });
});

$("signout-button").addEventListener("click", () => {
  clearSession();
  updateMfaUi(null);
  secSetAlerts([]);
  showScreen(false);
});

$("refresh-button").addEventListener("click", () => loadRestaurants().catch((error) => {
  $("list-error").textContent = error.message;
  $("list-error").classList.remove("hidden");
}));

$("search-input").addEventListener("input", renderList);
$("status-filter").addEventListener("change", renderList);
$("back-button").addEventListener("click", () => {
  $("detail-view").classList.add("hidden");
  $("list-view").classList.remove("hidden");
});

// --- Meldungen: Restaurants (Gäste) sowie HAVIKO Links, Short und Events ---

const REPORT_STATUS_LABEL = { pending: "Wird geprüft", reviewed: "Geprüft", dismissed: "Verworfen" };
const rep = { view: "restaurants", token: 0, rows: [], flashTimer: null };
const REP_PRODUCT = { links: "haviko. Links", short: "haviko. Short", events: "haviko. Events" };
const REP_NOUN = { links: "Linkseite", short: "Kurzlink", events: "Veranstaltung" };
const REP_REASON = { spam: "Spam oder Werbung", scam: "Betrug oder Phishing", offensive: "Beleidigend oder hasserfüllt", illegal: "Illegale Inhalte", malware: "Schadsoftware oder Viren", other: "Etwas anderes" };
const REP_RESOLUTION = { blocked: ["Gesperrt", "rejected"], unblocked: ["Entsperrt", "approved"], dismissed: ["Verworfen", "none"] };
const REP_LINK_RE = /^https:\/\/(short|links|events)\.haviko\.de\/[A-Za-z0-9._~\/?=&%-]*$/;
const repReason = (product, key) => (product === "events" && key === "scam" ? "Betrug oder Fake-Veranstaltung" : REP_REASON[key] || "Etwas anderes");
const repCount = (n, one, many) => `${secNum(n)} ${Number(n) === 1 ? one : many}`;

// Fehlertexte für Meldungen, Bildprüfung und den Entscheidungsdialog
function modErrorText(error) {
  const m = error?.message || "";
  if (missingFn(error)) return "Dieser Bereich wird gerade eingerichtet. Bitte später erneut öffnen.";
  if (/Access denied|access_denied/i.test(m) || error?.status === 403) return "Kein Zugriff. Bitte abmelden und mit dem Code aus der Authenticator-App neu anmelden.";
  if (error?.status === 401 || /^auth$/.test(m)) return "Die Anmeldung ist abgelaufen. Bitte neu anmelden.";
  if (/reason_required/.test(m)) return "Bitte eine Begründung eingeben.";
  if (/already_decided/.test(m)) return "Darüber wurde bereits entschieden. Die Liste wird neu geladen.";
  if (/not_found/.test(m)) return "Der Eintrag ist nicht mehr vorhanden. Die Liste wird neu geladen.";
  if (/no_image/.test(m)) return "Zu diesem Profilbild gibt es keine Bilddaten mehr. Bitte ablehnen, die Person kann ein neues Bild hochladen.";
  if (/storage/.test(m)) return "Das Bild konnte gerade nicht gespeichert werden. Bitte gleich noch einmal versuchen.";
  if (error instanceof TypeError || /Failed to fetch|NetworkError|Load failed/i.test(m)) return "Netzwerkfehler. Bitte erneut versuchen.";
  if (error instanceof SyntaxError || /^[a-z_]+$/.test(m)) return "Das hat nicht geklappt. Bitte die Seite neu laden und erneut versuchen.";
  return m || "Das hat nicht geklappt.";
}

function repFlash(text) {
  clearTimeout(rep.flashTimer);
  $("rep-flash").textContent = text;
  $("rep-flash").classList.remove("hidden");
  rep.flashTimer = setTimeout(() => $("rep-flash").classList.add("hidden"), 5000);
}

/* ---------- Entscheidungsdialog mit Begründung (Meldungen und Bildprüfung) ---------- */
const modDlg = { run: null, required: true };
function modOpen({ title, text, confirm, danger = false, required = true, label, placeholder = "", run }) {
  modDlg.run = run;
  modDlg.required = required;
  $("mod-dialog-title").textContent = title;
  $("mod-dialog-text").textContent = text;
  $("mod-dialog-label").textContent = label || (required ? "Begründung (Pflichtfeld, steht im Audit-Log)" : "Notiz (optional, steht im Audit-Log)");
  const field = $("mod-dialog-reason");
  field.value = "";
  field.placeholder = placeholder;
  field.required = required;
  $("mod-dialog-error").classList.add("hidden");
  const button = $("mod-dialog-confirm");
  button.textContent = confirm;
  button.disabled = false;
  button.classList.toggle("is-danger", danger);
  $("mod-dialog").showModal();
  field.focus();
}

$("mod-dialog-cancel").addEventListener("click", () => $("mod-dialog").close());
$("mod-dialog-reason").addEventListener("keydown", (event) => {
  if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) { event.preventDefault(); $("mod-dialog-confirm").click(); }
});
$("mod-dialog-confirm").addEventListener("click", async () => {
  const reason = $("mod-dialog-reason").value.trim();
  const showError = (text) => { $("mod-dialog-error").textContent = text; $("mod-dialog-error").classList.remove("hidden"); };
  if (modDlg.required && reason.length < 3) {
    showError("Bitte eine kurze Begründung eingeben (mindestens 3 Zeichen).");
    $("mod-dialog-reason").focus();
    return;
  }
  if (!modDlg.run) return;
  const button = $("mod-dialog-confirm");
  button.disabled = true;
  try {
    await modDlg.run(reason);
    $("mod-dialog").close();
  } catch (error) {
    showError(modErrorText(error));
    button.disabled = false;
    if (/already_decided|not_found/.test(error?.message || "")) {
      if (sec.view === "images" && !$("security-view").classList.contains("hidden")) loadSecurity({ quiet: true });
      if (!$("reports-view").classList.contains("hidden")) loadReports({ quiet: true });
    }
  }
});

/* ---------- Laden ---------- */
async function repLoadCounts() {
  const products = Object.keys(REP_PRODUCT);
  const results = await Promise.allSettled(products.map((p) => rpc("admin_list_haviko_web_reports", { p_product: p, p_open_only: true, p_limit: 500 })));
  results.forEach((r, i) => {
    const badge = document.querySelector(`[data-rep-count="${products[i]}"]`);
    if (!badge) return;
    const n = r.status === "fulfilled" && Array.isArray(r.value) ? r.value.length : 0;
    badge.textContent = n > 99 ? "99+" : String(n);
    badge.title = n === 1 ? "1 Ziel mit offenen Meldungen" : `${n} Ziele mit offenen Meldungen`;
    badge.classList.toggle("hidden", !n);
  });
}

async function loadReports({ quiet = false } = {}) {
  const token = ++rep.token;
  const v = rep.view;
  document.querySelectorAll("#rep-seg .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.rep === v));
  $("rep-open").classList.toggle("hidden", v === "restaurants");
  $("reports-error").classList.add("hidden");
  if (!quiet) $("reports-list").innerHTML = `<p class="muted">Lädt …</p>`;
  repLoadCounts();
  try {
    if (v === "restaurants") {
      const data = await rpc("admin_list_restaurant_reports");
      if (token !== rep.token) return;
      renderReports(data || []);
      return;
    }
    const rows = await rpc("admin_list_haviko_web_reports", { p_product: v, p_open_only: $("rep-open").value !== "all", p_limit: 200 });
    if (token !== rep.token) return;
    rep.rows = Array.isArray(rows) ? rows : [];
    renderWebReports();
  } catch (error) {
    if (token !== rep.token) return;
    $("reports-list").innerHTML = "";
    $("reports-error").textContent = modErrorText(error);
    $("reports-error").classList.remove("hidden");
  }
}

/* ---------- Restaurants (Gäste-Meldungen) ---------- */
function renderReports(reports) {
  $("reports-list").innerHTML = reports.length
    ? reports.map((r) => `
      <div class="appeal-row appeal-row--big">
        <div class="appeal-row-top">
          <span class="appeal-row-name">${escapeHTML(r.restaurant_name)} <span class="muted">(${escapeHTML(r.restaurant_code)})</span></span>
          <span class="badge status-${r.status === "pending" ? "pending" : r.status === "reviewed" ? "approved" : "rejected"}">${REPORT_STATUS_LABEL[r.status] || r.status}</span>
        </div>
        <p class="appeal-reason">Grund</p>
        <p class="appeal-text">${escapeHTML(r.reason)}</p>
        ${r.details ? `<p class="appeal-reason">Details</p><p class="appeal-text">${escapeHTML(r.details)}</p>` : ""}
        <p class="muted" style="font-size:12px;">Gemeldet von ${escapeHTML(r.reporter_email || "unbekannt")} · ${new Date(r.created_at).toLocaleString("de-DE")}${r.resolved_at ? ` · Entschieden ${new Date(r.resolved_at).toLocaleString("de-DE")}` : ""}</p>
        <div class="appeal-actions">
          ${r.status === "pending" ? `
            <button class="danger" data-report-id="${escapeAttr(r.report_id)}" data-resolve="reviewed">Als geprüft markieren</button>
            <button class="secondary" data-report-id="${escapeAttr(r.report_id)}" data-resolve="dismissed">Verwerfen</button>
          ` : ""}
          <button class="secondary" data-open-restaurant="${escapeAttr(r.restaurant_id)}">Restaurant-Details ansehen ↗</button>
        </div>
      </div>
    `).join("")
    : `<div class="sec-card sec-empty-card">${secIcon("check", 22)}<p>Keine Meldungen zu Restaurants.</p></div>`;

  $("reports-list").querySelectorAll("[data-resolve]").forEach((button) => {
    button.addEventListener("click", async () => {
      const status = button.dataset.resolve;
      if (!confirm(status === "reviewed" ? "Meldung als geprüft markieren?" : "Meldung verwerfen?")) return;
      try {
        await rpc("admin_resolve_restaurant_report", { p_report_id: button.dataset.reportId, p_status: status });
        await loadReports({ quiet: true });
      } catch (error) {
        alert(modErrorText(error));
      }
    });
  });

  $("reports-list").querySelectorAll("[data-open-restaurant]").forEach((button) => {
    button.addEventListener("click", () => {
      showTab("restaurants");
      openDetail(button.dataset.openRestaurant);
    });
  });
}

/* ---------- HAVIKO Links, Short, Events ---------- */
function repTitle(x) {
  if (x.product === "short") return { name: `short.haviko.de/${x.slug || x.target}`, sub: x.note || "" };
  if (x.product === "links") return { name: x.title || x.name || "Linkseite", sub: `links.haviko.de/${x.name || ""}` };
  return { name: x.title || "Veranstaltung", sub: x.starts_at ? `Beginn ${fmtDate(x.starts_at)}` : "" };
}

function repFacts(x) {
  if (x.product === "short") {
    return [["Weiterleitung auf", x.url ? `<code class="rep-url">${escapeHTML(x.url)}</code>` : "–"],
      ["Aufrufe", `${secNum(x.clicks)} insgesamt · ${secNum(x.clicks_30d)} in 30 Tagen`]];
  }
  if (x.product === "links") {
    return [["Inhalt", `${repCount(x.links_count, "Link", "Links")} · ${x.status === "published" ? "veröffentlicht" : "nicht veröffentlicht"}`],
      ["Aufrufe", `${secNum(x.clicks)} insgesamt · ${secNum(x.clicks_30d)} in 30 Tagen`]];
  }
  const place = x.location_type === "online" ? "Online" : x.location || "";
  return [["Termin", `${escapeHTML(fmtDate(x.starts_at))}${place ? ` · ${escapeHTML(place)}` : ""}`],
    ["Anmeldungen", `${secNum(x.confirmed)} bestätigt${Number(x.waitlisted) ? ` · ${secNum(x.waitlisted)} auf der Warteliste` : ""}`]];
}

function repReasonChips(x) {
  const reports = Array.isArray(x.reports) ? x.reports : [];
  const pool = reports.some((r) => !r.resolved_at) ? reports.filter((r) => !r.resolved_at) : reports;
  const counts = {};
  pool.forEach((r) => { counts[r.reason] = (counts[r.reason] || 0) + 1; });
  return Object.entries(counts).sort((a, b) => b[1] - a[1])
    .map(([k, n]) => `<span class="rep-chip">${escapeHTML(repReason(x.product, k))}${n > 1 ? ` <b>${secNum(n)}</b>` : ""}</span>`).join("");
}

function repHistory(x) {
  const reports = Array.isArray(x.reports) ? x.reports : [];
  if (!reports.length) return "";
  const more = Number(x.reports_total) > reports.length ? `<li class="muted">Es werden die letzten ${secNum(reports.length)} Meldungen angezeigt.</li>` : "";
  return `<details class="rep-history"><summary>${reports.length === 1 ? "Meldung ansehen" : `Alle ${secNum(reports.length)} Meldungen ansehen`}</summary><ul>${reports.map((r) => {
    const res = r.resolved_at ? REP_RESOLUTION[r.resolution] || ["Erledigt", "none"] : ["Offen", "pending"];
    return `<li><div class="rep-history-top"><b>${escapeHTML(repReason(x.product, r.reason))}</b><span class="badge status-${res[1]}">${escapeHTML(res[0])}</span></div>
      ${r.note ? `<p class="appeal-text">${escapeHTML(r.note)}</p>` : ""}
      <small class="muted">${escapeHTML(fmtDate(r.created_at))}${r.resolved_at ? ` · erledigt ${escapeHTML(fmtDate(r.resolved_at))}` : ""}</small></li>`;
  }).join("")}${more}</ul></details>`;
}

function renderWebReports() {
  const v = rep.view;
  const rows = rep.rows;
  const openOnly = $("rep-open").value !== "all";
  if (!rows.length) {
    $("reports-list").innerHTML = `<div class="sec-card sec-empty-card">${secIcon("check", 22)}<p>${openOnly
      ? `Keine offenen Meldungen zu ${escapeHTML(REP_PRODUCT[v])}.`
      : `Zu ${escapeHTML(REP_PRODUCT[v])} gibt es noch keine Meldungen.`}</p></div>`;
    return;
  }
  $("reports-list").innerHTML = rows.map((x, i) => {
    const t = repTitle(x);
    const status = x.blocked ? ["Gesperrt", "rejected"] : Number(x.reports_open) ? ["Offen", "pending"] : ["Erledigt", "none"];
    const owner = x.owner || {};
    const ownerText = [owner.email, owner.haviko_id ? `haviko. ID ${owner.haviko_id}` : ""].filter(Boolean).join(" · ") || "nicht mehr vorhanden";
    const link = typeof x.link === "string" && REP_LINK_RE.test(x.link) ? x.link : "";
    return `<article class="appeal-row rep-card">
      <div class="appeal-row-top">
        <span class="rep-head"><span class="appeal-row-name">${escapeHTML(t.name)}</span>${t.sub ? `<small class="muted">${escapeHTML(t.sub)}</small>` : ""}</span>
        <span class="badge status-${status[1]}">${escapeHTML(status[0])}</span>
      </div>
      <p class="rep-count">${secIcon("flag", 14)} <span><b>${repCount(x.reports_open, "offene Meldung", "offene Meldungen")}</b> · ${secNum(x.reports_total)} insgesamt · zuletzt ${escapeHTML(fmtDate(x.last_report_at))}</span></p>
      <div class="rep-chips">${repReasonChips(x)}</div>
      <dl class="rep-facts">
        ${repFacts(x).map(([k, val]) => `<div><dt>${escapeHTML(k)}</dt><dd>${val}</dd></div>`).join("")}
        <div><dt>Inhaber</dt><dd>${escapeHTML(ownerText)}</dd></div>
        ${x.blocked ? `<div class="rep-blocked"><dt>Sperrgrund</dt><dd>${escapeHTML(x.blocked_reason || "–")}</dd></div>` : ""}
      </dl>
      ${repHistory(x)}
      <div class="appeal-actions">
        ${link ? `<a class="button-link secondary small" href="${escapeAttr(link)}" target="_blank" rel="noopener noreferrer">${escapeHTML(REP_NOUN[v])} öffnen ${secIcon("arrow", 14)}</a>` : ""}
        ${x.blocked
          ? `<button class="confirm small" data-rep-act="unblock" data-rep-i="${i}">${secIcon("unlock", 14)} Entsperren</button>`
          : `<button class="danger small" data-rep-act="block" data-rep-i="${i}">${secIcon("lock", 14)} Sperren</button>
             ${Number(x.reports_open) ? `<button class="secondary small" data-rep-act="dismiss" data-rep-i="${i}">Meldungen verwerfen</button>` : ""}`}
      </div>
    </article>`;
  }).join("");
  $("reports-list").querySelectorAll("[data-rep-act]").forEach((b) => b.addEventListener("click", () => repDecide(rep.rows[Number(b.dataset.repI)], b.dataset.repAct)));
}

function repDecide(x, act) {
  if (!x) return;
  const noun = REP_NOUN[x.product];
  const name = repTitle(x).name;
  const open = Number(x.reports_open);
  const copy = {
    block: { title: `${noun} sperren`, confirm: "Sperren", danger: true,
      text: `„${name}“ ist danach öffentlich nicht mehr erreichbar. Die Person sieht die Sperre in ihrem Konto.${open ? ` ${repCount(open, "offene Meldung gilt", "offene Meldungen gelten")} damit als erledigt.` : ""}`,
      placeholder: "z. B. Weiterleitung auf eine Phishing-Seite", done: "Gesperrt. Der Vorgang steht im Audit-Log." },
    unblock: { title: `${noun} entsperren`, confirm: "Entsperren",
      text: `„${name}“ ist danach wieder öffentlich erreichbar.${open ? ` ${repCount(open, "offene Meldung gilt", "offene Meldungen gelten")} damit als erledigt.` : ""}`,
      placeholder: "z. B. Inhalt wurde geändert", done: "Entsperrt. Der Vorgang steht im Audit-Log." },
    dismiss: { title: "Meldungen verwerfen", confirm: "Verwerfen",
      text: `„${name}“ bleibt erreichbar. ${repCount(open, "offene Meldung wird", "offene Meldungen werden")} als verworfen abgeschlossen.`,
      placeholder: "z. B. Kein Verstoß erkennbar", done: "Verworfen. Der Vorgang steht im Audit-Log." }
  }[act];
  modOpen({
    title: copy.title, text: copy.text, confirm: copy.confirm, danger: !!copy.danger, required: true, placeholder: copy.placeholder,
    run: async (reason) => {
      await rpc("admin_set_haviko_web_blocked", { p_product: x.product, p_target: String(x.target), p_blocked: act === "block", p_reason: reason });
      repFlash(copy.done);
      sec.audit = null;
      loadReports({ quiet: true });
    }
  });
}

document.querySelectorAll("#rep-seg .seg-btn").forEach((b) => b.addEventListener("click", () => {
  rep.view = b.dataset.rep;
  $("rep-flash").classList.add("hidden");
  loadReports();
}));
$("rep-open").addEventListener("change", () => loadReports());
$("reports-refresh-button").addEventListener("click", () => loadReports({ quiet: true }));

// --- Websites (Builder, Domains, Feature Flags, Audit-Log) ---
const webState = { view: "sites", timer: null };
const WEB_STATUS = { published: "Veröffentlicht", draft: "Entwurf", disabled: "Gesperrt" };
const KIND_LABEL = { gastro: "Gastronomie", personal: "Persönlich", business: "Business" };
const FEATURE_LABEL = { website_builder: "Website Builder (Anzahl)", site_subdomain: "Subdomain", menu_component: "Speisekarte", order_components: "Bestell-Bausteine", basic_site_analytics: "Statistik Basis", advanced_site_analytics: "Statistik erweitert", custom_domain: "Eigene Domain", remove_branding: "Ohne haviko.-Hinweis", custom_dashboards: "Eigene Dashboards", premium_templates: "Premium-Vorlagen", embed: "haviko. Embed", auto_reports: "Automatische Berichte" };
const fmtBytes = (b) => b > 1e9 ? (b / 1e9).toFixed(1) + " GB" : b > 1e6 ? (b / 1e6).toFixed(1) + " MB" : Math.round(b / 1e3) + " KB";
const fmtDate = (d) => d ? new Date(d).toLocaleString("de-DE", { day: "2-digit", month: "2-digit", year: "numeric", hour: "2-digit", minute: "2-digit" }) : "–";

async function loadWebsites() {
  $("web-error").classList.add("hidden");
  const v = webState.view;
  $("web-search").classList.toggle("hidden", v !== "sites");
  $("web-status").classList.toggle("hidden", v !== "sites");
  document.querySelectorAll("#web-seg .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.web === v));
  try {
    const ov = await rpc("admin_websites_overview");
    $("web-overview").innerHTML = [
      ["Websites", ov.sites, `${ov.published} veröffentlicht · ${ov.disabled} gesperrt`],
      ["Aufrufe", ov.views_30d, `${ov.views_today} heute · 30 Tage`],
      ["Domains", ov.domains, `${ov.domains_verified} geprüft · ${ov.domains_ssl_ready} mit SSL-Ziel`],
      ["Speicher", fmtBytes(ov.media_bytes), `${ov.media_files} Bilder`],
      ["Nachrichten", ov.messages_30d, "Kontaktformulare · 30 Tage"],
      ["Workspaces", ov.workspaces.gastro + ov.workspaces.personal + ov.workspaces.business, `${ov.workspaces.gastro} Gastro · ${ov.workspaces.personal} persönlich · ${ov.workspaces.business} Business`]
    ].map(([t, n, sub]) => `<div class="web-stat"><span>${escapeHTML(t)}</span><b>${escapeHTML(String(n))}</b><small>${escapeHTML(sub)}</small></div>`).join("");
    if (v === "sites") renderWebSites(await rpc("admin_list_sites", { p_query: $("web-search").value.trim() || null, p_status: $("web-status").value || null }) || []);
    if (v === "domains") {
      const [list, blocks] = await Promise.all([rpc("admin_list_domains"), rpc("admin_domain_blocks", { p_active_only: true }).catch(() => null)]);
      renderWebDomains(list || [], blocks);
    }
    if (v === "flags") renderWebFlags(await rpc("admin_list_plan_features") || []);
    if (v === "audit") renderWebAudit(await rpc("admin_audit_log", { p_limit: 300 }) || []);
  } catch (error) {
    $("web-error").textContent = error.message;
    $("web-error").classList.remove("hidden");
  }
}

function renderWebSites(sites) {
  $("web-content").innerHTML = sites.length ? `<div class="web-table"><div class="web-row web-head"><span>Website</span><span>Bereich</span><span>Status</span><span>Aufrufe 30 T.</span><span>Nachr. 7 T.</span><span>Aktion</span></div>` + sites.map((s) => `
    <div class="web-row">
      <span><b>${escapeHTML(s.name)}</b><br><a href="https://sites.haviko.de/${escapeAttr(s.slug)}" target="_blank" rel="noopener">sites.haviko.de/${escapeHTML(s.slug)}</a>${(s.domains || []).length ? `<br><small class="muted">${escapeHTML(s.domains.join(", "))}</small>` : ""}</span>
      <span>${escapeHTML(KIND_LABEL[s.workspace_kind] || s.workspace_kind)}<br><small class="muted">${escapeHTML(s.restaurant_name || s.workspace_name || "")}</small></span>
      <span><span class="badge status-${s.status === "published" ? "approved" : s.status === "disabled" ? "rejected" : "pending"}">${WEB_STATUS[s.status] || s.status}</span>${s.disabled_reason ? `<br><small class="muted">${escapeHTML(s.disabled_reason)}</small>` : ""}</span>
      <span>${s.views_30d}</span>
      <span class="${s.messages_7d > 50 ? "web-warn" : ""}">${s.messages_7d}</span>
      <span>${s.status === "disabled" ? `<button class="secondary small" data-enable="${escapeAttr(s.id)}">Entsperren</button>` : `<button class="danger small" data-disable="${escapeAttr(s.id)}" data-name="${escapeAttr(s.name)}">Sperren</button>`}</span>
    </div>`).join("") + `</div>` : `<p class="muted">Keine Websites gefunden.</p>`;
  $("web-content").querySelectorAll("[data-disable]").forEach((b) => b.addEventListener("click", async () => {
    const reason = prompt(`Website "${b.dataset.name}" sperren. Grund (wird dem Inhaber im Builder angezeigt):`);
    if (!reason || !reason.trim()) return;
    try { await rpc("admin_set_site_disabled", { p_site_id: b.dataset.disable, p_disabled: true, p_reason: reason.trim() }); loadWebsites(); } catch (e) { alert(e.message); }
  }));
  $("web-content").querySelectorAll("[data-enable]").forEach((b) => b.addEventListener("click", async () => {
    if (!confirm("Website entsperren? Sie wird als Entwurf freigegeben und muss vom Inhaber neu veröffentlicht werden.")) return;
    try { await rpc("admin_set_site_disabled", { p_site_id: b.dataset.enable, p_disabled: false }); loadWebsites(); } catch (e) { alert(e.message); }
  }));
}

function renderWebDomains(domains, blocks = null) {
  $("web-content").innerHTML = (domains.length ? `<div class="web-table"><div class="web-row web-head"><span>Domain</span><span>Website</span><span>Eigentum</span><span>DNS / SSL-Ziel</span><span>Zuletzt geprüft</span><span>Aktion</span></div>` + domains.map((d) => `
    <div class="web-row">
      <span><b>${escapeHTML(d.hostname)}</b>${d.is_primary ? ` <small class="muted">Primär</small>` : ""}${d.last_error ? `<br><small class="muted">${escapeHTML(d.last_error)}</small>` : ""}</span>
      <span>${escapeHTML(d.site_slug)}<br><small class="muted">${WEB_STATUS[d.site_status] || ""}</small></span>
      <span><span class="badge status-${d.ownership_ok ? "approved" : "pending"}">${d.ownership_ok ? "Bestätigt" : "Offen"}</span></span>
      <span><span class="badge status-${d.routing_ok ? "approved" : "pending"}">${d.routing_ok ? "Zeigt auf haviko." : "Noch nicht"}</span></span>
      <span>${fmtDate(d.last_check_at)}</span>
      <span><button class="secondary small" data-rmdomain="${escapeAttr(d.id)}" data-host="${escapeAttr(d.hostname)}">Entfernen</button> <button class="danger small" data-blockdomain="${escapeAttr(d.hostname)}">Sperren</button></span>
    </div>`).join("") + `</div>` : `<p class="muted">Noch keine eigenen Domains verbunden.</p>`) + domBlocksHTML(blocks);
  $("web-content").querySelectorAll("[data-rmdomain]").forEach((b) => b.addEventListener("click", async () => {
    const reason = prompt(`Domain ${b.dataset.host} entfernen (z. B. Missbrauch, Inhaberwechsel). Grund:`);
    if (!reason || !reason.trim()) return;
    try { await rpc("admin_remove_domain", { p_domain_id: b.dataset.rmdomain, p_reason: reason.trim() }); loadWebsites(); } catch (e) { alert(e.message); }
  }));
  domBindBlocks();
}

/* ---------- Domain-Sperrliste (admin_domain_block / admin_domain_unblock) ---------- */
// Gesperrte Domains (samt Subdomains) lassen sich nicht verbinden oder bestellen. Beim Sperren werden verbundene
// Domains entfernt (Audit-Log domain_remove, E-Mail an den Inhaber der Website).
const DOM_ERROR = { invalid_hostname: "Bitte eine gültige Domain eingeben, z. B. beispiel.de.", reason_required: "Bitte eine Begründung mit mindestens 5 Zeichen eingeben.", note_too_long: "Die Notiz ist zu lang (höchstens 500 Zeichen)." };
function domBlocksHTML(blocks) {
  if (blocks === null) return `<h3 class="pf-h">Gesperrte Domains</h3><p class="muted">Die Sperrliste ist gerade nicht erreichbar.</p>`;
  return `<h3 class="pf-h">Gesperrte Domains</h3>
    <form id="dom-block-form" class="pf-find"><input id="dom-block-host" type="text" placeholder="Domain sperren, z. B. beispiel.de (gilt auch für Subdomains)" autocomplete="off" required>
      <button class="danger small" type="submit">Domain sperren</button></form>
    <p class="muted">Gesperrte Domains lassen sich weder mit einer Website verbinden noch über haviko. Domains bestellen. Verbundene Domains werden beim Sperren entfernt, der Inhaber der Website bekommt eine E-Mail.</p>
    ${blocks.length ? `<div class="web-table"><div class="web-row web-head dom-row"><span>Domain</span><span>Grund</span><span>Seit</span><span>Von</span><span></span></div>` + blocks.map((b) => `
      <div class="web-row dom-row"><span><b>${escapeHTML(b.hostname)}</b><br><small class="muted">inklusive Subdomains</small></span><span>${escapeHTML(b.reason)}</span>
        <span>${fmtDate(b.created_at)}</span><span><small>${escapeHTML(b.created_by || "")}</small></span>
        <span><button class="secondary small" data-unblockdomain="${escapeAttr(b.hostname)}">Entsperren</button></span></div>`).join("") + `</div>` : `<p class="muted">Keine Domain gesperrt.</p>`}`;
}
function domBlockAsk(host) {
  modOpen({ title: `Domain ${host} sperren`, danger: true, confirm: "Sperren",
    text: "Die Domain und alle Subdomains lassen sich danach nicht mehr verbinden oder bestellen. Ist sie mit einer Website verbunden, wird sie entfernt und der Inhaber bekommt eine E-Mail mit der Begründung.",
    label: "Begründung (Pflichtfeld, steht im Audit-Log und in der E-Mail an den Inhaber)",
    run: async (reason) => {
      if (reason.length < 5) throw new Error(DOM_ERROR.reason_required);
      try { await rpc("admin_domain_block", { p_hostname: host, p_reason: reason }); }
      catch (e) { throw DOM_ERROR[e.message] ? new Error(DOM_ERROR[e.message]) : e; }
      loadWebsites();
    } });
}
function domBindBlocks() {
  $("dom-block-form")?.addEventListener("submit", (e) => { e.preventDefault(); const h = $("dom-block-host").value.trim(); if (h) domBlockAsk(h); });
  $("web-content").querySelectorAll("[data-blockdomain]").forEach((b) => b.addEventListener("click", () => domBlockAsk(b.dataset.blockdomain)));
  $("web-content").querySelectorAll("[data-unblockdomain]").forEach((b) => b.addEventListener("click", () => {
    modOpen({ title: `Domain ${b.dataset.unblockdomain} entsperren`, required: false, confirm: "Entsperren",
      text: "Die Domain lässt sich danach wieder verbinden und bestellen. Bereits entfernte Verbindungen bleiben entfernt.",
      run: async (note) => {
        try { await rpc("admin_domain_unblock", { p_hostname: b.dataset.unblockdomain, p_note: note || null }); }
        catch (e) { throw DOM_ERROR[e.message] ? new Error(DOM_ERROR[e.message]) : e; }
        loadWebsites();
      } });
  }));
}

function renderWebFlags(rows) {
  const plans = ["standard", "plus", "pro", "website_free", "website_plus"];
  const features = [...new Set(rows.map((r) => r.feature))];
  const get = (p, f) => rows.find((r) => r.plan === p && r.feature === f);
  $("web-content").innerHTML = `<p class="muted">Änderungen gelten sofort für alle Workspaces des Tarifs und werden im Audit-Log festgehalten. Preise werden hier nicht festgelegt.</p>
    <div class="web-table flags"><div class="web-row web-head"><span>Funktion</span>${plans.map((p) => `<span>${escapeHTML(p.replace("website_", "Website "))}</span>`).join("")}</div>` +
    features.map((f) => `<div class="web-row"><span><b>${escapeHTML(FEATURE_LABEL[f] || f)}</b><br><small class="muted">${escapeHTML(f)}</small></span>${plans.map((p) => { const r = get(p, f); return r ? `<span><label class="flag"><input type="checkbox" data-flag="${escapeAttr(p)}|${escapeAttr(f)}" ${r.enabled ? "checked" : ""}>${r.limit !== null || f === "website_builder" ? `<input type="number" min="0" max="10000" class="flag-limit" data-limit="${escapeAttr(p)}|${escapeAttr(f)}" value="${r.limit ?? ""}" placeholder="∞">` : ""}</label></span>` : `<span class="muted">–</span>`; }).join("")}</div>`).join("") + `</div>`;
  const save = async (p, f) => {
    const box = $("web-content").querySelector(`[data-flag="${p}|${f}"]`), lim = $("web-content").querySelector(`[data-limit="${p}|${f}"]`);
    const limit = lim && lim.value !== "" ? Number(lim.value) : null;
    if (!confirm(`${FEATURE_LABEL[f] || f} für Tarif ${p} ${box.checked ? "aktivieren" : "deaktivieren"}${limit !== null ? ` (Limit ${limit})` : ""}?`)) { loadWebsites(); return; }
    try { await rpc("admin_set_plan_feature", { p_plan: p, p_feature: f, p_enabled: box.checked, p_limit: limit }); } catch (e) { alert(e.message); loadWebsites(); }
  };
  $("web-content").querySelectorAll("[data-flag]").forEach((el) => el.addEventListener("change", () => { const [p, f] = el.dataset.flag.split("|"); save(p, f); }));
  $("web-content").querySelectorAll("[data-limit]").forEach((el) => el.addEventListener("change", () => { const [p, f] = el.dataset.limit.split("|"); save(p, f); }));
}

const AUDIT_LABEL = { site_disable: "Website gesperrt", site_enable: "Website entsperrt", domain_remove: "Domain entfernt", plan_feature_set: "Feature Flag geändert",
  haviko_product_status: "Produktstatus geändert", haviko_product_upsert: "Produkt gespeichert", haviko_grant: "Zugang vergeben", haviko_revoke: "Zugang entzogen",
  haviko_flag_set: "Plattform-Flag geändert", haviko_flag_override: "Flag-Einzelregel geändert", haviko_user_lookup: "Konto gesucht",
  rate_limit_release: "Sperre freigegeben", security_settings_update: "Sicherheits-Schwellen geändert",
  haviko_web_block: "Gemeldeten Inhalt gesperrt", haviko_web_unblock: "Gemeldeten Inhalt freigegeben",
  image_review_approve: "Bild freigegeben", image_review_reject: "Bild abgelehnt", catalog_branding_set: "Icon oder Vorschaubild geändert",
  restaurant_suspend: "Restaurant gesperrt", restaurant_unsuspend: "Restaurant-Sperre aufgehoben", restaurant_activate: "Restaurant freigeschaltet",
  restaurant_deactivate: "Freischaltung aufgehoben", appeal_upheld: "Widerspruch abgelehnt", appeal_overturned: "Widerspruch angenommen",
  restaurant_review_status: "Registrierung entschieden", feature_lock: "Funktion gesperrt", feature_unlock: "Funktion freigegeben",
  owner_credential_update: "Anmeldedaten geändert", review_delete: "Bewertung entfernt", customer_notice_failed: "Kunden-E-Mail fehlgeschlagen",
  haviko_form_block: "Formular gesperrt", haviko_form_unblock: "Formular freigegeben",
  haviko_id_block: "haviko. ID gesperrt", haviko_id_unblock: "haviko. ID entsperrt", domain_block: "Domain gesperrt", domain_unblock: "Domain entsperrt",
  haviki_block: "Haviki gesperrt", haviki_unblock: "Haviki entsperrt" };
function renderWebAudit(rows) {
  $("web-content").innerHTML = rows.length ? `<div class="web-table"><div class="web-row web-head audit"><span>Zeit</span><span>Admin</span><span>Aktion</span><span>Ziel</span><span>Details</span></div>` + rows.map((a) => `
    <div class="web-row audit"><span>${fmtDate(a.created_at)}</span><span>${escapeHTML(a.admin_email || "–")}</span><span>${escapeHTML(AUDIT_LABEL[a.action] || a.action)}</span><span>${escapeHTML(a.target_type)}<br><small class="muted">${escapeHTML(a.target_id || "")}</small></span><span><small>${escapeHTML(Object.entries(a.details || {}).filter(([, v]) => v !== null && v !== "").map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`).join(" · "))}</small></span></div>`).join("") + `</div>` : `<p class="muted">Noch keine Einträge.</p>`;
}

document.querySelectorAll("#web-seg .seg-btn").forEach((b) => b.addEventListener("click", () => { webState.view = b.dataset.web; loadWebsites(); }));
$("web-refresh").addEventListener("click", () => loadWebsites());
$("web-status").addEventListener("change", () => loadWebsites());
$("web-search").addEventListener("input", () => { clearTimeout(webState.timer); webState.timer = setTimeout(loadWebsites, 300); });

// --- Plattform (Produktregister, Pakete, Zugänge, Feature Flags) ---
// Daten aus haviko_products/haviko_packages (RLS: Super-Admin sieht auch versteckte) und den admin_haviko_*-Funktionen.
// Zugänge-Suche und Flag-Liste brauchen die Migration haviko_admin_platform_2026_12_07 (Freigabe durch Allen).
const pf = { view: "products", products: [], packages: [], links: [], user: null, timer: null };
const PF_STATUS = { live: "Verfügbar", beta: "Beta", soon: "Kommt bald", hidden: "Versteckt" };
const PF_BADGE = { live: "approved", beta: "none", soon: "pending", hidden: "rejected" };
const PF_SOURCE = { free: "Kostenlos", package: "Paket", subscription: "Abo", single: "Einzelkauf", admin: "Admin", promo: "Aktion" };
const PF_MIGRATION = "Diese Ansicht braucht die Datenbank-Erweiterung „haviko_admin_platform_2026_12_07“. Sie ist vorbereitet und getestet und wartet auf Allens Freigabe.";
const missingFn = (e) => e && (e.status === 404 || /Could not find the function|PGRST202/i.test(e.message));

async function rest(path) {
  const r = await authFetch(`/rest/v1/${path}`, { method: "GET" });
  const text = await r.text();
  const data = text ? JSON.parse(text) : null;
  if (!r.ok) throw apiError(data?.message || "Anfrage fehlgeschlagen.", r.status);
  return data;
}

async function loadPlatform() {
  const v = pf.view;
  $("pf-error").classList.add("hidden");
  $("pf-search").classList.toggle("hidden", v !== "products");
  $("pf-status").classList.toggle("hidden", v !== "products");
  document.querySelectorAll("#pf-seg .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.pf === v));
  try {
    [pf.products, pf.packages, pf.links] = await Promise.all([
      rest("haviko_products?select=key,name,host,category,icon,status,phase,free_access,access_model,sort_order,updated_at&order=sort_order.asc,key.asc"),
      rest("haviko_packages?select=key,name,host,status,sort_order&order=sort_order.asc"),
      rest("haviko_package_products?select=package_key,product_key,in_free_tier")
    ]);
    const c = (st) => pf.products.filter((p) => p.status === st).length;
    $("pf-overview").innerHTML = [
      ["Produkte", pf.products.length, `${c("live")} verfügbar · ${c("beta")} Beta`],
      ["Kommt bald", c("soon"), `${c("hidden")} versteckt`],
      ["Kostenlos", pf.products.filter((p) => p.free_access).length, "mit freiem Zugang"],
      ["Pakete", pf.packages.length, `${pf.links.length} Zuordnungen`]
    ].map(([t, n, sub]) => `<div class="web-stat"><span>${escapeHTML(t)}</span><b>${escapeHTML(String(n))}</b><small>${escapeHTML(sub)}</small></div>`).join("");
    if (v === "products") renderPfProducts();
    if (v === "packages") renderPfPackages();
    if (v === "access") renderPfAccess();
    if (v === "ids") await renderPfIds();
    if (v === "flags") await renderPfFlags();
    if (v === "branding") await renderPfBranding();
  } catch (error) {
    $("pf-error").textContent = missingFn(error) ? PF_MIGRATION : error.message;
    $("pf-error").classList.remove("hidden");
  }
}

/* ---------- HAVIKO IDs sperren und entsperren ---------- */
// Exakte Suche wie bei Zugänge (admin_haviko_find_user), Status über admin_haviko_id_status. Sperren und Entsperren über
// die Edge Function admin-haviko-id: Anmeldesperre, Ende aller Sitzungen, Push-Geräte, Audit-Log, E-Mail an die Person.
// Nur mit zweitem Faktor, nie für Super-Admins und das eigene Konto (serverseitig geprüft).
const ID_ERROR = {
  second_factor_required: "Sperren und Entsperren geht nur mit zweitem Faktor. Richte oben rechts die Authenticator-App ein und melde dich danach mit Code an.",
  self_block: "Dein eigenes Konto kannst du nicht sperren.",
  protected_account: "Super-Admins können nicht gesperrt werden.",
  reason_required: "Bitte einen Grund mit mindestens 5 Zeichen angeben.",
  invalid_until: "Das Ende muss mindestens 10 Minuten und höchstens 5 Jahre in der Zukunft liegen.",
  not_found: "Dieses Konto gibt es nicht mehr.",
  note_too_long: "Die Notiz ist zu lang (höchstens 500 Zeichen).",
  access_denied: "Dafür fehlt die Berechtigung.",
};
const idState = { pending: null };
const idErrorText = (e) => ID_ERROR[e?.message] || (missingFn(e) ? PF_MIGRATION : "Das hat nicht geklappt. Bitte erneut versuchen.");
const idUntilText = (b) => (b.until ? `bis ${fmtDate(b.until)}` : "unbegrenzt");

async function renderPfIds() {
  const aal2 = tokenClaims().aal === "aal2";
  $("pf-content").innerHTML = `<div class="pf-access">
    ${aal2 ? "" : `<p class="id-note">${escapeHTML(ID_ERROR.second_factor_required)}</p>`}
    <form id="id-find" class="pf-find"><input id="id-query" type="search" placeholder="Exakte E-Mail, haviko. ID (HV-…) oder Konto-ID" autocomplete="off" required>
      <button class="primary small" type="submit">Konto suchen</button></form>
    <p class="muted">Gesucht wird nur exakt, jede Suche steht im Audit-Log. Eine gesperrte haviko. ID kann sich in keiner haviko.-App anmelden. Restaurants der Person laufen weiter.</p>
    <div id="id-user"></div>
    <h3 class="pf-h">Gesperrte haviko. IDs</h3><div id="id-list"><p class="muted">Lädt …</p></div></div>`;
  $("id-find").addEventListener("submit", async (e) => {
    e.preventDefault();
    $("id-user").innerHTML = `<p class="muted">Sucht …</p>`;
    try {
      const users = await rpc("admin_haviko_find_user", { p_query: $("id-query").value.trim() });
      if (!users?.length) { $("id-user").innerHTML = `<div class="sec-card sec-empty-card" data-illu="no-results"><p>Kein Konto gefunden.</p></div>`; return; }
      await idShowUser(users[0].user_id);
    } catch (err) {
      $("id-user").innerHTML = `<p class="form-error">${escapeHTML(/invalid_query/.test(err.message) ? "Bitte die vollständige E-Mail-Adresse, haviko. ID oder Konto-ID eingeben." : idErrorText(err))}</p>`;
    }
  });
  idLoadList();
}

async function idShowUser(userId) {
  const box = $("id-user");
  try {
    const s = await rpc("admin_haviko_id_status", { p_user_id: userId });
    const b = s.block;
    const rest = s.restaurants || [];
    const restText = rest.length ? `${rest.length === 1 ? "Inhaber von 1 Restaurant" : `Inhaber von ${rest.length} Restaurants`}: ${rest.slice(0, 5).map((r) => r.name).join(", ")}${rest.length > 5 ? " …" : ""}. `
      + `${s.blocked ? "Sie laufen trotz Sperre weiter" : "Sie laufen bei einer Sperre weiter"}, Team und Gäste sind nicht betroffen. Restaurants sperrst du getrennt unter Restaurants.` : "";
    box.innerHTML = `<div class="pf-usercard id-card${s.blocked ? " is-blocked" : ""}">
      <div class="id-head"><div><b>${escapeHTML(s.display_name || s.email || "Konto")}</b><br><small class="muted">${escapeHTML([s.email, s.haviko_id, s.user_id].filter(Boolean).join(" · "))}</small>
        <br><small class="muted">Seit ${fmtDate(s.created_at)}${s.last_sign_in_at ? ` · zuletzt angemeldet ${fmtDate(s.last_sign_in_at)}` : ""}</small></div>
        <span class="badge status-${s.blocked ? "rejected" : "approved"}">${s.blocked ? "Gesperrt" : s.deleted ? "Gelöscht" : "Aktiv"}</span></div>
      ${b ? `<div class="id-block"><p><b>Grund:</b> ${escapeHTML(b.reason)}</p><p class="muted">Gesperrt ${escapeHTML(idUntilText(b))} · seit ${fmtDate(b.created_at)}${b.created_by ? ` von ${escapeHTML(b.created_by)}` : ""}</p></div>` : ""}
      ${restText ? `<p class="id-rest">${escapeHTML(restText)}</p>` : ""}
      <div class="id-haviki"><span><b>Haviki</b> · ${s.haviki ? `gesperrt ${escapeHTML(idUntilText(s.haviki))}: ${escapeHTML(s.haviki.reason)}` : "nutzbar"}</span>
        ${s.deleted ? "" : `<button class="secondary small" data-id-act="${s.haviki ? "haviki-unblock" : "haviki-block"}">${s.haviki ? "Haviki entsperren" : "Haviki sperren"}</button>`}</div>
      ${s.protected ? `<p class="muted">Super-Admin: kann nicht gesperrt werden.</p>` : s.self ? `<p class="muted">Das ist dein eigenes Konto.</p>` : s.deleted ? "" : `<div class="detail-actions">
        ${s.blocked ? `<button class="secondary small" data-id-act="edit">Sperre ändern</button><button class="confirm small" data-id-act="unblock">Entsperren</button>` : `<button class="danger small" data-id-act="block">haviko. ID sperren</button>`}</div>`}
      ${s.history?.length ? `<details class="id-hist"><summary>Verlauf (${s.history.length})</summary>${s.history.map((h) => `<p><small>${fmtDate(h.created_at)}: ${escapeHTML(h.reason)} · ${escapeHTML(idUntilText(h))}${h.lifted_at ? ` · aufgehoben ${fmtDate(h.lifted_at)}${h.lift_note ? ` (${escapeHTML(h.lift_note)})` : ""}` : ""}</small></p>`).join("")}</details>` : ""}
    </div>`;
    box.querySelectorAll("[data-id-act]").forEach((btn) => btn.addEventListener("click", () => idOpen(btn.dataset.idAct, s)));
  } catch (err) { box.innerHTML = `<p class="form-error">${escapeHTML(idErrorText(err))}</p>`; }
}

async function idLoadList() {
  try {
    const rows = await rpc("admin_haviko_id_blocks", { p_limit: 100, p_active_only: true });
    $("id-list").innerHTML = rows?.length ? `<div class="web-table"><div class="web-row web-head id-row"><span>Konto</span><span>Grund</span><span>Dauer</span><span>Seit</span><span></span></div>` + rows.map((r) => `
      <div class="web-row id-row"><span><b>${escapeHTML(r.display_name || r.email || r.user_id)}</b><br><small class="muted">${escapeHTML([r.email, r.haviko_id].filter(Boolean).join(" · "))}</small>${r.restaurants ? `<br><small class="muted">${r.restaurants === 1 ? "1 Restaurant läuft weiter" : `${r.restaurants} Restaurants laufen weiter`}</small>` : ""}</span>
        <span>${escapeHTML(r.reason)}</span><span>${escapeHTML(idUntilText(r))}</span><span>${fmtDate(r.created_at)}</span>
        <span><button class="secondary small" data-id-open="${escapeAttr(r.user_id)}">Öffnen</button></span></div>`).join("") + `</div>` : `<p class="muted">Keine haviko. ID gesperrt.</p>`;
    $("id-list").querySelectorAll("[data-id-open]").forEach((btn) => btn.addEventListener("click", async () => {
      await idShowUser(btn.dataset.idOpen);
      $("id-user").scrollIntoView({ behavior: "smooth", block: "start" });
    }));
  } catch (err) { $("id-list").innerHTML = `<p class="muted">${escapeHTML(idErrorText(err))}</p>`; }
}

function idOpen(kind, s) {
  idState.pending = { kind, user: s };
  const name = s.display_name || s.email || "Diese Person";
  const unblock = kind === "unblock" || kind === "haviki-unblock";
  const haviki = kind.startsWith("haviki");
  $("id-dialog-title").textContent = haviki ? (unblock ? "Haviki entsperren" : "Haviki sperren") : unblock ? "haviko. ID entsperren" : kind === "edit" ? "Sperre ändern" : "haviko. ID sperren";
  $("id-dialog-text").textContent = haviki
    ? (unblock ? `${name} kann Haviki danach wieder nutzen und bekommt eine E-Mail dazu.`
      : `${name} kann Haviki danach nicht mehr nutzen, alle anderen haviko.-Apps bleiben nutzbar. Die Person bekommt eine E-Mail mit Grund und Dauer.`)
    : unblock
    ? `${name} kann sich danach wieder in allen haviko.-Apps anmelden und bekommt eine E-Mail dazu.`
    : `${name} kann sich danach in keiner haviko.-App anmelden. Alle Anmeldungen werden beendet und Push-Geräte entfernt. Die Person bekommt eine E-Mail mit Grund, Dauer und dem Weg für Rückfragen.${s.restaurants?.length ? " Ihre Restaurants laufen weiter." : ""}`;
  $("id-dialog-dur-field").classList.toggle("hidden", unblock);
  $("id-dialog-date-field").classList.add("hidden");
  $("id-dialog-dur").value = "7";
  const tomorrow = new Date(Date.now() + 86400000);
  $("id-dialog-date").min = `${tomorrow.getFullYear()}-${String(tomorrow.getMonth() + 1).padStart(2, "0")}-${String(tomorrow.getDate()).padStart(2, "0")}`;
  $("id-dialog-date").value = "";
  $("id-dialog-label").textContent = unblock ? "Notiz (optional, steht im Audit-Log)" : "Grund (steht in der E-Mail an die Person und im Audit-Log)";
  $("id-dialog-reason").value = kind === "edit" ? (s.block?.reason || "") : "";
  $("id-dialog-error").classList.add("hidden");
  $("id-dialog-confirm").textContent = unblock ? "Entsperren" : kind === "edit" ? "Änderung speichern" : "Sperren";
  $("id-dialog-confirm").className = unblock ? "primary" : "primary is-danger";
  $("id-dialog").showModal();
  $("id-dialog-reason").focus();
}

$("id-dialog-dur")?.addEventListener("change", () => $("id-dialog-date-field").classList.toggle("hidden", $("id-dialog-dur").value !== "date"));
$("id-dialog-cancel")?.addEventListener("click", () => $("id-dialog").close());
$("id-dialog-confirm")?.addEventListener("click", async () => {
  const p = idState.pending;
  if (!p) return;
  const fail = (t) => { $("id-dialog-error").textContent = t; $("id-dialog-error").classList.remove("hidden"); };
  const text = $("id-dialog-reason").value.trim();
  let until = null;
  const unblock = p.kind === "unblock" || p.kind === "haviki-unblock";
  if (!unblock) {
    if (text.length < 5) return fail(ID_ERROR.reason_required);
    const d = $("id-dialog-dur").value;
    if (d === "date") {
      if (!$("id-dialog-date").value) return fail("Bitte ein Datum wählen.");
      until = new Date(`${$("id-dialog-date").value}T23:59:59`).toISOString();
    } else if (d) until = new Date(Date.now() + Number(d) * 86400000).toISOString();
  }
  const btn = $("id-dialog-confirm");
  btn.disabled = true;
  try {
    if (p.kind === "haviki-block") await rpc("admin_haviki_block", { p_user_id: p.user.user_id, p_reason: text, p_until: until });
    else if (p.kind === "haviki-unblock") await rpc("admin_haviki_unblock", { p_user_id: p.user.user_id, p_note: text || null });
    else await invokeFunction("admin-haviko-id", unblock
      ? { action: "unblock", user_id: p.user.user_id, note: text || null }
      : { action: "block", user_id: p.user.user_id, reason: text, until });
    $("id-dialog").close();
    await idShowUser(p.user.user_id);
    idLoadList();
  } catch (e) { fail(idErrorText(e)); }
  finally { btn.disabled = false; }
});

/* ---------- Icons und Bilder (Kategorie-Icons, App-Icons, App-Vorschaubilder) ---------- */
// Überschreibungen aus admin_catalog_branding_list; Ändern über die Edge Function admin-catalog-branding
// (prüft und speichert Bilder; Studio, HAVIKO Apps und die Studio-App lesen über die RPC haviko_catalog_branding).
const BR_CATEGORIES = [["web", "Web und Verkauf", "web"], ["office", "Büro und Organisation", "office"], ["learn", "Lernen", "education"],
  ["creative", "Kreativ", "creative"], ["tools", "Werkzeuge", "essentials"], ["ai", "Künstliche Intelligenz", "ai"]];
const BR_THUMB_BASE = "https://studio.haviko.de/img/thumbs/";
const BR_URL_RE = /^https:\/\/dlapwemckfhxklytbqkk\.supabase\.co\/storage\/v1\/object\/public\/haviko-branding\/(category|app)\/[a-z0-9-]+\/(icon|thumb)-[0-9a-f-]{36}\.(png|jpg|webp)$/;
const br = { view: "app", rows: [], item: null, tab: "icon", pick: null, upload: null };
const brIcons = () => window.HAVIKO_CATALOG_ICONS || {};
const brSvg = (name, size = 28) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${brIcons()[name] || brIcons().studio || ""}</svg>`;
const brSafe = (u) => (typeof u === "string" && BR_URL_RE.test(u) ? u : "");
const BR_ERR = {
  format: "Das Bild konnte nicht gelesen werden. Bitte PNG, JPEG oder WebP verwenden.", too_large: "Das Bild ist größer als 1 MB.",
  icon_shape: "Das Icon muss quadratisch und mindestens 64 Pixel groß sein.", thumb_shape: "Das Vorschaubild muss im Format 16:9 und mindestens 480 Pixel breit sein.",
  invalid_icon: "Dieses Icon gibt es nicht.", invalid_url: "Das hat nicht geklappt. Bitte erneut versuchen.", storage: "Das Bild konnte gerade nicht gespeichert werden. Bitte gleich noch einmal versuchen."
};

function brItems() {
  const over = new Map(br.rows.map((r) => [`${r.kind}:${r.key}`, r]));
  if (br.view === "category") return BR_CATEGORIES.map(([key, name, icon]) => ({ kind: "category", key, name, icon, over: over.get(`category:${key}`) || null }));
  return pf.products.filter((p) => p.category !== "gastro").map((p) => ({ kind: "app", key: p.key, name: p.name, icon: p.icon || "studio", status: p.status, over: over.get(`app:${p.key}`) || null }));
}

function brIconHTML(item, size = 28) {
  const url = brSafe(item.over?.icon_url);
  if (url) return `<img src="${escapeAttr(url)}" alt="" width="${size}" height="${size}" decoding="async">`;
  return brSvg(item.over?.icon_name || item.icon, size * 0.62);
}

function brThumbHTML(item) {
  const url = brSafe(item.over?.thumb_url) || `${BR_THUMB_BASE}${encodeURIComponent(item.key)}.webp`;
  return `<img src="${escapeAttr(url)}" alt="" loading="lazy" decoding="async" data-br-thumb>`;
}
function brBindThumbs(root) {
  root.querySelectorAll("img[data-br-thumb]").forEach((img) => img.addEventListener("error", () => {
    img.replaceWith(Object.assign(document.createElement("span"), { className: "br-thumb-none", textContent: "Standard-Vorschaubild" }));
  }, { once: true }));
}

async function renderPfBranding() {
  br.rows = await rpc("admin_catalog_branding_list") || [];
  const items = brItems();
  const changed = items.filter((i) => i.over).length;
  $("pf-content").innerHTML = `
    <div class="br-head">
      <div class="segmented" id="br-seg" role="group" aria-label="Art">
        <button class="seg-btn${br.view === "app" ? " active" : ""}" data-br="app">Apps</button>
        <button class="seg-btn${br.view === "category" ? " active" : ""}" data-br="category">Kategorien</button>
      </div>
      <p class="muted">${changed ? `${secNum(changed)} ${changed === 1 ? "Eintrag weicht" : "Einträge weichen"} vom Standard ab.` : "Alle Icons und Bilder sind im Standard."} Änderungen erscheinen in Studio, auf den App-Seiten und in der Studio-App nach wenigen Minuten.</p>
    </div>
    <div class="br-list">${items.map((it, i) => `
      <article class="br-card${it.over ? " is-custom" : ""}">
        <div class="br-card-top">
          <span class="br-ic">${brIconHTML(it, 44)}</span>
          <span class="br-name"><b>${escapeHTML(it.name)}</b><small class="muted">${escapeHTML(it.key)}${it.over ? ` · geändert ${escapeHTML(fmtDate(it.over.updated_at))}` : ""}</small></span>
        </div>
        ${it.kind === "app" ? `<div class="br-thumb">${brThumbHTML(it)}</div>` : ""}
        <div class="appeal-actions">
          <button class="secondary small" data-br-edit="${i}" data-br-tab="icon">Icon ändern</button>
          ${it.kind === "app" ? `<button class="secondary small" data-br-edit="${i}" data-br-tab="thumb">Vorschaubild ändern</button>` : ""}
        </div>
      </article>`).join("")}</div>`;
  brBindThumbs($("pf-content"));
  $("pf-content").querySelectorAll("#br-seg .seg-btn").forEach((b) => b.addEventListener("click", () => { br.view = b.dataset.br; renderPfBranding().catch(brListError); }));
  $("pf-content").querySelectorAll("[data-br-edit]").forEach((b) => b.addEventListener("click", () => brOpen(items[Number(b.dataset.brEdit)], b.dataset.brTab)));
}
function brListError(error) { $("pf-error").textContent = modErrorText(error); $("pf-error").classList.remove("hidden"); }

function brOpen(item, tab) {
  br.item = item; br.tab = tab; br.pick = null; br.upload = null;
  $("br-dialog-title").textContent = `${item.name}: ${tab === "thumb" ? "Vorschaubild" : "Icon"} ändern`;
  $("br-tabs").classList.toggle("hidden", item.kind !== "app");
  brRenderDialog();
  $("br-dialog").showModal();
}

function brRenderDialog() {
  const it = br.item, thumb = br.tab === "thumb";
  document.querySelectorAll("#br-tabs .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.brTab === br.tab));
  $("br-dialog").classList.toggle("is-thumb", thumb);
  $("br-icon-pane").classList.toggle("hidden", thumb);
  $("br-file-hint").textContent = thumb ? "PNG, JPEG oder WebP, höchstens 1 MB. Wird auf 16:9 zugeschnitten." : "PNG, JPEG oder WebP, höchstens 1 MB. Wird quadratisch zugeschnitten.";
  $("br-file").value = "";
  $("br-error").classList.add("hidden");
  $("br-before").innerHTML = thumb ? brThumbHTML(it) : `<span class="br-ic big">${brIconHTML(it, 72)}</span>`;
  brBindThumbs($("br-before"));
  if (br.upload) $("br-after").innerHTML = `<img src="${br.upload}" alt="">`;
  else if (!thumb && br.pick) $("br-after").innerHTML = `<span class="br-ic big">${brSvg(br.pick, 44)}</span>`;
  else $("br-after").innerHTML = `<span class="br-thumb-none">${thumb ? "Bild hochladen" : "Icon wählen oder Bild hochladen"}</span>`;
  if (!thumb) {
    const current = it.over?.icon_url ? null : it.over?.icon_name || it.icon;
    $("br-grid").innerHTML = (window.HAVIKO_CATALOG_PICK || []).map((n) => `<button type="button" class="br-opt${n === (br.pick || current) ? " sel" : ""}" role="option" aria-selected="${n === br.pick}" data-br-pick="${escapeAttr(n)}" title="${escapeAttr(n)}">${brSvg(n, 22)}</button>`).join("");
    $("br-grid").querySelectorAll("[data-br-pick]").forEach((b) => b.addEventListener("click", () => { br.pick = b.dataset.brPick; br.upload = null; brRenderDialog(); }));
  }
  const hasOverride = thumb ? !!it.over?.thumb_url : !!(it.over?.icon_name || it.over?.icon_url);
  $("br-reset").classList.toggle("hidden", !hasOverride);
  $("br-save").disabled = !(br.upload || (!thumb && br.pick));
}

// Zuschneiden im Browser: Icon quadratisch (512 px), Vorschaubild 16:9 (bis 1600 x 900), als WebP bzw. PNG
async function brCrop(file, thumb) {
  if (!["image/png", "image/jpeg", "image/webp"].includes(file.type)) throw new Error(BR_ERR.format);
  if (file.size > 1024 * 1024) throw new Error(BR_ERR.too_large);
  const bitmap = await createImageBitmap(file).catch(() => { throw new Error(BR_ERR.format); });
  const ratio = thumb ? 16 / 9 : 1;
  let sw = bitmap.width, sh = Math.round(sw / ratio);
  if (sh > bitmap.height) { sh = bitmap.height; sw = Math.round(sh * ratio); }
  const outW = thumb ? Math.min(1600, sw) : Math.min(512, sw), outH = Math.round(outW / ratio);
  if (thumb ? outW < 480 : outW < 64) throw new Error(thumb ? BR_ERR.thumb_shape : BR_ERR.icon_shape);
  const canvas = Object.assign(document.createElement("canvas"), { width: outW, height: outH });
  canvas.getContext("2d").drawImage(bitmap, (bitmap.width - sw) / 2, (bitmap.height - sh) / 2, sw, sh, 0, 0, outW, outH);
  for (const q of [0.9, 0.8, 0.7, 0.6]) {
    const url = canvas.toDataURL("image/webp", q);
    const out = url.startsWith("data:image/webp") ? url : canvas.toDataURL(thumb ? "image/jpeg" : "image/png", q);
    if (out.length * 0.75 <= 1024 * 1024) return out;
  }
  throw new Error(BR_ERR.too_large);
}

async function brSend(body) {
  try { return await invokeFunction("admin-catalog-branding", body); }
  catch (error) { throw new Error(BR_ERR[error.message] || modErrorText(error)); }
}

async function brAfterSave(text) {
  $("br-dialog").close();
  sec.audit = null;
  await renderPfBranding().catch(brListError);
  const note = document.createElement("p");
  note.className = "sec-flash"; note.setAttribute("role", "status"); note.textContent = text;
  $("pf-content").prepend(note);
  setTimeout(() => note.remove(), 5000);
}

document.querySelectorAll("#br-tabs .seg-btn").forEach((b) => b.addEventListener("click", () => { br.tab = b.dataset.brTab; br.pick = null; br.upload = null; brRenderDialog(); }));
$("br-cancel").addEventListener("click", () => $("br-dialog").close());
$("br-file").addEventListener("change", async () => {
  const file = $("br-file").files?.[0];
  if (!file) return;
  $("br-error").classList.add("hidden");
  try { br.upload = await brCrop(file, br.tab === "thumb"); br.pick = null; brRenderDialog(); }
  catch (error) { $("br-error").textContent = error.message; $("br-error").classList.remove("hidden"); }
});
$("br-save").addEventListener("click", async () => {
  const it = br.item, button = $("br-save");
  button.disabled = true;
  try {
    if (br.upload) await brSend({ action: "upload", kind: it.kind, key: it.key, target: br.tab, image: br.upload });
    else await brSend({ action: "set_icon", kind: it.kind, key: it.key, icon: br.pick });
    await brAfterSave("Gespeichert. Die Änderung steht im Audit-Log.");
  } catch (error) {
    $("br-error").textContent = error.message; $("br-error").classList.remove("hidden"); button.disabled = false;
  }
});
$("br-reset").addEventListener("click", async () => {
  const it = br.item;
  if (!confirm(`${br.tab === "thumb" ? "Vorschaubild" : "Icon"} von ${it.name} auf den Standard zurücksetzen?`)) return;
  try {
    await brSend({ action: "reset", kind: it.kind, key: it.key, target: br.tab });
    await brAfterSave("Auf Standard zurückgesetzt. Die Änderung steht im Audit-Log.");
  } catch (error) { $("br-error").textContent = error.message; $("br-error").classList.remove("hidden"); }
});

function pfPackagesOf(key) {
  return pf.links.filter((l) => l.product_key === key).map((l) => pf.packages.find((p) => p.key === l.package_key)?.name || l.package_key);
}

function renderPfProducts() {
  const q = $("pf-search").value.trim().toLowerCase(), st = $("pf-status").value;
  const rows = pf.products.filter((p) => (!st || p.status === st) && (!q || `${p.key} ${p.name} ${p.host || ""} ${p.category}`.toLowerCase().includes(q)));
  $("pf-content").innerHTML = `<p class="muted">Statusänderungen gelten sofort für Zugänge und Auswertungen und stehen im Audit-Log. Hinweis: Studio und die App-Seiten lesen den Status noch aus <code>products.js</code>; nach einer Änderung hier bitte auch dort anpassen (oder mir Bescheid geben).</p>` +
    (rows.length ? `<div class="web-table pf"><div class="web-row web-head pf-prod"><span>Produkt</span><span>Bereich</span><span>Phase</span><span>Zugang</span><span>Pakete</span><span>Status</span></div>` + rows.map((p) => `
    <div class="web-row pf-prod">
      <span><b>${escapeHTML(p.name)}</b> <small class="muted">${escapeHTML(p.key)}</small>${p.host ? `<br><a href="https://${escapeAttr(p.host)}/" target="_blank" rel="noopener">${escapeHTML(p.host)}</a>` : ""}</span>
      <span>${escapeHTML(p.category)}</span>
      <span>${p.phase ?? "–"}</span>
      <span>${p.access_model === "restaurant" ? "Restaurant" : "Konto"}${p.free_access ? `<br><small class="muted">kostenlos</small>` : ""}</span>
      <span><small>${escapeHTML(pfPackagesOf(p.key).join(", ") || "–")}</small></span>
      <span><select class="pf-select" data-pstatus="${escapeAttr(p.key)}" aria-label="Status von ${escapeAttr(p.name)}">${Object.entries(PF_STATUS).map(([k, t]) => `<option value="${k}"${k === p.status ? " selected" : ""}>${t}</option>`).join("")}</select></span>
    </div>`).join("") + `</div>` : `<p class="muted">Keine Produkte gefunden.</p>`);
  $("pf-content").querySelectorAll("[data-pstatus]").forEach((el) => el.addEventListener("change", async () => {
    const p = pf.products.find((x) => x.key === el.dataset.pstatus);
    if (!confirm(`${p.name}: Status von „${PF_STATUS[p.status]}“ auf „${PF_STATUS[el.value]}“ ändern?`)) { el.value = p.status; return; }
    try { await rpc("admin_haviko_set_product_status", { p_key: p.key, p_status: el.value }); p.status = el.value; loadPlatform(); }
    catch (e) { alert(e.message); el.value = p.status; }
  }));
}

function renderPfPackages() {
  $("pf-content").innerHTML = pf.packages.map((pk) => {
    const apps = pf.links.filter((l) => l.package_key === pk.key).map((l) => ({ ...l, p: pf.products.find((x) => x.key === l.product_key) })).filter((x) => x.p);
    return `<div class="pf-pack"><div class="pf-pack-head"><b>${escapeHTML(pk.name)}</b> <small class="muted">${escapeHTML(pk.host || pk.key)}</small> <span class="badge status-${PF_BADGE[pk.status]}">${PF_STATUS[pk.status]}</span>
        <small class="muted">${apps.filter((a) => a.p.status === "live").length} von ${apps.length} Apps verfügbar</small></div>
      <div class="pf-chips">${apps.map((a) => `<span class="pf-chip pf-${a.p.status}">${escapeHTML(a.p.name)}${a.in_free_tier ? ` <small>frei</small>` : ""}</span>`).join("")}</div></div>`;
  }).join("") || `<p class="muted">Keine Pakete.</p>`;
}

function renderPfAccess() {
  const accountProducts = pf.products.filter((p) => p.access_model === "account");
  $("pf-content").innerHTML = `<div class="pf-access">
    <form id="pf-find" class="pf-find"><input id="pf-query" type="search" placeholder="Exakte E-Mail, haviko. ID (HV-…) oder Konto-ID" autocomplete="off" required>
      <button class="primary small" type="submit">Konto suchen</button></form>
    <p class="muted">Gesucht wird nur exakt (keine Teilsuche). Jede Suche steht im Audit-Log.</p>
    <div id="pf-user"></div>
    <h3 class="pf-h">Zuletzt vergebene Zugänge</h3><div id="pf-recent"><p class="muted">Lädt …</p></div></div>`;
  $("pf-find").addEventListener("submit", async (e) => {
    e.preventDefault();
    const q = $("pf-query").value.trim();
    try {
      let users;
      try { users = await rpc("admin_haviko_find_user", { p_query: q }); }
      catch (err) {
        if (missingFn(err) && /^[0-9a-f-]{36}$/i.test(q)) users = [{ user_id: q, email: null, haviko_id: null, display_name: null }];
        else throw err;
      }
      if (!users?.length) { $("pf-user").innerHTML = `<div class="sec-card sec-empty-card" data-illu="no-results"><p>Kein Konto gefunden.</p></div>`; return; }
      pf.user = users[0];
      renderPfUser(accountProducts);
    } catch (err) { $("pf-user").innerHTML = `<p class="form-error">${escapeHTML(missingFn(err) ? PF_MIGRATION + " Bis dahin geht nur die Konto-ID." : err.message)}</p>`; }
  });
  rpc("admin_haviko_recent_entitlements", { p_limit: 50 }).then((rows) => {
    $("pf-recent").innerHTML = rows?.length ? pfEntTable(rows, true) : `<p class="muted">Noch keine Zugänge vergeben.</p>`;
    pfBindRevoke($("pf-recent"));
  }).catch((err) => { $("pf-recent").innerHTML = `<p class="muted">${escapeHTML(missingFn(err) ? PF_MIGRATION : err.message)}</p>`; });
}

function pfEntTable(rows, withUser) {
  const name = (r) => r.product_key ? (pf.products.find((p) => p.key === r.product_key)?.name || r.product_key) : `Paket ${pf.packages.find((p) => p.key === r.package_key)?.name || r.package_key}`;
  return `<div class="web-table"><div class="web-row web-head pf-ent${withUser ? " u" : ""}">${withUser ? "<span>Konto</span>" : ""}<span>Zugang</span><span>Quelle</span><span>Gültig bis</span><span>Notiz</span><span>Status</span></div>` + rows.map((r) => `
    <div class="web-row pf-ent${withUser ? " u" : ""}">${withUser ? `<span><small>${escapeHTML(r.email || r.user_id)}</small></span>` : ""}
      <span><b>${escapeHTML(name(r))}</b><br><small class="muted">${r.tier === "free" ? "Kostenlose Stufe" : "Voll"}</small></span>
      <span>${escapeHTML(PF_SOURCE[r.source] || r.source)}</span>
      <span>${r.valid_until ? fmtDate(r.valid_until) : "unbegrenzt"}</span>
      <span><small>${escapeHTML(r.note || "")}</small></span>
      <span>${r.revoked_at ? `<span class="badge status-rejected">Entzogen</span>` : `<button class="danger small" data-revoke="${escapeAttr(r.id)}">Entziehen</button>`}</span>
    </div>`).join("") + `</div>`;
}

function pfBindRevoke(scope) {
  scope.querySelectorAll("[data-revoke]").forEach((b) => b.addEventListener("click", async () => {
    const note = prompt("Zugang entziehen. Grund (bleibt im Audit-Log):");
    if (note === null) return;
    try { await rpc("admin_haviko_revoke", { p_entitlement_id: b.dataset.revoke, p_note: note.trim() || null }); if (pf.user) renderPfUser(); else renderPfAccess(); }
    catch (e) { alert(e.message); }
  }));
}

async function renderPfUser(accountProducts = pf.products.filter((p) => p.access_model === "account")) {
  const u = pf.user;
  $("pf-user").innerHTML = `<div class="pf-usercard"><div><b>${escapeHTML(u.display_name || u.email || "Konto")}</b><br><small class="muted">${escapeHTML([u.email, u.haviko_id, u.user_id].filter(Boolean).join(" · "))}</small>${u.created_at ? `<br><small class="muted">Seit ${fmtDate(u.created_at)}${u.last_sign_in_at ? ` · zuletzt angemeldet ${fmtDate(u.last_sign_in_at)}` : ""}</small>` : ""}</div></div>
    <form id="pf-grant" class="pf-grant">
      <label>Zugang<select id="pf-g-what" required><optgroup label="Produkte">${accountProducts.map((p) => `<option value="p:${escapeAttr(p.key)}">${escapeHTML(p.name)}</option>`).join("")}</optgroup><optgroup label="Pakete">${pf.packages.map((p) => `<option value="k:${escapeAttr(p.key)}">${escapeHTML(p.name)}</option>`).join("")}</optgroup></select></label>
      <label>Stufe<select id="pf-g-tier"><option value="full">Voll</option><option value="free">Kostenlose Stufe</option></select></label>
      <label>Gültig bis<input id="pf-g-until" type="date"></label>
      <label class="grow">Notiz<input id="pf-g-note" maxlength="200" placeholder="z. B. Testzugang, Support-Fall"></label>
      <button class="primary small" type="submit">Zugang geben</button>
    </form><div id="pf-ents"><p class="muted">Lädt …</p></div>`;
  $("pf-grant").addEventListener("submit", async (e) => {
    e.preventDefault();
    const [kind, key] = $("pf-g-what").value.split(":");
    const until = $("pf-g-until").value ? new Date(`${$("pf-g-until").value}T23:59:59`).toISOString() : null;
    const label = $("pf-g-what").selectedOptions[0].textContent;
    if (!confirm(`${label} für ${u.email || u.user_id} freigeben${until ? ` bis ${$("pf-g-until").value}` : " (unbegrenzt)"}?`)) return;
    try {
      await rpc("admin_haviko_grant", { p_user_id: u.user_id, p_product_key: kind === "p" ? key : null, p_package_key: kind === "k" ? key : null, p_tier: $("pf-g-tier").value, p_valid_until: until, p_note: $("pf-g-note").value.trim() || null });
      renderPfUser(accountProducts);
    } catch (err) { alert(err.message); }
  });
  try {
    const rows = await rpc("admin_haviko_entitlements", { p_user_id: u.user_id });
    $("pf-ents").innerHTML = rows?.length ? pfEntTable(rows, false) : `<p class="muted">Dieses Konto hat noch keine vergebenen Zugänge. Kostenlose Apps sind ohnehin für alle offen.</p>`;
    pfBindRevoke($("pf-ents"));
  } catch (err) { $("pf-ents").innerHTML = `<p class="form-error">${escapeHTML(err.message)}</p>`; }
}

async function renderPfFlags() {
  $("pf-content").innerHTML = `<form id="pf-newflag" class="pf-grant">
      <label>Schlüssel<input id="pf-f-key" required pattern="[a-z][a-z0-9_.\\-]{1,59}" placeholder="z. B. studio.neue_startseite"></label>
      <label class="grow">Beschreibung<input id="pf-f-desc" maxlength="300"></label>
      <label>Länder<input id="pf-f-cc" placeholder="leer = alle, z. B. DE, AT"></label>
      <label class="pf-inline"><input id="pf-f-on" type="checkbox"> an</label>
      <button class="primary small" type="submit">Flag speichern</button></form>
    <div id="pf-flaglist"><p class="muted">Lädt …</p></div>`;
  const parseCc = (v) => v.split(/[\s,;]+/).map((x) => x.trim().toUpperCase()).filter(Boolean);
  $("pf-newflag").addEventListener("submit", async (e) => {
    e.preventDefault();
    const cc = parseCc($("pf-f-cc").value);
    if (cc.some((c) => !/^[A-Z]{2}$/.test(c))) { alert("Länder bitte als zweistellige Codes, z. B. DE, AT, CH."); return; }
    try { await rpc("admin_haviko_set_flag", { p_key: $("pf-f-key").value.trim(), p_enabled: $("pf-f-on").checked, p_countries: cc, p_description: $("pf-f-desc").value.trim() || null }); renderPfFlags(); }
    catch (err) { alert(err.message); }
  });
  try {
    const flags = await rpc("admin_haviko_flags");
    $("pf-flaglist").innerHTML = flags?.length ? `<div class="web-table"><div class="web-row web-head pf-flag"><span>Flag</span><span>Länder</span><span>Einzelregeln</span><span>Geändert</span><span>An</span></div>` + flags.map((f) => `
      <div class="web-row pf-flag"><span><b>${escapeHTML(f.key)}</b>${f.description ? `<br><small class="muted">${escapeHTML(f.description)}</small>` : ""}</span>
        <span>${escapeHTML(f.countries?.length ? f.countries.join(", ") : "alle")}</span>
        <span><button class="secondary small" data-ovr="${escapeAttr(f.key)}">${f.overrides} anzeigen</button></span>
        <span>${fmtDate(f.updated_at)}</span>
        <span><label class="flag"><input type="checkbox" data-fon="${escapeAttr(f.key)}" ${f.enabled ? "checked" : ""} aria-label="${escapeAttr(f.key)} an"></label></span></div>
      <div class="pf-ovr hidden" id="ovr-${escapeAttr(f.key)}"></div>`).join("") + `</div>` : `<p class="muted">Noch keine Flags angelegt.</p>`;
    $("pf-flaglist").querySelectorAll("[data-fon]").forEach((el) => el.addEventListener("change", async () => {
      const f = flags.find((x) => x.key === el.dataset.fon);
      if (!confirm(`Flag ${f.key} ${el.checked ? "einschalten" : "ausschalten"}?`)) { el.checked = !el.checked; return; }
      try { await rpc("admin_haviko_set_flag", { p_key: f.key, p_enabled: el.checked, p_countries: f.countries || [], p_description: f.description || null }); }
      catch (err) { alert(err.message); el.checked = !el.checked; }
    }));
    $("pf-flaglist").querySelectorAll("[data-ovr]").forEach((b) => b.addEventListener("click", () => pfOverrides(b.dataset.ovr)));
  } catch (err) {
    $("pf-flaglist").innerHTML = `<p class="muted">${escapeHTML(missingFn(err) ? PF_MIGRATION + " Neue Flags lassen sich oben trotzdem schon anlegen." : err.message)}</p>`;
  }
}

async function pfOverrides(key) {
  const box = document.getElementById(`ovr-${key}`);
  box.classList.toggle("hidden");
  if (box.classList.contains("hidden")) return;
  const draw = async () => {
    const rows = await rpc("admin_haviko_flag_overrides", { p_key: key }).catch(() => []);
    box.innerHTML = `${rows.length ? rows.map((o) => `<div class="pf-ovr-row"><span>${escapeHTML({ user: "Konto", restaurant: "Restaurant", workspace: "Workspace" }[o.scope] || o.scope)}</span><code>${escapeHTML(o.scope_id)}</code><span>${o.enabled ? "an" : "aus"}</span><button class="secondary small" data-del="${escapeAttr(o.scope)}|${escapeAttr(o.scope_id)}">Entfernen</button></div>`).join("") : `<p class="muted">Keine Einzelregeln.</p>`}
      <form class="pf-grant pf-ovr-add"><select aria-label="Bereich"><option value="user">Konto</option><option value="restaurant">Restaurant</option><option value="workspace">Workspace</option></select>
        <input placeholder="ID (UUID)" required pattern="[0-9a-fA-F-]{36}"><select aria-label="Wert"><option value="true">an</option><option value="false">aus</option></select><button class="primary small" type="submit">Regel hinzufügen</button></form>`;
    box.querySelectorAll("[data-del]").forEach((b) => b.addEventListener("click", async () => {
      const [scope, id] = b.dataset.del.split("|");
      try { await rpc("admin_haviko_set_flag_override", { p_key: key, p_scope: scope, p_scope_id: id, p_enabled: null }); draw(); } catch (e) { alert(e.message); }
    }));
    const form = box.querySelector("form");
    form.addEventListener("submit", async (e) => {
      e.preventDefault();
      const [scope, id, val] = [form.elements[0].value, form.elements[1].value.trim(), form.elements[2].value === "true"];
      try { await rpc("admin_haviko_set_flag_override", { p_key: key, p_scope: scope, p_scope_id: id, p_enabled: val }); draw(); } catch (err) { alert(err.message); }
    });
  };
  box.innerHTML = `<p class="muted">Lädt …</p>`;
  draw();
}

document.querySelectorAll("#pf-seg .seg-btn").forEach((b) => b.addEventListener("click", () => { pf.view = b.dataset.pf; pf.user = null; loadPlatform(); }));
$("pf-refresh").addEventListener("click", () => loadPlatform());
$("pf-status").addEventListener("change", () => renderPfProducts());
$("pf-search").addEventListener("input", () => { clearTimeout(pf.timer); pf.timer = setTimeout(renderPfProducts, 150); });

// --- Sicherheit (Security Center): Übersicht, Ereignisse, Sperren, Audit-Log, Kostenwarnungen ---
// Daten nur über die admin_security_*-Funktionen (Super-Admin; mit A-04 zusätzlich zweiter Faktor).
// Konten erscheinen nur als HAVIKO-ID-Nummer oder Kürzel, Rate-Limit-Schlüssel kommen bereits gekürzt vom Server.
const sec = { view: "overview", range: "d7", metric: "moderation", overview: null, token: 0, offset: 0,
  audit: null, auditPage: 0, timer: null, resizeTimer: null, flashTimer: null, release: null };
const SEC_PAGE = 50;
const SEC_SETUP = "Das Security Center wird gerade eingerichtet. Bitte später erneut öffnen.";
const SEC_TYPE = { moderation: "Prüf-KI", lock: "Sperre", device: "Gerätewechsel", report: "Restaurant-Meldung", review: "Bewertung" };
const SEC_TYPE_ICON = { moderation: "shield", lock: "lock", device: "phone", report: "flag", review: "star" };
const SEC_AREA = { login: "Anmeldung", moderation: "Prüf-KI", ai_chat: "KI-Chat", email: "E-Mail-Versand", restaurants: "Restaurants", other: "Sonstiges" };
const SEC_KEY_KIND = { email: "E-Mail", ip: "IP-Adresse", account: "Konto", code: "Kennung", none: "ohne Schlüssel" };
const SEC_KIND = { text: "Text", image: "Bild" };
const SEC_TARGET = { rate_limit: "Ratenbegrenzung", site: "Website", domain: "Domain", plan_feature: "Tarif-Funktion", haviko_product: "Produkt",
  haviko_entitlement: "Zugang", haviko_flag: "Flag", auth_user: "Konto", security_settings: "Security Center",
  haviko_short: "haviko. Short", haviko_links: "haviko. Links", haviko_events: "haviko. Events", image_review: "Bildprüfung",
  catalog_app: "App-Icon", catalog_category: "Kategorie-Icon", haviko_id: "haviko. ID", domain_block: "Domain-Sperrliste", haviki: "Haviki" };
const SEC_SOURCE = { files: "Datei", attach: "Bild-Upload", forms: "Formular", business: "Restaurant-Inhalt" };
const SEC_CATEGORY = {
  sexual: "Sexuelle Inhalte", "sexual/minors": "Sexuelle Inhalte mit Minderjährigen", harassment: "Belästigung",
  "harassment/threatening": "Belästigung mit Drohung", hate: "Hass", "hate/threatening": "Hass mit Drohung",
  illicit: "Illegale Inhalte", "illicit/violent": "Illegale Inhalte mit Gewalt", "self-harm": "Selbstverletzung",
  "self-harm/intent": "Selbstverletzung (Absicht)", "self-harm/instructions": "Selbstverletzung (Anleitung)",
  violence: "Gewalt", "violence/graphic": "Drastische Gewalt", flagged: "Sonstiger Verstoß", unknown: "Ohne Angabe"
};
const SEC_APP = { account: "Profilbild", business: "Business", gastportal: "Gastportal", unknown: "Ohne App" };
const SEC_STATUS = {
  device: { pending: ["Offen", "pending"], approved: ["Bestätigt", "approved"], denied: ["Abgelehnt", "rejected"], expired: ["Abgelaufen", "none"], used: ["Abgeschlossen", "approved"] },
  report: { pending: ["Wird geprüft", "pending"], reviewed: ["Geprüft", "approved"], dismissed: ["Verworfen", "none"] },
  review: { pending: ["Offen", "pending"], manual_review: ["Manuelle Prüfung", "pending"], dismissed: ["Verworfen", "none"], hidden: ["Ausgeblendet", "rejected"], under_review: ["Wird geprüft", "pending"] }
};
const SEC_METRIC = {
  moderation: ["Ablehnungen", "Prüf-KI-Ablehnungen", "Ablehnung", "Ablehnungen"],
  locks: ["Sperren", "Sperren", "Sperre", "Sperren"],
  accounts: ["haviko. IDs", "Neue haviko. IDs", "neue haviko. ID", "neue haviko. IDs"],
  reports: ["Meldungen", "Meldungen", "Meldung", "Meldungen"],
  devices: ["Gerätewechsel", "Gerätewechsel-Anfragen", "Anfrage", "Anfragen"]
};
const SEC_ICON = {
  shield: '<path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-3z"/>',
  check: '<path d="M12 3l7 3v6c0 4.5-3 7.5-7 9-4-1.5-7-4.5-7-9V6l7-3z"/><path d="M9 12l2 2 4-4"/>',
  lock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/>',
  unlock: '<rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 7.6-1.8"/>',
  phone: '<rect x="7" y="2.5" width="10" height="19" rx="2"/><path d="M11 18h2"/>',
  flag: '<path d="M5 21V4"/><path d="M5 4h12l-2.5 4.5L17 13H5"/>',
  star: '<path d="M12 3.5l2.6 5.3 5.9.9-4.3 4.1 1 5.8L12 16.9l-5.2 2.7 1-5.8-4.3-4.1 5.9-.9z"/>',
  alert: '<path d="M10.3 4.2L2.6 18a2 2 0 0 0 1.7 3h15.4a2 2 0 0 0 1.7-3L13.7 4.2a2 2 0 0 0-3.4 0z"/><path d="M12 9.5v4.5"/><path d="M12 17.5h.01"/>',
  user: '<circle cx="12" cy="8" r="4"/><path d="M4.5 21c1.4-3.8 4.3-5.8 7.5-5.8s6.1 2 7.5 5.8"/>',
  inbox: '<path d="M3 13.5L6 5h12l3 8.5V19a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/><path d="M3 13.5h5l1.5 3h5l1.5-3h5"/>',
  database: '<ellipse cx="12" cy="5.5" rx="8" ry="3"/><path d="M4 5.5v13c0 1.7 3.6 3 8 3s8-1.3 8-3v-13"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/>',
  chip: '<rect x="6" y="6" width="12" height="12" rx="2"/><path d="M9.5 2.5v3.5M14.5 2.5v3.5M9.5 18v3.5M14.5 18v3.5M2.5 9.5H6M2.5 14.5H6M18 9.5h3.5M18 14.5h3.5"/>',
  arrow: '<path d="M5 12h14"/><path d="M13 6l6 6-6 6"/>',
  mail: '<rect x="3" y="5" width="18" height="14" rx="2.5"/><path d="M3.8 7l8.2 6 8.2-6"/>',
  bell: '<path d="M6 16V11a6 6 0 0 1 12 0v5l1.5 2h-15z"/><path d="M10 20.5a2.2 2.2 0 0 0 4 0"/>'
};
const secIcon = (name, size = 16) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" aria-hidden="true" focusable="false" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">${SEC_ICON[name] || ""}</svg>`;
const secNum = (n) => Number(n || 0).toLocaleString("de-DE");
const secPct = (x, digits = 0) => `${(Number(x || 0) * 100).toLocaleString("de-DE", { maximumFractionDigits: digits })} %`;
function secSize(bytes) {
  const b = Number(bytes || 0), mb = b / 1048576;
  if (mb >= 1024) return `${(mb / 1024).toLocaleString("de-DE", { maximumFractionDigits: 1 })} GB`;
  if (mb >= 1) return `${mb.toLocaleString("de-DE", { maximumFractionDigits: mb >= 100 ? 0 : 1 })} MB`;
  return `${Math.round(b / 1024).toLocaleString("de-DE")} KB`;
}
function secUntil(date) {
  const min = Math.round((new Date(date) - Date.now()) / 60000);
  if (min <= 0) return "läuft ab";
  if (min < 60) return `noch ${min} Min.`;
  const h = Math.round(min / 60);
  return h < 48 ? `noch ${h} Std.` : `noch ${Math.round(h / 24)} Tage`;
}
const secWhen = (d) => (d ? new Date(d).toLocaleString("de-DE", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }) : "–");
const secApp = (key) => (key ? SEC_APP[key] || key.charAt(0).toUpperCase() + key.slice(1) : "–");
const secBadge = (group, status) => { const [label, cls] = SEC_STATUS[group]?.[status] || [status || "–", "none"]; return `<span class="badge status-${cls}">${escapeHTML(label)}</span>`; };

function secError(error) {
  let text = error?.message || "Das hat nicht geklappt.";
  if (missingFn(error)) text = SEC_SETUP;
  else if (/Access denied/i.test(text)) text = "Kein Zugriff. Bitte abmelden und mit dem Code aus der Authenticator-App neu anmelden.";
  else if (error?.status === 401) text = "Die Anmeldung ist abgelaufen. Bitte neu anmelden.";
  $("sec-error").textContent = text;
  $("sec-error").classList.remove("hidden");
}

function secFlash(text) {
  clearTimeout(sec.flashTimer);
  $("sec-flash").textContent = text;
  $("sec-flash").classList.remove("hidden");
  sec.flashTimer = setTimeout(() => $("sec-flash").classList.add("hidden"), 5000);
}

/* ---------- Kostenwarnungen (Security Center oben, Startseite, Punkt am Tab) ---------- */
function secAlertCopy(a) {
  if (a.kind === "storage") {
    return {
      title: a.level === "critical" ? `Dateispeicher fast voll: ${secPct(a.value)} belegt` : `Dateispeicher zu ${secPct(a.value)} belegt`,
      short: `Dateispeicher zu ${secPct(a.value)} belegt`,
      text: `${secSize(a.used)} von ${secSize(a.global)} für Dateien in haviko. IDs. ${a.level === "critical"
        ? "Bei 100 % können keine neuen Dateien mehr gesichert werden."
        : `Hinweis ab ${secPct(a.threshold, 1)}, Warnung ab ${secPct(a.critical_at ?? 0.9, 1)}.`}`
    };
  }
  if (a.kind === "moderation") {
    return {
      title: `${a.level === "critical" ? "Sehr viele" : "Viele"} Prüf-KI-Aufrufe: ca. ${secNum(a.value)} in 24 Stunden`,
      short: `ca. ${secNum(a.value)} Prüf-KI-Aufrufe in 24 Stunden`,
      text: `Geschätzter Wert (Untergrenze). ${a.level === "critical" ? "Warnung" : "Hinweis"} ab ${secNum(a.threshold)} pro Tag${a.critical_at ? `, Warnung ab ${secNum(a.critical_at)}` : ""}. Unter Ereignisse und Sperren siehst du, ob einzelne Konten auffallen.`
    };
  }
  return { title: "Kostenwarnung", short: "Kostenwarnung", text: "" };
}

function secSetAlerts(alerts) {
  const list = Array.isArray(alerts) ? alerts : [];
  const level = list.some((a) => a.level === "critical") ? "critical" : list.length ? "warn" : "";
  $("sec-alerts").innerHTML = list.map((a) => {
    const c = secAlertCopy(a);
    return `<div class="sec-alert sec-alert--${a.level === "critical" ? "critical" : "warn"}" role="status"><span class="sec-alert-ic">${secIcon("alert", 18)}</span><div class="sec-alert-t"><b>${escapeHTML(c.title)}</b><span>${escapeHTML(c.text)}</span></div></div>`;
  }).join("");
  const dot = $("sec-tab-dot");
  dot.className = level ? `tab-dot tab-dot--${level}` : "tab-dot hidden";
  const hint = $("sec-home-hint");
  if (!level) {
    hint.className = "sec-alert sec-home hidden";
    hint.innerHTML = "";
    return;
  }
  hint.className = `sec-alert sec-home sec-alert--${level}`;
  hint.innerHTML = `<span class="sec-alert-ic">${secIcon("alert", 18)}</span>
    <div class="sec-alert-t"><b>${list.length === 1 ? "Kostenwarnung" : `${list.length} Kostenwarnungen`}</b><span>${escapeHTML(list.map((a) => secAlertCopy(a).short).join(" · "))}</span></div>
    <button type="button" class="secondary small" id="sec-home-open">Security Center öffnen</button>`;
  $("sec-home-open").addEventListener("click", () => { sec.view = "overview"; showTab("security"); });
}

async function loadSecurityAlerts() {
  secImgLoadCount();
  try { secSetAlerts(await rpc("admin_security_alerts")); }
  catch { secSetAlerts([]); }
}

/* ---------- Kunden-E-Mails (admin_customer_notices, Empfänger maskiert) ---------- */
const MAIL_KIND = { restaurant_suspended: "Restaurant gesperrt", restaurant_unsuspended: "Restaurant-Sperre aufgehoben", restaurant_activated: "Restaurant freigeschaltet",
  restaurant_deactivated: "Freischaltung aufgehoben", appeal_upheld: "Widerspruch abgelehnt", appeal_overturned: "Widerspruch angenommen",
  registration_approved: "Registrierung angenommen", registration_rejected: "Registrierung abgelehnt", feature_locked: "Funktion gesperrt", feature_unlocked: "Funktion freigegeben",
  credentials_changed: "Anmeldedaten geändert", review_removed: "Bewertung entfernt", image_rejected: "Bild abgelehnt", avatar_rejected: "Profilbild abgelehnt",
  site_disabled: "Website gesperrt", site_enabled: "Website entsperrt", domain_removed: "Domain entfernt", content_blocked: "Inhalt gesperrt", content_unblocked: "Inhalt freigegeben",
  access_granted: "Zugang freigeschaltet", access_revoked: "Zugang beendet", id_blocked: "haviko. ID gesperrt", id_unblocked: "haviko. ID entsperrt",
  haviki_blocked: "Haviki gesperrt", haviki_unblocked: "Haviki entsperrt" };
const MAIL_STATUS = { sent: ["Versendet", "approved"], partial: ["Teilweise", "pending"], failed: ["Fehlgeschlagen", "rejected"], pending: ["Wartet", "pending"], sending: ["Wird gesendet", "pending"], skipped: ["Ohne Empfänger", "rejected"] };
function renderSecMails(rows) {
  $("sec-content").innerHTML = rows.length ? `<p class="muted">Die letzten ${secNum(rows.length)} E-Mails an Kundinnen und Kunden nach Admin-Aktionen. Empfänger sind gekürzt.</p>
    <div class="web-table"><div class="web-row web-head mail-row"><span>Zeit</span><span>Typ</span><span>Empfänger</span><span>Bezug</span><span>Status</span></div>` + rows.map((r) => {
      const [label, tone] = MAIL_STATUS[r.status] || [r.status, "pending"];
      const to = (r.recipients_masked || []).join(", ") || (r.recipients ? `${r.recipients} Empfänger` : "–");
      return `<div class="web-row mail-row"><span>${fmtDate(r.created_at)}</span><span>${escapeHTML(MAIL_KIND[r.kind] || r.kind)}</span>
        <span><small>${escapeHTML(to)}</small></span><span><small>${escapeHTML(r.target || "")}</small></span>
        <span><span class="badge status-${tone}">${escapeHTML(label)}</span>${r.error === "no_recipient" ? `<br><small class="muted">Keine E-Mail-Adresse hinterlegt</small>` : ""}</span></div>`;
    }).join("") + `</div>` : `<p class="muted">Noch keine Kunden-E-Mails verschickt.</p>`;
}

/* ---------- Laden und Umschalten ---------- */
function secToolbar() {
  const v = sec.view;
  document.querySelectorAll("#sec-seg .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.sec === v));
  document.querySelectorAll("#sec-range .seg-btn").forEach((b) => b.classList.toggle("active", b.dataset.range === sec.range));
  $("sec-range").classList.toggle("hidden", v !== "overview");
  $("sec-type").classList.toggle("hidden", v !== "events");
  $("sec-app").classList.toggle("hidden", v !== "events");
  $("sec-action").classList.toggle("hidden", v !== "audit");
  $("sec-search").classList.toggle("hidden", v !== "audit");
  $("sec-days").classList.toggle("hidden", v !== "events" && v !== "audit");
  $("sec-img-status").classList.toggle("hidden", v !== "images");
  $("sec-img-source").classList.toggle("hidden", v !== "images");
  $("sec-refresh").classList.toggle("hidden", v === "settings");
  $("sec-break").classList.toggle("hidden", v !== "events" && v !== "audit" && v !== "images");
}

async function loadSecurity({ quiet = false } = {}) {
  const token = ++sec.token;
  const v = sec.view;
  secToolbar();
  $("sec-error").classList.add("hidden");
  if (!quiet) $("sec-content").innerHTML = `<p class="muted">Lädt …</p>`;
  try {
    if (v === "overview") {
      const ov = await rpc("admin_security_overview");
      if (token !== sec.token) return;
      sec.overview = ov;
      secSetAlerts(ov.alerts);
      renderSecOverview();
      return;
    }
    loadSecurityAlerts();
    if (v === "events") {
      const data = await rpc("admin_security_events", {
        p_type: $("sec-type").value || null, p_app: $("sec-app").value || null,
        p_days: Number($("sec-days").value) || 7, p_limit: SEC_PAGE, p_offset: sec.offset
      });
      if (token !== sec.token) return;
      renderSecEvents(data);
    } else if (v === "images") {
      const data = await rpc("admin_image_review_list", { p_status: $("sec-img-status").value || "pending", p_source: $("sec-img-source").value || null, p_limit: 120 });
      if (token !== sec.token) return;
      renderSecImages(data);
    } else if (v === "locks") {
      const rows = await rpc("admin_security_locks");
      if (token !== sec.token) return;
      renderSecLocks(rows || []);
    } else if (v === "audit") {
      if (!sec.audit || !quiet) sec.audit = await rpc("admin_audit_log", { p_limit: 1000 }) || [];
      if (token !== sec.token) return;
      renderSecAudit();
    } else if (v === "settings") {
      const data = await rpc("admin_security_settings");
      if (token !== sec.token) return;
      renderSecSettings(data);
    } else if (v === "mails") {
      const data = await rpc("admin_customer_notices", { p_limit: 200 });
      if (token !== sec.token) return;
      renderSecMails(data || []);
    } else if (v === "health") {
      const data = await rpc("admin_system_health", { p_recent: 12 });
      if (token !== sec.token) return;
      renderSecHealth(data);
    }
  } catch (error) {
    if (token !== sec.token) return;
    $("sec-content").innerHTML = "";
    secError(error);
  }
}

/* ---------- Übersicht ---------- */
function secMiniTable(title, rows, labelOf, cols, empty) {
  const r = sec.range;
  return `<section class="sec-card"><h3>${escapeHTML(title)}</h3>${rows.length ? `<table class="sec-mini">
    <thead><tr><th scope="col">${escapeHTML(cols[0])}</th>${cols.slice(1).map(([k, t]) => `<th scope="col" class="num${k === r ? " sel" : ""}">${t}</th>`).join("")}</tr></thead>
    <tbody>${rows.map((x) => `<tr><th scope="row">${escapeHTML(labelOf(x))}</th>${cols.slice(1).map(([k]) => `<td class="num${k === r ? " sel" : ""}">${secNum(x[k])}</td>`).join("")}</tr>`).join("")}</tbody>
  </table>` : `<p class="muted sec-empty">${escapeHTML(empty)}</p>`}</section>`;
}

function renderSecOverview() {
  const o = sec.overview;
  if (!o) return;
  const r = sec.range;
  const mod = o.moderation || {}, locks = o.locks || {}, acc = o.accounts || {}, st = o.storage || {}, open = o.open || {}, cost = o.cost || {};
  const kinds = Object.fromEntries((mod.by_kind || []).map((k) => [k.key, k[r]]));
  const openParts = [
    ["Restaurant-Meldungen", open.restaurant_reports, "reports"], ["Bewertungsmeldungen", open.review_reports, null],
    ["Bewertungen in Prüfung", open.reviews_under_review, null], ["Widersprüche", open.appeals, "appeals"],
    ["Gerätewechsel-Anfragen", open.device_requests, null]
  ];
  const openTotal = openParts.reduce((s, [, n]) => s + Number(n || 0), 0);
  const stLevel = st.share >= (o.thresholds?.storage_critical ?? 0.9) ? "critical" : st.share >= (o.thresholds?.storage_warn ?? 0.7) ? "warn" : "ok";
  const label = { d1: "24 h", d7: "7 Tage", d30: "30 Tage" }[r];
  const cards = [
    ["shield", "Prüf-KI-Ablehnungen", secNum(mod[r]), `${label} · Text ${secNum(kinds.text)} · Bild ${secNum(kinds.image)}`],
    ["lock", "Sperren", secNum(locks[r]), `${label} · ${secNum(locks.active)} jetzt aktiv`],
    ["user", "Neue haviko. IDs", secNum(acc[r]), `${label} · ${secNum(acc.total)} insgesamt`],
    ["inbox", "Offene Vorgänge", secNum(openTotal), openTotal ? "Meldungen, Widersprüche, Gerätewechsel" : "nichts offen"],
    ["database", "Dateispeicher", secPct(st.share, 1), `${secSize(st.used)} von ${secSize(st.global)}`],
    ["chip", "Prüf-KI-Aufrufe", Number(cost.estimate_24h) ? `ca. ${secNum(cost.estimate_24h)}` : "0", "letzte 24 h · geschätzt"]
  ];
  const metricBtns = Object.entries(SEC_METRIC).map(([k, [short]]) => `<button class="seg-btn${k === sec.metric ? " active" : ""}" data-metric="${k}">${escapeHTML(short)}</button>`).join("");
  const top = st.top || [];
  const meterPct = Math.min(100, Math.max(0, Number(st.share || 0) * 100));
  const warnAt = (o.thresholds?.storage_warn ?? 0.7) * 100, critAt = (o.thresholds?.storage_critical ?? 0.9) * 100;
  const rangeCols = [["d1", "24 h"], ["d7", "7 T."], ["d30", "30 T."]];

  $("sec-content").innerHTML = `
    <div class="web-overview sec-kpis">${cards.map(([ic, t, n, sub]) => `<div class="web-stat"><span>${secIcon(ic, 14)} ${escapeHTML(t)}</span><b>${escapeHTML(n)}</b><small>${escapeHTML(sub)}</small></div>`).join("")}</div>

    <section class="sec-card">
      <div class="sec-card-head"><h3>Verlauf</h3><div class="segmented" id="sec-metric" role="group" aria-label="Kennzahl">${metricBtns}</div></div>
      <p class="sec-chart-title" id="sec-chart-title"></p>
      <div class="sec-chart" id="sec-chart"></div>
      <details class="sec-details"><summary>Als Tabelle anzeigen</summary><div id="sec-chart-table"></div></details>
    </section>

    <div class="sec-grid">
      ${secMiniTable("Ablehnungen nach Kategorie", mod.by_category || [], (x) => SEC_CATEGORY[x.key] || x.key, ["Kategorie", ...rangeCols], "Keine Ablehnungen in den letzten 30 Tagen.")}
      ${secMiniTable("Ablehnungen nach App", mod.by_app || [], (x) => secApp(x.key), ["App", ...rangeCols], "Keine Ablehnungen in den letzten 30 Tagen.")}
      ${secMiniTable("Sperren nach Bereich", (locks.by_area || []), (x) => SEC_AREA[x.key] || x.key, ["Bereich", ["active", "Aktiv"], ...rangeCols], "Keine Sperren in den letzten 30 Tagen.")}
      <section class="sec-card">
        <h3>Offene Vorgänge</h3>
        <ul class="sec-open">${openParts.map(([t, n, tab]) => `<li><span>${escapeHTML(t)}</span><b class="${Number(n) ? "has" : ""}">${secNum(n)}</b>${tab && Number(n) ? `<button class="secondary small" data-open-tab="${tab}">Öffnen</button>` : "<i></i>"}</li>`).join("")}</ul>
      </section>
      <section class="sec-card sec-wide">
        <h3>Dateispeicher in haviko. IDs</h3>
        <div class="sec-meter sec-meter--${stLevel}" role="meter" aria-valuemin="0" aria-valuemax="100" aria-valuenow="${meterPct.toFixed(1)}" aria-label="Belegung des globalen Datei-Limits">
          <span class="sec-meter-fill" style="width:${meterPct}%"></span>
          <i class="sec-meter-mark" style="left:${warnAt}%" title="Hinweis ab ${warnAt} %"></i><i class="sec-meter-mark" style="left:${critAt}%" title="Warnung ab ${critAt} %"></i>
        </div>
        <p class="sec-meter-legend"><b>${secSize(st.used)}</b> von ${secSize(st.global)} belegt (${secPct(st.share, 1)}) · ${secNum(st.files)} Dateien in ${secNum(st.accounts)} Konten · Hinweis ab ${warnAt} %, Warnung ab ${critAt} %</p>
        ${top.length ? `<table class="sec-mini"><thead><tr><th scope="col">Größte Konten</th><th scope="col" class="num">Dateien</th><th scope="col" class="num">Belegt</th><th scope="col" class="num">vom Konto-Limit</th></tr></thead>
          <tbody>${top.map((t) => `<tr><th scope="row"><code>${escapeHTML(t.label)}</code></th><td class="num">${secNum(t.files)}</td><td class="num">${secSize(t.bytes)}</td><td class="num">${secPct(t.bytes / (st.quota || 1))}</td></tr>`).join("")}</tbody></table>`
          : `<p class="muted sec-empty">Noch keine Dateien gesichert.</p>`}
      </section>
    </div>
    <p class="sec-foot">So wird gezählt: Sperren werden je Schlüssel nur mit dem letzten Stand gespeichert, ältere Sperren desselben Schlüssels fehlen (Werte sind eine Untergrenze). Prüf-KI-Aufrufe werden nicht einzeln gespeichert; die Zahl ist eine Schätzung aus Ratenzählern, Ablehnungen und gesicherten Dateien. Ablehnungen, neue haviko. IDs und Speicher sind genaue Werte. Stand ${escapeHTML(fmtDate(o.generated_at))}.</p>`;

  $("sec-metric").querySelectorAll("[data-metric]").forEach((b) => b.addEventListener("click", () => {
    sec.metric = b.dataset.metric;
    $("sec-metric").querySelectorAll("[data-metric]").forEach((x) => x.classList.toggle("active", x === b));
    renderSecChart();
  }));
  $("sec-content").querySelectorAll("[data-open-tab]").forEach((b) => b.addEventListener("click", () => showTab(b.dataset.openTab)));
  renderSecChart();
}

function secTicks(max) {
  if (max <= 4) return [0, 1, 2, 3, 4];
  const raw = max / 4, mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 5, 10].map((m) => m * mag).find((s) => s >= raw) || 10 * mag;
  const top = Math.ceil(max / step) * step;
  return Array.from({ length: Math.round(top / step) + 1 }, (_, i) => i * step);
}

function renderSecChart() {
  const o = sec.overview, box = $("sec-chart");
  if (!o || !box) return;
  const hourly = sec.range === "d1";
  const points = hourly ? (o.series?.hourly || []) : (o.series?.daily || []).slice(sec.range === "d7" ? -7 : -30);
  const [, title, one, many] = SEC_METRIC[sec.metric];
  const values = points.map((p) => Number(p[sec.metric] || 0));
  const total = values.reduce((s, v) => s + v, 0);
  const when = (p) => hourly
    ? `${new Date(p.t).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })} Uhr`
    : new Date(`${p.t}T12:00:00`).toLocaleDateString("de-DE", { weekday: "short", day: "2-digit", month: "2-digit" });
  const axisLabel = (p) => hourly
    ? new Date(p.t).toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" })
    : new Date(`${p.t}T12:00:00`).toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit" });
  $("sec-chart-title").textContent = `${title} pro ${hourly ? "Stunde, letzte 24 Stunden" : `Tag, letzte ${points.length} Tage`} · zusammen ${secNum(total)}`;

  const W = Math.max(260, Math.round(box.clientWidth || 640)), H = 210, padL = 36, padR = 6, padT = 10, padB = 26;
  const ticks = secTicks(Math.max(...values, 0));
  const yMax = ticks[ticks.length - 1] || 1;
  const plotW = W - padL - padR, plotH = H - padT - padB, base = padT + plotH;
  const n = Math.max(points.length, 1), slot = plotW / n, bw = Math.max(3, Math.min(24, slot * 0.68));
  const y = (v) => base - (v / yMax) * plotH;
  const every = Math.max(1, Math.ceil(46 / slot));
  const grid = ticks.map((t) => `<line x1="${padL}" x2="${W - padR}" y1="${y(t).toFixed(1)}" y2="${y(t).toFixed(1)}" class="${t === 0 ? "sec-axis" : "sec-grid-line"}"/><text x="${padL - 8}" y="${(y(t) + 4).toFixed(1)}" class="sec-tick" text-anchor="end">${secNum(t)}</text>`).join("");
  const bars = points.map((p, i) => {
    const v = values[i], x = padL + i * slot + (slot - bw) / 2, h = (v / yMax) * plotH;
    const rr = Math.min(4, h, bw / 2);
    const bar = v > 0 ? `<path class="sec-bar" data-i="${i}" d="M${x.toFixed(1)},${base} V${(base - h + rr).toFixed(1)} Q${x.toFixed(1)},${(base - h).toFixed(1)} ${(x + rr).toFixed(1)},${(base - h).toFixed(1)} H${(x + bw - rr).toFixed(1)} Q${(x + bw).toFixed(1)},${(base - h).toFixed(1)} ${(x + bw).toFixed(1)},${(base - h + rr).toFixed(1)} V${base} Z"/>` : "";
    const label = (n - 1 - i) % every === 0 ? `<text x="${(padL + i * slot + slot / 2).toFixed(1)}" y="${H - 8}" class="sec-tick" text-anchor="middle">${escapeHTML(axisLabel(p))}</text>` : "";
    return `${bar}${label}<rect class="sec-hit" data-i="${i}" x="${(padL + i * slot).toFixed(1)}" y="${padT}" width="${slot.toFixed(1)}" height="${plotH}"/>`;
  }).join("");
  box.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}" role="img" aria-label="${escapeAttr($("sec-chart-title").textContent)}">${grid}${bars}</svg>${total ? "" : `<p class="sec-chart-empty">Keine ${escapeHTML(many)} im Zeitraum.</p>`}<div class="sec-tip hidden" role="presentation"></div>`;

  const tip = box.querySelector(".sec-tip");
  const show = (i, target) => {
    box.querySelectorAll(".sec-bar.on, .sec-hit.on").forEach((el) => el.classList.remove("on"));
    box.querySelectorAll(`[data-i="${i}"]`).forEach((el) => el.classList.add("on"));
    tip.innerHTML = `<b>${secNum(values[i])}</b> ${escapeHTML(values[i] === 1 ? one : many)}<span>${escapeHTML(when(points[i]))}</span>`;
    tip.classList.remove("hidden");
    const r = target.getBoundingClientRect(), b = box.getBoundingClientRect();
    const cx = r.left - b.left + r.width / 2;
    tip.style.left = `${Math.min(Math.max(cx, 70), b.width - 70)}px`;
    tip.style.top = `${Math.max(tip.offsetHeight + 4, y(values[i]) - 10)}px`;
  };
  box.querySelectorAll(".sec-hit").forEach((el) => {
    el.addEventListener("mouseenter", () => show(Number(el.dataset.i), el));
    el.addEventListener("click", () => show(Number(el.dataset.i), el));
  });
  box.querySelector("svg").addEventListener("mouseleave", () => {
    tip.classList.add("hidden");
    box.querySelectorAll(".on").forEach((el) => el.classList.remove("on"));
  });

  $("sec-chart-table").innerHTML = `<table class="sec-mini"><thead><tr><th scope="col">${hourly ? "Stunde" : "Tag"}</th><th scope="col" class="num">${escapeHTML(title)}</th></tr></thead><tbody>${points.slice().reverse().map((p) => `<tr><th scope="row">${escapeHTML(when(p))}</th><td class="num">${secNum(p[sec.metric])}</td></tr>`).join("")}</tbody></table>`;
}

/* ---------- Systemstatus (admin_system_health): automatische Prüfungen, nur Super-Admins ---------- */
const SEC_HEALTH_STATE = { ok: ["Betriebsbereit", "approved"], degraded: ["Gestört", "pending"], down: ["Ausgefallen", "rejected"] };
const SEC_HEALTH_PUBLIC = { operational: ["Betriebsbereit", "approved"], degraded: ["Gestört", "pending"], outage: ["Ausgefallen", "rejected"] };
const SEC_HEALTH_RESULT = { ok: "OK", degraded: "Langsam", down: "Fehlgeschlagen" };
const SEC_HEALTH_KIND = { database: "Datenbank", auth: "Anmeldedienst", storage: "Dateispeicher", function: "Edge Function", web: "Web-Adresse" };
const SEC_HEALTH_ERROR = {
  timeout: "Zeitüberschreitung", network: "Keine Verbindung", http_5xx: "Serverfehler (5xx)", http_4xx: "Abgelehnt (4xx)",
  http_404: "Nicht gefunden (404)", http_other: "Unerwartete Antwort", slow: "Langsame Antwort", no_report: "Keine Rückmeldung",
  invalid_target: "Prüfziel ungültig", unknown: "Unbekannt"
};
const SEC_HEALTH_CAUSE = { no_response: "Aufruf nicht zugestellt", function: "Prüfung nicht erreichbar", database: "Datenbank-Schnittstelle nicht erreichbar", unclear: "Ursache unklar" };
const secAvail = (v) => (v == null ? "–" : `${Number(v).toLocaleString("de-DE", { maximumFractionDigits: 2 })} %`);
const secMs = (v) => (v == null ? "–" : `${secNum(Math.round(Number(v)))} ms`);
const secHealthBadge = (map, key) => { const [label, cls] = map[key] || ["Ohne Daten", "none"]; return `<span class="badge status-${cls}">${escapeHTML(label)}</span>`; };
function secAgo(d) {
  if (!d) return "noch nie";
  const min = Math.round((Date.now() - new Date(d)) / 60000);
  if (min < 1) return "gerade eben";
  if (min < 60) return `vor ${min} Min.`;
  const h = Math.round(min / 60);
  return h < 48 ? `vor ${h} Std.` : `am ${secWhen(d)}`;
}

function secHealthCheckText(c) {
  return [secWhen(c.at), SEC_HEALTH_RESULT[c.result] || c.result, c.error ? SEC_HEALTH_ERROR[c.error] || c.error : "",
    secMs(c.ms), c.http ? `HTTP ${c.http}` : ""].filter(Boolean).join(" · ");
}

function secHealthTarget(t, critical) {
  const recent = Array.isArray(t.recent) ? t.recent : [];
  const st = t.stats_24h || {};
  const ticks = recent.slice().reverse().map((c) => `<i class="hl-tick ${escapeAttr(c.result)}" title="${escapeAttr(secHealthCheckText(c))}"></i>`).join("");
  const bad = recent.find((c) => c.result !== "ok");
  const last = recent[0];
  const okCount = recent.filter((c) => c.result === "ok").length;
  const rows = recent.map((c) => `<tr><th scope="row">${escapeHTML(secWhen(c.at))}</th><td>${escapeHTML(SEC_HEALTH_RESULT[c.result] || c.result)}</td>
    <td>${escapeHTML(c.error ? SEC_HEALTH_ERROR[c.error] || c.error : "–")}</td><td class="num">${escapeHTML(secMs(c.ms))}</td><td class="num">${c.http ? escapeHTML(String(c.http)) : "–"}</td></tr>`).join("");
  return `<div class="hl-target">
    <div class="hl-t-name"><b>${escapeHTML(t.label)}</b>${critical === false ? `<span class="hl-crit">nicht kritisch</span>` : ""}
      <small>${escapeHTML(SEC_HEALTH_KIND[t.kind] || t.kind)}${t.ref ? ` · <code>${escapeHTML(t.ref)}</code>` : ""}${t.active === false ? " · pausiert" : ""}</small></div>
    ${secHealthBadge(SEC_HEALTH_STATE, t.state)}
    <span class="hl-ms">24 h: Ø ${escapeHTML(secMs(st.avg_ms))} · p95 ${escapeHTML(secMs(st.p95_ms))}${Number(st.checks) ? ` · ${secNum(st.down)} von ${secNum(st.checks)} fehlgeschlagen` : ""}</span>
    <span class="hl-ticks" role="img" aria-label="${escapeAttr(`Letzte ${recent.length} Prüfungen: ${okCount} ohne Befund`)}">${ticks}</span>
    <p class="hl-last">${last ? `Zuletzt ${escapeHTML(secAgo(last.at))}: ${escapeHTML(secHealthCheckText(last))}` : "Noch nicht geprüft."}${bad && bad !== last ? ` · Letzter Befund: <b>${escapeHTML(SEC_HEALTH_ERROR[bad.error] || SEC_HEALTH_RESULT[bad.result] || bad.result)}</b> (${escapeHTML(secWhen(bad.at))})` : ""}</p>
    ${recent.length ? `<details class="hl-more"><summary>Letzte ${recent.length} Prüfungen</summary><table class="sec-mini"><thead><tr><th scope="col">Zeit</th><th scope="col">Ergebnis</th><th scope="col">Fehlerart</th><th scope="col" class="num">Antwortzeit</th><th scope="col" class="num">HTTP</th></tr></thead><tbody>${rows}</tbody></table></details>` : ""}
  </div>`;
}

function renderSecHealth(data) {
  const d = data || {};
  const comps = Array.isArray(d.components) ? d.components : [];
  const targets = Array.isArray(d.targets) ? d.targets : [];
  const byId = Object.fromEntries(targets.map((t) => [t.id, t]));
  const notes = Array.isArray(d.notifications) ? d.notifications : [];
  const outage = comps.filter((c) => c.status === "outage"), degraded = comps.filter((c) => c.status === "degraded");
  const runs = d.runs_24h || {}, expired = d.expired_24h || {};
  const lastDone = d.last_done_at ? new Date(d.last_done_at) : null;
  const stale = !lastDone || Date.now() - lastDone > 15 * 60000;
  const alerts = [];
  if (d.check_active === false) alerts.push(["critical", "Die automatische Prüfung ist zurzeit nicht aktiv.", "Der Zeitplan system-health-check ist ausgeschaltet oder fehlt. Die Statusseite zeigt dann keine neuen Werte."]);
  else if (stale) alerts.push(["warn", lastDone ? `Seit ${secAgo(lastDone)} keine abgeschlossene Prüfung.` : "Es gibt noch keine abgeschlossene Prüfung.", "Normal ist eine Prüfung alle 5 Minuten. Die Ursache steht unten bei den Prüfläufen."]);
  if (outage.length) alerts.push(["critical", `Ausgefallen: ${outage.map((c) => c.label).join(", ")}`, "Die Statusseite und die Apps zeigen den Ausfall an."]);
  const expiredText = Object.entries(expired).map(([k, n]) => `${secNum(n)} × ${SEC_HEALTH_CAUSE[k] || k}`).join(", ");
  const cards = [
    ["shield", "Gesamtzustand", outage.length ? `${outage.length} ausgefallen` : degraded.length ? `${degraded.length} gestört` : "In Ordnung", `${secNum(comps.length)} Bereiche, ${secNum(targets.length)} Prüfpunkte`],
    ["check", "Letzte Prüfung", lastDone ? secAgo(lastDone) : "–", lastDone ? `${fmtDate(lastDone)} · alle 5 Minuten` : "alle 5 Minuten"],
    ["database", "Prüfläufe 24 h", `${secNum(runs.done)} von ${secNum(runs.total)}`, Number(runs.expired) ? `ohne Rückmeldung: ${expiredText}` : "alle mit Rückmeldung"]
  ];
  const compRows = comps.map((c) => {
    const a = c.availability || {};
    const auto = c.auto_status ? SEC_HEALTH_STATE[c.auto_status]?.[0] : null;
    const manual = c.manual_ok === false || (c.note || "").trim();
    const sub = [manual ? `Manuelle Meldung${(c.note || "").trim() ? `: ${c.note.trim()}` : ": gestört"}` : "",
      auto && c.status !== (c.auto_status === "down" ? "outage" : c.auto_status === "degraded" ? "degraded" : "operational") ? `Automatisch: ${auto}` : "",
      c.auto_since && c.auto_status && c.auto_status !== "ok" ? `seit ${secWhen(c.auto_since)}` : ""].filter(Boolean).join(" · ");
    const ts = (c.targets || []).map((x) => ({ t: byId[x.id], critical: x.critical })).filter((x) => x.t);
    return `<details class="hl-comp"><summary>
      <span class="hl-c-name"><b>${escapeHTML(c.label)}</b>${sub ? `<small class="hl-note">${escapeHTML(sub)}</small>` : ""}
        <small class="hl-avail-m">Heute ${escapeHTML(secAvail(a.d1))} · 90 Tage ${escapeHTML(secAvail(a.d90))}</small></span>
      ${secHealthBadge(SEC_HEALTH_PUBLIC, c.status)}
      <span class="num">${escapeHTML(secAvail(a.d1))}</span><span class="num">${escapeHTML(secAvail(a.d7))}</span><span class="num">${escapeHTML(secAvail(a.d30))}</span><span class="num">${escapeHTML(secAvail(a.d90))}</span>
      <span class="hl-chev">${secIcon("arrow", 14)}</span></summary>
      <div class="hl-body">${ts.length ? ts.map((x) => secHealthTarget(x.t, x.critical)).join("") : `<p class="muted sec-empty">Kein Prüfpunkt zugeordnet, nur manuelle Meldung.</p>`}</div>
    </details>`;
  }).join("");
  const noteRows = notes.map((n) => {
    const [label, cls] = SEC_NOTE_STATUS[n.status] || [n.status, "none"];
    const list = (Array.isArray(n.components) ? n.components : []).map((x) => x.label).join(", ");
    return `<tr><th scope="row">${escapeHTML(secWhen(n.sent_at || n.created_at))}</th><td>${escapeHTML(list || "–")}</td>
      <td><span class="badge status-${cls}">${escapeHTML(label)}</span>${n.status === "sent" ? ` <small class="muted">an ${secNum(n.recipients)} ${Number(n.recipients) === 1 ? "Adresse" : "Adressen"}</small>` : ""}</td></tr>`;
  }).join("");

  $("sec-content").innerHTML = `
    ${alerts.map(([lv, t, x]) => `<div class="sec-alert sec-alert--${lv} hl-alert" role="status"><span class="sec-alert-ic">${secIcon("alert", 18)}</span><div class="sec-alert-t"><b>${escapeHTML(t)}</b><span>${escapeHTML(x)}</span></div></div>`).join("")}
    <div class="web-overview sec-kpis">${cards.map(([ic, t, n, sub]) => `<div class="web-stat"><span>${secIcon(ic, 14)} ${escapeHTML(t)}</span><b>${escapeHTML(n)}</b><small>${escapeHTML(sub)}</small></div>`).join("")}</div>
    <section class="sec-card">
      <div class="sec-card-head"><h3>Bereiche der Statusseite</h3><a class="secondary small hl-link" href="https://status.haviko.de/" target="_blank" rel="noopener">Statusseite öffnen</a></div>
      <p class="muted sec-note hl-intro">Verfügbarkeit je Bereich (Anteil der Prüfungen ohne Ausfall). Aufklappen zeigt die Prüfpunkte mit den letzten Prüfungen, Antwortzeit und Fehlerart.</p>
      <div class="hl-head" aria-hidden="true"><span>Bereich</span><span>Zustand</span><span class="num">Heute</span><span class="num">7 T.</span><span class="num">30 T.</span><span class="num">90 T.</span><span></span></div>
      <div class="hl-list">${compRows || `<p class="muted sec-empty">Noch keine Bereiche.</p>`}</div>
    </section>
    <section class="sec-card">
      <h3>Alle Prüfpunkte</h3>
      <div class="hl-body hl-body--flat">${targets.map((t) => secHealthTarget(t)).join("") || `<p class="muted sec-empty">Noch keine Prüfpunkte.</p>`}</div>
    </section>
    <section class="sec-card">
      <h3 class="sec-h-ic">${secIcon("mail", 16)} E-Mails bei Ausfall</h3>
      ${notes.length ? `<table class="sec-mini"><thead><tr><th scope="col">Zeit</th><th scope="col">Bereiche</th><th scope="col">Status</th></tr></thead><tbody>${noteRows}</tbody></table>`
        : `<p class="muted sec-empty">Bisher war keine E-Mail nötig.</p>`}
    </section>
    <p class="sec-foot">So wird geprüft: alle 5 Minuten Datenbank, Anmeldedienst, Dateispeicher, zentrale Edge Functions (nur Vorabfrage, löst nichts aus) und die Web-Adressen (nur Statuscode). Ein Bereich gilt nach 2 Fehlschlägen oder langsamen Antworten in Folge als gestört, nach 3 Fehlschlägen als ausgefallen und nach 2 Erfolgen wieder als betriebsbereit. Bei Ausfall geht eine E-Mail an die Super-Admins (höchstens eine je Bereich in 24 Stunden, Schalter unter Schwellen). Manuelle Meldungen bleiben unberührt. Der Verlauf wird nach 90 Tagen gelöscht. Stand ${escapeHTML(fmtDate(d.generated_at))}.</p>`;
}

/* ---------- Ereignisse ---------- */
function secEventHtml(e) {
  const d = e.data || {}, t = (parts) => parts.filter(Boolean).map((x) => escapeHTML(x)).join(" · ");
  if (e.type === "moderation") return t([SEC_CATEGORY[d.category] || d.category || "Ohne Angabe", SEC_KIND[d.kind] || d.kind, SEC_SOURCE[d.source] || d.source,
    d.restaurant ? `${d.restaurant}${d.code ? ` (${d.code})` : ""}` : ""]);
  if (e.type === "lock") return `${t([SEC_AREA[d.area] || d.area, SEC_KEY_KIND[d.key_kind] || "Schlüssel"])} <code>${escapeHTML(d.key || "–")}</code> · ${t([`${secNum(d.attempts)} Versuche`])}`;
  const place = `${d.restaurant || "Restaurant"}${d.code ? ` (${d.code})` : ""}`;
  if (e.type === "device") return t([place, d.device_kind === "phone" ? "Handy" : "Web"]);
  if (e.type === "report") return t([place, d.reason || "ohne Grund"]);
  if (e.type === "review") return d.sub === "moderation"
    ? t(["Automatische Prüfung", d.reason])
    : t(["Gemeldet", d.reason, d.ai_category ? `Einschätzung: ${SEC_CATEGORY[d.ai_category] || d.ai_category}` : ""]);
  return "";
}

function secEventSide(e) {
  const d = e.data || {};
  if (e.type === "moderation") return d.account ? `<code>${escapeHTML(d.account)}</code>` : `<span class="muted">–</span>`;
  if (e.type === "lock") return d.active ? `<span class="badge status-rejected">Aktiv</span>` : `<span class="badge status-none">Beendet</span>`;
  return secBadge(e.type, d.status);
}

function renderSecEvents(data) {
  const rows = data?.rows || [], total = Number(data?.total || 0), offset = Number(data?.offset || 0);
  const sel = $("sec-app").value;
  const apps = data?.apps || [];
  $("sec-app").innerHTML = `<option value="">Alle Apps</option>` + [...new Set([...apps, ...(sel ? [sel] : [])])].sort((x, y) => secApp(x).localeCompare(secApp(y), "de")).map((a) => `<option value="${escapeAttr(a)}"${a === sel ? " selected" : ""}>${escapeHTML(secApp(a))}</option>`).join("");
  const from = total ? offset + 1 : 0, to = offset + rows.length;
  $("sec-content").innerHTML = rows.length ? `<div class="web-table sec-table"><div class="web-row web-head sec-ev"><span>Zeit</span><span>Art</span><span>App</span><span>Details</span><span>Konto / Status</span></div>` + rows.map((e) => `
    <div class="web-row sec-ev">
      <span class="sec-when">${e.type === "lock" ? "bis " : ""}${escapeHTML(secWhen(e.at))}</span>
      <span class="sec-c-type"><span class="sec-type sec-type--${escapeAttr(e.type)}">${secIcon(SEC_TYPE_ICON[e.type] || "shield", 14)}${escapeHTML(SEC_TYPE[e.type] || e.type)}</span></span>
      <span class="sec-c-app${e.app ? "" : " sec-none"}">${escapeHTML(secApp(e.app))}</span>
      <span class="sec-detail">${secEventHtml(e)}</span>
      <span class="sec-c-side">${secEventSide(e)}</span>
    </div>`).join("") + `</div>
    <div class="sec-pager"><span class="muted">${secNum(from)}–${secNum(to)} von ${secNum(total)}</span>
      <button class="secondary small" id="sec-prev"${offset <= 0 ? " disabled" : ""}>Zurück</button>
      <button class="secondary small" id="sec-next"${to >= total ? " disabled" : ""}>Weiter</button></div>`
    : `<div class="sec-card sec-empty-card">${secIcon("check", 22)}<p>Keine Ereignisse im gewählten Zeitraum.</p></div>`;
  $("sec-prev")?.addEventListener("click", () => { sec.offset = Math.max(0, offset - SEC_PAGE); loadSecurity(); });
  $("sec-next")?.addEventListener("click", () => { sec.offset = offset + SEC_PAGE; loadSecurity(); });
}

/* ---------- Sperren ---------- */
function renderSecLocks(rows) {
  sec.locks = rows;
  $("sec-content").innerHTML = `<p class="muted sec-note">Gesperrte Schlüssel der Ratenbegrenzung. Schlüssel mit IP-Adresse, E-Mail oder Benutzername erscheinen nur gekürzt. Freigeben setzt den Zähler zurück und steht im Audit-Log.</p>` +
    (rows.length ? `<div class="web-table sec-table"><div class="web-row web-head sec-lock"><span>Bereich</span><span>Schlüssel</span><span>Versuche</span><span>Gesperrt bis</span><span>Aktion</span></div>` + rows.map((l, i) => `
      <div class="web-row sec-lock">
        <span class="sec-c-area"><b>${escapeHTML(SEC_AREA[l.area] || l.area)}</b><br><small class="muted">${escapeHTML(l.scope)}</small></span>
        <span class="sec-c-key">${escapeHTML(SEC_KEY_KIND[l.key_kind] || "Schlüssel")} <code>${escapeHTML(l.key)}</code></span>
        <span class="sec-c-tries">${secNum(l.attempts)}<span class="sec-m"> Versuche</span></span>
        <span class="sec-c-until"><span class="sec-m">bis </span>${escapeHTML(secWhen(l.until))}<br><small class="muted">${escapeHTML(secUntil(l.until))}</small></span>
        <span class="sec-c-act"><button class="secondary small sec-release" data-lock="${i}">${secIcon("unlock", 14)} Freigeben</button></span>
      </div>`).join("") + `</div>`
    : `<div class="sec-card sec-empty-card">${secIcon("check", 22)}<p>Zurzeit ist nichts gesperrt.</p></div>`);
  $("sec-content").querySelectorAll("[data-lock]").forEach((b) => b.addEventListener("click", () => secOpenRelease(rows[Number(b.dataset.lock)])));
}

function secOpenRelease(lock) {
  if (!lock) return;
  sec.release = lock;
  $("sec-dialog-text").textContent = `Bereich ${SEC_AREA[lock.area] || lock.area}, ${SEC_KEY_KIND[lock.key_kind] || "Schlüssel"} ${lock.key}. Gesperrt bis ${fmtDate(lock.until)} nach ${secNum(lock.attempts)} Versuchen. Nach dem Freigeben sind sofort wieder Versuche möglich.`;
  $("sec-dialog-reason").value = "";
  $("sec-dialog-error").classList.add("hidden");
  $("sec-dialog-confirm").disabled = false;
  $("sec-dialog").showModal();
  $("sec-dialog-reason").focus();
}

$("sec-dialog-cancel").addEventListener("click", () => $("sec-dialog").close());
$("sec-dialog-reason").addEventListener("keydown", (event) => { if (event.key === "Enter") { event.preventDefault(); $("sec-dialog-confirm").click(); } });
$("sec-dialog-confirm").addEventListener("click", async () => {
  const lock = sec.release;
  if (!lock) return;
  const button = $("sec-dialog-confirm");
  button.disabled = true;
  try {
    const released = await rpc("admin_security_release_lock", { p_ref: lock.ref, p_reason: $("sec-dialog-reason").value.trim() || null });
    $("sec-dialog").close();
    secFlash(released ? "Sperre freigegeben. Der Vorgang steht im Audit-Log." : "Die Sperre war bereits abgelaufen.");
    sec.audit = null;
    loadSecurity({ quiet: true });
  } catch (error) {
    $("sec-dialog-error").textContent = missingFn(error) ? SEC_SETUP : error.message;
    $("sec-dialog-error").classList.remove("hidden");
    button.disabled = false;
  }
});

/* ---------- Bildprüfung (A-29): Bilder, die die Prüf-KI nicht prüfen konnte ---------- */
// Restaurant-Bilder bleiben bis zur Freigabe für Gäste ausgeblendet, Profilbilder werden erst nach der Freigabe gesetzt.
const SEC_IMG_KIND = { logo: "Restaurant-Logo", cover: "Titelbild", menu: "Produktfoto", receipt_logo: "Beleg-Logo", avatar: "Profilbild" };
const SEC_IMG_STATUS = {
  pending: ["Wartet auf Prüfung", "pending"], approved: ["Freigegeben", "approved"], rejected: ["Abgelehnt", "rejected"],
  cleared: ["Von der Prüf-KI freigegeben", "approved"], superseded: ["Ersetzt", "none"], expired: ["Abgelaufen", "none"]
};
const SEC_IMG_SRC_RE = /^data:image\/(jpeg|png|webp|gif);base64,[A-Za-z0-9+/=]+$/;
const secImgCache = new Map();
let secImgObserver = null;

function secImgSetCount(n) {
  const badge = $("sec-img-count");
  const count = Number(n || 0);
  badge.textContent = count > 99 ? "99+" : String(count);
  badge.title = count === 1 ? "1 Bild wartet auf Prüfung" : `${count} Bilder warten auf Prüfung`;
  badge.classList.toggle("hidden", !count);
}

async function secImgLoadCount() {
  try { secImgSetCount(await rpc("admin_image_review_count")); } catch { secImgSetCount(0); }
}

function secImgWhere(x) {
  if (x.source === "avatar") {
    const u = x.user || {};
    if (!u.id) return "Konto nicht mehr vorhanden";
    return [u.email, u.haviko_id ? `haviko. ID ${u.haviko_id}` : ""].filter(Boolean).join(" · ") || "haviko. ID";
  }
  const r = x.restaurant;
  return r ? `${r.name || "Restaurant"}${r.code ? ` (${r.code})` : ""}` : "Restaurant nicht mehr vorhanden";
}

function secImgState(x) {
  if (x.status !== "pending") return "";
  if (x.source === "avatar") return "Das bisherige Profilbild bleibt sichtbar, bis du entscheidest.";
  if (x.kind === "receipt_logo") return x.held ? "Auf digitalen Belegen ausgeblendet." : "Noch auf keinem Beleg verwendet.";
  return x.held ? "Für Gäste ausgeblendet." : "Noch nicht veröffentlicht. Wird ausgeblendet, sobald das Restaurant es veröffentlicht.";
}

const secImgLater = (x) => (x.kind === "receipt_logo" ? "Das Logo erscheint ab dem nächsten digitalen Beleg." : "Das Bild erscheint mit der nächsten Veröffentlichung des Restaurants.");

function renderSecImages(data) {
  const counts = data?.counts || {};
  const rows = Array.isArray(data?.rows) ? data.rows : [];
  secImgSetCount(counts.pending);
  secImgObserver?.disconnect();
  const status = $("sec-img-status").value;
  const pending = Number(counts.pending || 0);
  const parts = [Number(counts.business) ? repCount(counts.business, "Restaurant-Inhalt", "Restaurant-Inhalte") : "", Number(counts.avatar) ? repCount(counts.avatar, "Profilbild", "Profilbilder") : "",
    Number(counts.held) ? `${secNum(counts.held)} davon für Gäste ausgeblendet` : ""].filter(Boolean).join(", ");
  const intro = `<p class="muted sec-note">Hier landen Bilder, die die Prüf-KI nicht prüfen konnte. ${pending ? `${repCount(pending, "Bild wartet", "Bilder warten")} auf Prüfung${parts ? ` (${parts})` : ""}.` : ""}${rows.some((x) => x.has_image) ? " Die Vorschau ist unscharf, bis du sie antippst." : ""}</p>`;
  if (!rows.length) {
    $("sec-content").innerHTML = intro + `<div class="sec-card sec-empty-card">${secIcon("check", 22)}<p>${status === "pending" ? "Kein Bild wartet auf Prüfung." : "Keine Bilder für diese Auswahl."}</p></div>`;
    return;
  }
  $("sec-content").innerHTML = intro + `<div class="img-grid">${rows.map((x, i) => {
    const st = SEC_IMG_STATUS[x.status] || [x.status, "none"];
    const kind = SEC_IMG_KIND[x.kind] || x.context || "Bild";
    const link = x.restaurant?.link && /^https:\/\/reservierung\.haviko\.de\/\?r=[0-9a-f-]{36}$/i.test(x.restaurant.link) ? x.restaurant.link : "";
    const state = secImgState(x);
    const decided = x.status !== "pending" && x.decided_at
      ? `<p class="img-decided">Entschieden am ${escapeHTML(fmtDate(x.decided_at))}${x.decided_by ? ` von ${escapeHTML(x.decided_by)}` : x.status === "cleared" ? " von der Prüf-KI" : ""}${x.note ? `<br>${x.status === "rejected" ? "Grund" : "Notiz"}: ${escapeHTML(x.note)}` : ""}${x.status === "approved" && !x.applied ? `<br>${x.source === "avatar" ? "Nicht übernommen, das Konto hat inzwischen ein anderes Profilbild." : escapeHTML(secImgLater(x))}` : ""}</p>` : "";
    return `<article class="img-card" data-img-i="${i}">
      <div class="img-thumb${x.has_image ? "" : " img-thumb--none"}">${x.has_image
        ? `<button type="button" class="img-reveal" data-img-reveal="${i}" aria-label="Vorschau scharf anzeigen"><span class="img-wait">Lädt …</span></button>`
        : `<span class="img-wait">${x.status === "pending" ? "Keine Vorschau vorhanden" : "Vorschau nach der Entscheidung gelöscht"}</span>`}</div>
      <div class="img-body">
        <div class="appeal-row-top"><span class="appeal-row-name">${escapeHTML(kind)}</span><span class="badge status-${st[1]}">${escapeHTML(st[0])}</span></div>
        <p class="img-where">${secIcon(x.source === "avatar" ? "user" : "inbox", 14)} <span>${escapeHTML(secImgWhere(x))}</span></p>
        <p class="img-meta">${escapeHTML(fmtDate(x.created_at))}${Number(x.bytes) ? ` · ${escapeHTML(secSize(x.bytes))}` : ""}</p>
        ${state ? `<p class="img-state">${escapeHTML(state)}</p>` : ""}
        ${decided}
        <div class="appeal-actions">
          ${x.status === "pending" ? `<button class="confirm small" data-img-act="approve" data-img-id="${i}">${secIcon("check", 14)} Freigeben</button>
            <button class="danger small" data-img-act="reject" data-img-id="${i}">Ablehnen</button>` : ""}
          ${link ? `<a class="button-link secondary small" href="${escapeAttr(link)}" target="_blank" rel="noopener noreferrer">Restaurantseite ${secIcon("arrow", 14)}</a>` : ""}
        </div>
      </div>
    </article>`;
  }).join("")}</div>`;

  $("sec-content").querySelectorAll("[data-img-act]").forEach((b) => b.addEventListener("click", () => secImgDecide(rows[Number(b.dataset.imgId)], b.dataset.imgAct)));
  $("sec-content").querySelectorAll("[data-img-reveal]").forEach((b) => b.addEventListener("click", () => b.classList.toggle("is-shown")));
  const load = (b) => secImgLoad(b, rows[Number(b.dataset.imgReveal)]);
  if ("IntersectionObserver" in window) {
    secImgObserver = new IntersectionObserver((entries) => entries.forEach((e) => {
      if (e.isIntersecting) { secImgObserver.unobserve(e.target); load(e.target); }
    }), { rootMargin: "200px" });
    $("sec-content").querySelectorAll("[data-img-reveal]").forEach((b) => secImgObserver.observe(b));
  } else {
    $("sec-content").querySelectorAll("[data-img-reveal]").forEach(load);
  }
}

async function secImgLoad(button, x) {
  if (!button || !x) return;
  const wait = button.querySelector(".img-wait");
  try {
    let src = secImgCache.get(x.id);
    if (!src) {
      const data = await rpc("admin_image_review_image", { p_id: x.id });
      src = typeof data?.image === "string" ? data.image : "";
      if (src) secImgCache.set(x.id, src);
    }
    if (!SEC_IMG_SRC_RE.test(src)) { if (wait) wait.textContent = "Keine Vorschau möglich"; button.disabled = true; return; }
    const img = new Image();
    img.alt = `${SEC_IMG_KIND[x.kind] || "Bild"} zur Prüfung`;
    img.decoding = "async";
    img.onload = () => { wait?.remove(); button.classList.add("has-img"); };
    img.onerror = () => { img.remove(); if (wait) wait.textContent = "Keine Vorschau möglich"; button.disabled = true; };
    img.src = src;
    button.prepend(img);
  } catch {
    if (wait) wait.textContent = "Vorschau nicht verfügbar";
  }
}

function secImgDecide(x, act) {
  if (!x) return;
  const kind = SEC_IMG_KIND[x.kind] || "Bild";
  const where = secImgWhere(x);
  const approve = act === "approve";
  const text = approve
    ? (x.source === "avatar"
      ? `${kind} von ${where}. Nach der Freigabe wird es sofort als Profilbild gesetzt.`
      : `${kind} von ${where}. Nach der Freigabe ist es wieder für Gäste sichtbar.`)
    : (x.source === "avatar"
      ? `${kind} von ${where}. Das bisherige Profilbild bleibt. Die Person kann ein anderes Bild hochladen.`
      : `${kind} von ${where}. Das Bild bleibt für Gäste ausgeblendet, auch wenn es erneut veröffentlicht wird.`);
  modOpen({
    title: approve ? "Bild freigeben" : "Bild ablehnen", text, confirm: approve ? "Freigeben" : "Ablehnen", danger: !approve, required: !approve,
    placeholder: approve ? "" : "z. B. Nacktheit, Gewaltdarstellung, fremdes Logo",
    run: async (note) => {
      let res;
      if (approve && x.source === "avatar") res = await invokeFunction("admin-image-review", { action: "approve_avatar", id: x.id, note: note || null });
      else res = await rpc("admin_image_review_decide", { p_id: x.id, p_approve: approve, p_note: note || null });
      secImgCache.delete(x.id);
      sec.audit = null;
      if (!approve) secFlash("Abgelehnt. Der Vorgang steht im Audit-Log.");
      else if (x.source === "avatar") secFlash(res?.applied === false ? "Freigegeben. Das Konto hat inzwischen ein anderes Profilbild, deshalb wurde nichts geändert." : "Freigegeben. Das Profilbild ist jetzt gesetzt.");
      else secFlash(res?.applied ? "Freigegeben. Das Bild ist wieder für Gäste sichtbar." : `Freigegeben. ${secImgLater(x)}`);
      loadSecurity({ quiet: true });
    }
  });
}

/* ---------- Audit-Log (vorhandene Funktion admin_audit_log, Filter und Suche hier) ---------- */
function secAuditDetails(a) {
  const d = a.details || {};
  if (a.action === "rate_limit_release") {
    return [SEC_AREA[d.area] || d.area, SEC_KEY_KIND[d.key_kind], d.attempts != null ? `${secNum(d.attempts)} Versuche` : "", d.reason ? `Grund: ${d.reason}` : ""].filter(Boolean).join(" · ");
  }
  if (a.action === "haviko_web_block" || a.action === "haviko_web_unblock") {
    return [d.title, a.action === "haviko_web_unblock" && d.was_blocked === false ? "Meldungen verworfen" : "", d.reason ? `Grund: ${d.reason}` : "",
      Number(d.reports_resolved) ? `${secNum(d.reports_resolved)} ${Number(d.reports_resolved) === 1 ? "Meldung" : "Meldungen"} erledigt` : ""].filter(Boolean).join(" · ");
  }
  if (a.action === "image_review_approve" || a.action === "image_review_reject") {
    return [SEC_IMG_KIND[d.kind] || d.context, d.restaurant, d.account, d.reason ? `${a.action === "image_review_reject" ? "Grund" : "Notiz"}: ${d.reason}` : "",
      a.action === "image_review_approve" && d.source === "avatar" && d.applied === false ? "nicht übernommen (anderes Profilbild gesetzt)" : ""].filter(Boolean).join(" · ");
  }
  if (a.action === "security_settings_update" && d.before && d.after) {
    const b = d.before, n = d.after, parts = [];
    const pair = (x, y, f) => `${f(x)} / ${f(y)}`;
    const pct = (x) => secPct(x, 1);
    if (Number(b.storage_warn) !== Number(n.storage_warn) || Number(b.storage_critical) !== Number(n.storage_critical)) {
      parts.push(`Speicher ${pair(b.storage_warn, b.storage_critical, pct)} → ${pair(n.storage_warn, n.storage_critical, pct)}`);
    }
    if (Number(b.moderation_daily_warn) !== Number(n.moderation_daily_warn) || Number(b.moderation_daily_critical) !== Number(n.moderation_daily_critical)) {
      parts.push(`Prüf-KI ${pair(b.moderation_daily_warn, b.moderation_daily_critical, secNum)} → ${pair(n.moderation_daily_warn, n.moderation_daily_critical, secNum)}`);
    }
    if (b.notify_email !== n.notify_email) parts.push(`E-Mail bei Warnung ${n.notify_email ? "an" : "aus"}`);
    return parts.join(" · ");
  }
  return Object.entries(d).filter(([, v]) => v !== null && v !== "").map(([k, v]) => `${k}: ${typeof v === "object" ? JSON.stringify(v) : v}`).join(" · ");
}

function renderSecAudit() {
  const all = sec.audit || [];
  const actSel = $("sec-action").value;
  const actions = [...new Set(all.map((a) => a.action))].sort((x, y) => (AUDIT_LABEL[x] || x).localeCompare(AUDIT_LABEL[y] || y, "de"));
  $("sec-action").innerHTML = `<option value="">Alle Aktionen</option>` + actions.map((a) => `<option value="${escapeAttr(a)}"${a === actSel ? " selected" : ""}>${escapeHTML(AUDIT_LABEL[a] || a)}</option>`).join("");
  const since = Date.now() - (Number($("sec-days").value) || 7) * 86400000;
  const q = $("sec-search").value.trim().toLowerCase();
  const rows = all.filter((a) => new Date(a.created_at).getTime() >= since && (!actSel || a.action === actSel)
    && (!q || [AUDIT_LABEL[a.action] || a.action, a.admin_email, a.target_type, a.target_id, JSON.stringify(a.details || {})].join(" ").toLowerCase().includes(q)));
  const pages = Math.max(1, Math.ceil(rows.length / SEC_PAGE));
  sec.auditPage = Math.min(sec.auditPage, pages - 1);
  const page = rows.slice(sec.auditPage * SEC_PAGE, (sec.auditPage + 1) * SEC_PAGE);
  $("sec-content").innerHTML = (all.length >= 1000 ? `<p class="muted sec-note">Es werden die letzten 1.000 Einträge durchsucht.</p>` : "") +
    (page.length ? `<div class="web-table sec-table"><div class="web-row web-head audit"><span>Zeit</span><span>Admin</span><span>Aktion</span><span>Ziel</span><span>Details</span></div>` + page.map((a) => `
      <div class="web-row audit"><span>${escapeHTML(fmtDate(a.created_at))}</span><span>${escapeHTML(a.admin_email || "–")}</span><span>${escapeHTML(AUDIT_LABEL[a.action] || a.action)}</span><span>${escapeHTML(SEC_TARGET[a.target_type] || a.target_type)}<br><small class="muted">${escapeHTML(a.target_id || "")}</small></span><span><small>${escapeHTML(secAuditDetails(a))}</small></span></div>`).join("") + `</div>
      <div class="sec-pager"><span class="muted">${secNum(sec.auditPage * SEC_PAGE + 1)}–${secNum(sec.auditPage * SEC_PAGE + page.length)} von ${secNum(rows.length)}</span>
        <button class="secondary small" id="sec-aprev"${sec.auditPage <= 0 ? " disabled" : ""}>Zurück</button>
        <button class="secondary small" id="sec-anext"${sec.auditPage >= pages - 1 ? " disabled" : ""}>Weiter</button></div>`
      : `<div class="sec-card sec-empty-card">${secIcon("check", 22)}<p>Keine Einträge für diese Auswahl.</p></div>`);
  $("sec-aprev")?.addEventListener("click", () => { sec.auditPage -= 1; renderSecAudit(); });
  $("sec-anext")?.addEventListener("click", () => { sec.auditPage += 1; renderSecAudit(); });
}

/* ---------- Schwellen und Benachrichtigung (admin_security_settings / admin_security_set_settings) ---------- */
const SEC_NOTE_STATUS = { pending: ["Wird verschickt", "pending"], sending: ["Wird verschickt", "pending"], sent: ["Verschickt", "approved"], failed: ["Fehlgeschlagen", "rejected"] };
const SEC_THR_ERR = {
  invalid_storage: "Dateispeicher: Bitte Werte zwischen 1 und 100 % eingeben. Der Hinweis muss unter der Warnung liegen.",
  invalid_moderation: "Prüf-KI: Bitte ganze Zahlen zwischen 1 und 1.000.000 eingeben. Der Hinweis muss unter der Warnung liegen."
};
const secPctInput = (share) => String(Math.round(Number(share || 0) * 1000) / 10).replace(".", ",");
const secParse = (value) => { const t = String(value ?? "").trim().replace(/\./g, "").replace(",", "."); return t === "" ? NaN : Number(t); };
const secParsePct = (value) => Number(String(value ?? "").trim().replace(",", "."));

function secThrField(id, label, value, suffix, hint) {
  return `<label class="sec-field" for="${id}"><span>${escapeHTML(label)}</span>
    <span class="sec-input"><input id="${id}" type="text" inputmode="decimal" autocomplete="off" value="${escapeAttr(value)}" aria-describedby="${id}-hint"><i>${escapeHTML(suffix)}</i></span>
    <small id="${id}-hint">${escapeHTML(hint)}</small></label>`;
}

function renderSecSettings(data) {
  sec.settings = data || {};
  const t = sec.settings.thresholds || {}, d = sec.settings.defaults || {}, cur = sec.settings.current || {};
  const notes = sec.settings.notifications || [];
  const recipients = Number(sec.settings.recipients || 0);
  const noteRows = notes.map((n) => {
    const [label, cls] = SEC_NOTE_STATUS[n.status] || [n.status, "none"];
    const value = n.kind === "storage" ? secPct(n.value, 1)
      : n.kind === "outage" ? `${secNum(n.value)} ${Number(n.value) === 1 ? "Bereich" : "Bereiche"}` : `ca. ${secNum(n.value)}`;
    const detail = n.status === "sent" ? `an ${secNum(n.recipients)} ${Number(n.recipients) === 1 ? "Adresse" : "Adressen"}` : "";
    const kind = n.kind === "storage" ? "Dateispeicher" : n.kind === "outage" ? "Ausfall (Systemstatus)" : "Prüf-KI-Aufrufe";
    return `<tr><th scope="row">${escapeHTML(secWhen(n.sent_at || n.created_at))}</th><td>${escapeHTML(kind)}</td>
      <td class="num">${escapeHTML(value)}</td><td><span class="badge status-${cls}">${escapeHTML(label)}</span>${detail ? ` <small class="muted">${escapeHTML(detail)}</small>` : ""}</td></tr>`;
  }).join("");

  $("sec-content").innerHTML = `
    <p class="muted sec-note">Ab diesen Werten erscheinen Hinweise (gelb) und Warnungen (rot) im Security Center, auf der Startseite und am Reiter. Jede Änderung steht im Audit-Log.</p>
    <form id="sec-thr-form" class="sec-thr" novalidate>
      <div class="sec-grid">
        <section class="sec-card">
          <div class="sec-card-head"><h3 class="sec-h-ic">${secIcon("database", 16)} Dateispeicher</h3><span class="sec-now">Jetzt ${escapeHTML(secPct(cur.storage_share, 1))}</span></div>
          <p class="sec-thr-desc">Anteil am gemeinsamen Datei-Limit aller haviko. IDs (${escapeHTML(secSize(cur.storage_global))}).</p>
          <div class="sec-thr-row">
            ${secThrField("thr-sw", "Hinweis ab", secPctInput(t.storage_warn), "%", `Standard ${secPctInput(d.storage_warn)} %`)}
            ${secThrField("thr-sc", "Warnung ab", secPctInput(t.storage_critical), "%", `Standard ${secPctInput(d.storage_critical)} %`)}
          </div>
        </section>
        <section class="sec-card">
          <div class="sec-card-head"><h3 class="sec-h-ic">${secIcon("chip", 16)} Prüf-KI-Aufrufe</h3><span class="sec-now">Jetzt ca. ${escapeHTML(secNum(cur.moderation_estimate))}</span></div>
          <p class="sec-thr-desc">Geschätzte Prüfungen in 24 Stunden (Untergrenze).</p>
          <div class="sec-thr-row">
            ${secThrField("thr-mw", "Hinweis ab", secNum(t.moderation_daily_warn), "pro Tag", `Standard ${secNum(d.moderation_daily_warn)}`)}
            ${secThrField("thr-mc", "Warnung ab", secNum(t.moderation_daily_critical), "pro Tag", `Standard ${secNum(d.moderation_daily_critical)}`)}
          </div>
        </section>
        <section class="sec-card sec-wide">
          <div class="sec-card-head"><h3 class="sec-h-ic">${secIcon("mail", 16)} Benachrichtigung</h3></div>
          <label class="sec-switch">
            <input type="checkbox" id="thr-notify" role="switch"${sec.settings.notify_email ? " checked" : ""}>
            <span class="sec-switch-ui" aria-hidden="true"></span>
            <span class="sec-switch-t"><b>E-Mail an Super-Admins bei Warnung</b>
              <small>${recipients ? `Geht an ${secNum(recipients)} hinterlegte ${recipients === 1 ? "Adresse" : "Adressen"}.` : "Es ist keine Super-Admin-Adresse hinterlegt."} Geprüft wird alle 15 Minuten, zu jeder Warnung kommt höchstens eine E-Mail in 24 Stunden. Hinweise (gelb) lösen keine E-Mail aus. Fällt im Systemstatus ein Bereich aus, kommt ebenfalls eine E-Mail (höchstens eine je Bereich in 24 Stunden).</small></span>
          </label>
          ${sec.settings.check_active === false ? `<p class="sec-thr-off">${secIcon("alert", 14)} Die automatische Prüfung ist zurzeit nicht aktiv.</p>` : ""}
          <h4 class="sec-sub">Zuletzt verschickt</h4>
          ${notes.length ? `<table class="sec-mini"><thead><tr><th scope="col">Zeit</th><th scope="col">Warnung</th><th scope="col" class="num">Wert</th><th scope="col">Status</th></tr></thead><tbody>${noteRows}</tbody></table>`
            : `<p class="muted sec-empty">Bisher war keine E-Mail nötig.</p>`}
        </section>
      </div>
      <p id="sec-thr-error" class="form-error hidden" role="alert"></p>
      <div class="sec-thr-actions">
        <span class="muted">${sec.settings.changed_at ? `Zuletzt geändert am ${escapeHTML(fmtDate(sec.settings.changed_at))}` : "Es gelten die Standardwerte."}</span>
        <button type="button" class="secondary" id="sec-thr-defaults">Standardwerte einsetzen</button>
        <button type="submit" class="primary" id="sec-thr-save">Speichern</button>
      </div>
    </form>`;

  $("sec-thr-defaults").addEventListener("click", () => {
    $("thr-sw").value = secPctInput(d.storage_warn);
    $("thr-sc").value = secPctInput(d.storage_critical);
    $("thr-mw").value = secNum(d.moderation_daily_warn);
    $("thr-mc").value = secNum(d.moderation_daily_critical);
    $("sec-thr-error").classList.add("hidden");
  });
  $("sec-thr-form").addEventListener("submit", (event) => { event.preventDefault(); secSaveSettings(); });
}

function secThrError(text, fieldId) {
  $("sec-thr-error").textContent = text;
  $("sec-thr-error").classList.remove("hidden");
  if (fieldId) $(fieldId).focus();
}

async function secSaveSettings() {
  const sw = secParsePct($("thr-sw").value), sc = secParsePct($("thr-sc").value);
  const mw = secParse($("thr-mw").value), mc = secParse($("thr-mc").value);
  const notify = $("thr-notify").checked;
  $("sec-thr-error").classList.add("hidden");
  if (![sw, sc].every((x) => Number.isFinite(x) && x >= 1 && x <= 100) || sw >= sc) return secThrError(SEC_THR_ERR.invalid_storage, "thr-sw");
  if (![mw, mc].every((x) => Number.isInteger(x) && x >= 1 && x <= 1000000) || mw >= mc) return secThrError(SEC_THR_ERR.invalid_moderation, "thr-mw");
  const t = sec.settings?.thresholds || {};
  const same = Math.round(sw * 10) === Math.round(Number(t.storage_warn) * 1000) && Math.round(sc * 10) === Math.round(Number(t.storage_critical) * 1000)
    && mw === Number(t.moderation_daily_warn) && mc === Number(t.moderation_daily_critical) && notify === Boolean(sec.settings?.notify_email);
  if (same) { secFlash("Es gab nichts zu speichern."); return; }
  const button = $("sec-thr-save");
  button.disabled = true;
  try {
    const data = await rpc("admin_security_set_settings", {
      p_storage_warn: Math.round(sw * 10) / 1000, p_storage_critical: Math.round(sc * 10) / 1000,
      p_moderation_warn: mw, p_moderation_critical: mc, p_notify_email: notify
    });
    renderSecSettings(data);
    sec.audit = null;
    loadSecurityAlerts();
    secFlash("Gespeichert. Die Änderung steht im Audit-Log.");
  } catch (error) {
    button.disabled = false;
    const code = /invalid_(storage|moderation)/.exec(error?.message || "")?.[0];
    if (code) secThrError(SEC_THR_ERR[code], code === "invalid_storage" ? "thr-sw" : "thr-mw");
    else if (missingFn(error)) secThrError(SEC_SETUP);
    else if (/Access denied/i.test(error?.message || "")) secThrError("Kein Zugriff. Bitte abmelden und mit dem Code aus der Authenticator-App neu anmelden.");
    else secThrError(error?.message || "Das hat nicht geklappt.");
  }
}

/* ---------- Bedienelemente ---------- */
document.querySelectorAll("#sec-seg .seg-btn").forEach((b) => b.addEventListener("click", () => {
  sec.view = b.dataset.sec;
  $("sec-flash").classList.add("hidden");
  sec.offset = 0;
  sec.auditPage = 0;
  loadSecurity();
}));
document.querySelectorAll("#sec-range .seg-btn").forEach((b) => b.addEventListener("click", () => {
  sec.range = b.dataset.range;
  secToolbar();
  renderSecOverview();
}));
$("sec-refresh").addEventListener("click", () => { if (sec.view === "audit") sec.audit = null; loadSecurity({ quiet: true }); });
["sec-type", "sec-app", "sec-days"].forEach((id) => $(id).addEventListener("change", () => {
  sec.offset = 0;
  sec.auditPage = 0;
  if (sec.view === "audit") renderSecAudit(); else loadSecurity();
}));
$("sec-action").addEventListener("change", () => { sec.auditPage = 0; renderSecAudit(); });
["sec-img-status", "sec-img-source"].forEach((id) => $(id).addEventListener("change", () => loadSecurity()));
$("sec-search").addEventListener("input", () => { clearTimeout(sec.timer); sec.timer = setTimeout(() => { sec.auditPage = 0; renderSecAudit(); }, 200); });
window.addEventListener("resize", () => {
  clearTimeout(sec.resizeTimer);
  sec.resizeTimer = setTimeout(() => { if (!$("security-view").classList.contains("hidden") && sec.view === "overview") renderSecChart(); }, 150);
});

boot();
