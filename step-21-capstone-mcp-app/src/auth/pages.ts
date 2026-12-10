/**
 * The three pages a person sees while connecting Claude or ChatGPT:
 *
 * 1. /login: sign in, or create an account (which also creates a personal company).
 * 2. /select-company: shown only when the person belongs to more than one company.
 * 3. /consent: approve the app's access.
 *
 * Better Auth redirects to each page with a signed query (`sig` plus the signed
 * parameter names). The page sends that query back as `oauth_query`, so the
 * server can resume the same authorization request it started. The pages are
 * plain HTML with a small script: every value from the URL or the server is
 * inserted with textContent, never as HTML.
 *
 * Layout follows two shadcn/ui blocks from 21st.dev, rebuilt as plain HTML and
 * CSS so the Worker ships no front-end bundle: the centred sign-in card of
 * "Login with SSO" (blocks.so) and Supabase's "OAuth Consent Card".
 */

const STYLE = `
  :root {
    color-scheme: light;
    --page: #f6f6f7; --card: #ffffff; --fg: #0b0b0f; --muted: #6b6b76;
    --border: #e4e4e9; --input: #dcdce2; --subtle: #f3f3f5;
    --primary: #17171c; --primary-fg: #fafafa; --ring: #9b9ba6;
    --danger: #c2261c; --danger-bg: #fdf0ef; --brand: #2f6f4f;
    --shadow: 0 1px 2px rgba(16, 16, 24, .04), 0 8px 24px rgba(16, 16, 24, .06);
  }
  @media (prefers-color-scheme: dark) {
    :root {
      color-scheme: dark;
      --page: #09090b; --card: #111114; --fg: #f4f4f5; --muted: #9d9da8;
      --border: #26262c; --input: #303037; --subtle: #18181c;
      --primary: #f4f4f5; --primary-fg: #141418; --ring: #5c5c66;
      --danger: #f2786f; --danger-bg: #2a1413; --brand: #6fc39a;
      --shadow: 0 1px 2px rgba(0, 0, 0, .4);
    }
  }
  * { box-sizing: border-box; }
  [hidden] { display: none !important; }
  html, body { height: 100%; }
  body {
    margin: 0; display: grid; place-items: center; min-height: 100dvh; padding: 24px 16px;
    background: var(--page); color: var(--fg);
    font: 14px/1.5 ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .card { width: 100%; max-width: 400px; background: var(--card); border: 1px solid var(--border); border-radius: 12px; box-shadow: var(--shadow); overflow: hidden; }
  .card-header { padding: 32px 28px 8px; text-align: center; }
  .card-content { padding: 20px 28px 28px; }
  .card-footer { border-top: 1px solid var(--border); padding: 14px 28px; text-align: center; color: var(--muted); font-size: 13px; }
  .mark { display: inline-grid; place-items: center; width: 44px; height: 44px; border-radius: 10px; background: var(--primary); color: var(--primary-fg); margin-bottom: 16px; }
  h1 { margin: 0; font-size: 20px; font-weight: 600; letter-spacing: -.015em; text-wrap: balance; }
  .lead { margin: 6px 0 0; color: var(--muted); text-wrap: pretty; }
  .field { display: grid; gap: 6px; margin-bottom: 16px; }
  .field-head { display: flex; align-items: center; justify-content: space-between; }
  label { font-size: 13px; font-weight: 500; }
  .hint { color: var(--muted); font-size: 12px; }
  input {
    width: 100%; height: 40px; padding: 0 12px; font: inherit; color: var(--fg);
    background: var(--card); border: 1px solid var(--input); border-radius: 8px;
    transition: border-color .15s, box-shadow .15s;
  }
  input::placeholder { color: var(--muted); opacity: .8; }
  input:focus-visible { outline: none; border-color: var(--ring); box-shadow: 0 0 0 3px color-mix(in srgb, var(--ring) 30%, transparent); }
  .password { position: relative; }
  .password input { padding-right: 40px; }
  .reveal {
    position: absolute; inset: 0 0 0 auto; width: 40px; display: grid; place-items: center;
    background: none; border: 0; border-radius: 0 8px 8px 0; color: var(--muted); cursor: pointer;
  }
  .reveal:hover { color: var(--fg); }
  .reveal:focus-visible { outline: 2px solid var(--ring); outline-offset: -2px; }
  .btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 8px; width: 100%; height: 40px;
    padding: 0 16px; font: inherit; font-weight: 500; border-radius: 8px; border: 1px solid transparent; cursor: pointer;
    transition: background-color .15s, opacity .15s;
  }
  a.btn { text-decoration: none; }
  .btn-primary { background: var(--primary); color: var(--primary-fg); }
  .btn-primary:hover { background: color-mix(in srgb, var(--primary) 88%, var(--page)); }
  .btn-outline { background: var(--card); color: var(--fg); border-color: var(--input); }
  .btn-outline:hover { background: var(--subtle); }
  .btn:focus-visible { outline: none; box-shadow: 0 0 0 3px color-mix(in srgb, var(--ring) 40%, transparent); }
  .btn:disabled { opacity: .55; cursor: default; }
  .btn .spin { display: none; width: 14px; height: 14px; border: 2px solid currentColor; border-right-color: transparent; border-radius: 50%; animation: spin .7s linear infinite; }
  .btn[aria-busy="true"] .spin { display: inline-block; }
  @keyframes spin { to { transform: rotate(360deg); } }
  .link { color: var(--fg); font-weight: 500; background: none; border: 0; padding: 0; font: inherit; cursor: pointer; text-decoration: underline; text-underline-offset: 3px; text-decoration-color: var(--input); }
  .link:hover { text-decoration-color: currentColor; }
  .alert { display: none; margin: 0 0 16px; padding: 10px 12px; border-radius: 8px; background: var(--danger-bg); color: var(--danger); font-size: 13px; }
  .alert.show { display: block; }
  .pair { display: flex; align-items: center; justify-content: center; margin-bottom: 16px; }
  .avatar { width: 44px; height: 44px; border-radius: 999px; border: 1px solid var(--border); background: var(--subtle); display: grid; place-items: center; font-weight: 600; }
  .avatar.brand { background: var(--primary); color: var(--primary-fg); border-color: var(--primary); }
  .avatar img { width: 100%; height: 100%; border-radius: inherit; object-fit: cover; }
  .pair .line { width: 32px; height: 1px; background: var(--border); }
  dl { margin: 0 0 16px; border: 1px solid var(--border); border-radius: 10px; }
  dl > div { display: flex; justify-content: space-between; gap: 24px; padding: 12px 14px; }
  dl > div + div { border-top: 1px solid var(--border); }
  dt { color: var(--muted); flex: none; }
  dd { margin: 0; text-align: right; font-weight: 500; min-width: 0; overflow-wrap: anywhere; }
  ul.grants { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
  ul.grants li { display: flex; gap: 10px; align-items: flex-start; }
  ul.grants svg { flex: none; margin-top: 3px; color: var(--brand); }
  .note { color: var(--muted); font-size: 13px; margin: 0 0 20px; }
  .note.spaced { margin-top: 16px; }
  .actions { display: flex; gap: 8px; }
  .actions .btn { flex: 1; }
  ul.companies { list-style: none; margin: 0; padding: 0; border: 1px solid var(--border); border-radius: 10px; overflow: hidden; }
  ul.companies li + li { border-top: 1px solid var(--border); }
  .company {
    display: flex; align-items: center; gap: 12px; width: 100%; padding: 12px 14px; font: inherit; color: var(--fg);
    background: var(--card); border: 0; text-align: left; cursor: pointer; transition: background-color .15s;
  }
  .company:hover { background: var(--subtle); }
  .company:focus-visible { outline: 2px solid var(--ring); outline-offset: -2px; }
  .company:disabled { opacity: .55; cursor: default; }
  .company .avatar { width: 32px; height: 32px; border-radius: 8px; font-size: 13px; }
  .company .meta { flex: 1; min-width: 0; }
  .company .name { font-weight: 500; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .company .sub { color: var(--muted); font-size: 12px; }
  .company .chev { color: var(--muted); }
  .skeleton { height: 56px; background: linear-gradient(90deg, var(--subtle), var(--card), var(--subtle)); background-size: 200% 100%; animation: shimmer 1.2s infinite; }
  @keyframes shimmer { to { background-position: -200% 0; } }
  @media (prefers-reduced-motion: reduce) { * { animation: none !important; transition: none !important; } }
`;

/** The Stockroom mark: a stacked box, drawn inline so the CSP needs no img-src. */
const MARK = `<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3 3.5 7.5 12 12l8.5-4.5L12 3Z"/><path d="m3.5 12 8.5 4.5 8.5-4.5"/><path d="m3.5 16.5 8.5 4.5 8.5-4.5"/></svg>`;

const CHECK = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M20 6 9 17l-5-5"/></svg>`;

/** Shared browser code: rebuild the signed OAuth query and post JSON to Better Auth. */
const COMMON_SCRIPT = `
  // Keep only the parameters covered by the signature, the same way Better Auth's
  // own client does, so the server can verify the query.
  function signedOAuthQuery() {
    const params = new URLSearchParams(location.search);
    if (!params.has("sig")) return undefined;
    const names = new Set(params.getAll("ba_param"));
    if (names.size === 0) return undefined;
    const signed = new URLSearchParams();
    for (const [key, value] of params) {
      if (key === "sig" || key === "ba_param" || names.has(key)) signed.append(key, value);
    }
    return signed.toString();
  }
  async function post(path, body) {
    const response = await fetch("/api/auth" + path, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      credentials: "same-origin",
      body: JSON.stringify({ ...body, oauth_query: signedOAuthQuery() }),
    });
    const data = await response.json().catch(() => ({}));
    if (response.status === 429) throw new Error("Too many attempts. Wait a minute and try again.");
    if (!response.ok) throw new Error(data.message || data.error_description || data.error || "Something went wrong. Please try again.");
    return data;
  }
  async function getJson(path) {
    const response = await fetch("/api/auth" + path, { credentials: "same-origin", headers: { accept: "application/json" } });
    if (!response.ok) throw new Error("Your session has ended. Start connecting again from the app.");
    return response.json();
  }
  function follow(data) {
    if (data && data.url) { location.href = data.url; return true; }
    return false;
  }
  function showError(message) {
    const box = document.getElementById("error");
    box.textContent = message;
    box.classList.toggle("show", Boolean(message));
  }
  function busy(button, on) {
    button.disabled = on;
    button.setAttribute("aria-busy", on ? "true" : "false");
  }
  function initial(text) { return (text || "?").trim().charAt(0).toUpperCase() || "?"; }
`;

function page(title: string, body: string, script: string, nonce: string, imgSrc = "'none'"): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex">
<title>${title}</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<main class="card">
${body}
</main>
<script nonce="${nonce}">${COMMON_SCRIPT}${script}</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Only our own inline code runs, the page cannot be framed (clickjacking on
      // the consent button), and requests go back to this origin only.
      "content-security-policy": `default-src 'none'; img-src ${imgSrc}; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
      "x-frame-options": "DENY",
      "referrer-policy": "no-referrer",
      "cache-control": "no-store",
    },
  });
}

function newNonce(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes));
}

export function loginPage(): Response {
  const body = `
<div class="card-header">
  <div class="mark">${MARK}</div>
  <h1 id="title">Sign in to Stockroom</h1>
  <p class="lead" id="lead">Use your Stockroom account to connect your stockroom.</p>
</div>
<div class="card-content">
  <div class="alert" id="error" role="alert"></div>
  <form id="form" novalidate>
    <div class="field" id="name-row" hidden>
      <label for="name">Full name</label>
      <input id="name" name="name" autocomplete="name" maxlength="100" placeholder="Ayesha Khan">
    </div>
    <div class="field">
      <label for="email">Email address</label>
      <input id="email" name="email" type="email" autocomplete="email" required maxlength="254" placeholder="you@company.com">
    </div>
    <div class="field">
      <div class="field-head">
        <label for="password">Password</label>
        <span class="hint" id="password-hint" hidden>At least 10 characters</span>
      </div>
      <div class="password">
        <input id="password" name="password" type="password" autocomplete="current-password" required minlength="10" maxlength="128" placeholder="Enter your password">
        <button class="reveal" id="reveal" type="button" aria-controls="password" aria-pressed="false" aria-label="Show password">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M2 12s3.5-7 10-7 10 7 10 7-3.5 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>
        </button>
      </div>
    </div>
    <button class="btn btn-primary" id="submit" type="submit"><span class="spin" aria-hidden="true"></span><span id="submit-label">Sign in</span></button>
  </form>
</div>
<div class="card-footer"><span id="switch-text">New to Stockroom?</span> <button class="link" id="switch" type="button">Create an account</button></div>`;
  const script = `
  let creating = false;
  const form = document.getElementById("form");
  const password = document.getElementById("password");
  const reveal = document.getElementById("reveal");
  reveal.addEventListener("click", () => {
    const show = password.type === "password";
    password.type = show ? "text" : "password";
    reveal.setAttribute("aria-pressed", String(show));
    reveal.setAttribute("aria-label", show ? "Hide password" : "Show password");
  });
  document.getElementById("switch").addEventListener("click", () => {
    creating = !creating;
    document.getElementById("name-row").hidden = !creating;
    document.getElementById("password-hint").hidden = !creating;
    document.getElementById("name").required = creating;
    password.autocomplete = creating ? "new-password" : "current-password";
    password.placeholder = creating ? "Choose a password" : "Enter your password";
    document.getElementById("title").textContent = creating ? "Create your account" : "Sign in to Stockroom";
    document.getElementById("lead").textContent = creating
      ? "You get your own company, and you are its admin."
      : "Use your Stockroom account to connect your stockroom.";
    document.getElementById("submit-label").textContent = creating ? "Create account" : "Sign in";
    document.getElementById("switch-text").textContent = creating ? "Already have an account?" : "New to Stockroom?";
    document.getElementById("switch").textContent = creating ? "Sign in" : "Create an account";
    showError("");
    (creating ? document.getElementById("name") : document.getElementById("email")).focus();
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const email = document.getElementById("email").value.trim();
    const name = document.getElementById("name").value.trim();
    if (creating && !name) return showError("Enter your name.");
    if (!email || !document.getElementById("email").checkValidity()) return showError("Enter a valid email address.");
    if (password.value.length < (creating ? 10 : 1)) return showError(creating ? "Use a password of at least 10 characters." : "Enter your password.");
    const button = document.getElementById("submit");
    busy(button, true);
    showError("");
    try {
      const data = creating
        ? await post("/sign-up/email", { name, email, password: password.value })
        : await post("/sign-in/email", { email, password: password.value });
      if (follow(data)) return;
      // Coming from an invitation link: go back to it now that there is a session.
      const next = new URLSearchParams(location.search).get("next") || "";
      const prefix = "/invite?id=";
      if (next.startsWith(prefix) && /^[A-Za-z0-9_-]{8,128}$/.test(next.slice(prefix.length))) { location.href = next; return; }
      showError(""); document.getElementById("lead").textContent = "You are signed in. You can close this window and go back to the app.";
    } catch (error) {
      showError(error.message);
    } finally {
      busy(button, false);
    }
  });`;
  return page("Sign in to Stockroom", body, script, newNonce());
}

export function selectCompanyPage(): Response {
  const body = `
<div class="card-header">
  <div class="mark">${MARK}</div>
  <h1>Choose a company</h1>
  <p class="lead">This connection uses the notes and role you have in the company you pick.</p>
</div>
<div class="card-content">
  <div class="alert" id="error" role="alert"></div>
  <ul class="companies" id="companies" aria-busy="true"><li class="skeleton"></li><li class="skeleton"></li></ul>
</div>
<div class="card-footer">You can connect again later to use a different company.</div>`;
  const script = `
  const CHEVRON = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m9 18 6-6-6-6"/></svg>';
  async function load() {
    const companies = await getJson("/organization/list");
    const list = document.getElementById("companies");
    list.replaceChildren();
    list.setAttribute("aria-busy", "false");
    for (const company of companies) {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.className = "company";
      const avatar = document.createElement("span");
      avatar.className = "avatar";
      avatar.textContent = initial(company.name);
      const meta = document.createElement("span");
      meta.className = "meta";
      const name = document.createElement("div");
      name.className = "name";
      name.textContent = company.name;
      const sub = document.createElement("div");
      sub.className = "sub";
      sub.textContent = String(company.slug || "").startsWith("personal-") ? "Personal company" : "Shared company";
      meta.append(name, sub);
      const chev = document.createElement("span");
      chev.className = "chev";
      chev.innerHTML = CHEVRON; // a constant icon, never data
      button.append(avatar, meta, chev);
      button.addEventListener("click", async () => {
        for (const other of list.querySelectorAll("button")) other.disabled = true;
        showError("");
        try {
          await post("/organization/set-active", { organizationId: company.id });
          follow(await post("/oauth2/continue", { postLogin: true }));
        } catch (error) {
          showError(error.message);
          for (const other of list.querySelectorAll("button")) other.disabled = false;
        }
      });
      item.append(button);
      list.append(item);
    }
  }
  load().catch((error) => { document.getElementById("companies").replaceChildren(); showError(error.message); });`;
  return page("Choose a company", body, script, newNonce());
}

export function consentPage(): Response {
  const body = `
<div class="card-header">
  <div class="pair" aria-hidden="true">
    <div class="avatar" id="client-initial">?</div>
    <div class="line"></div>
    <div class="avatar brand">${MARK}</div>
  </div>
  <h1>Allow <span id="client-title">this app</span> to connect?</h1>
  <p class="lead">Review what it can do with your Stockroom account.</p>
</div>
<div class="card-content">
  <div class="alert" id="error" role="alert"></div>
  <dl>
    <div><dt>App</dt><dd id="client-name">Loading...</dd></div>
    <div><dt>Signed in as</dt><dd id="account">Loading...</dd></div>
    <div><dt>Returns to</dt><dd id="redirect"></dd></div>
  </dl>
  <ul class="grants" id="grants"></ul>
  <p class="note spaced">Only allow apps you trust. You can disconnect it at any time from the app's settings.</p>
  <div class="actions">
    <button class="btn btn-outline" id="deny" type="button"><span class="spin" aria-hidden="true"></span>Deny</button>
    <button class="btn btn-primary" id="allow" type="button"><span class="spin" aria-hidden="true"></span>Allow access</button>
  </div>
</div>`;
  const script = `
  const CHECK = '${CHECK}';
  const params = new URLSearchParams(location.search);
  const clientId = params.get("client_id") || "";
  function setClient(name) {
    document.getElementById("client-title").textContent = name;
    document.getElementById("client-name").textContent = name;
    document.getElementById("client-initial").textContent = initial(name);
  }
  // A client known by URL (a Client ID Metadata Document) shows its host until
  // the server returns the registered name.
  let fallback = "This app";
  try { fallback = new URL(clientId).hostname; } catch {}
  setClient(fallback);
  try { document.getElementById("redirect").textContent = new URL(params.get("redirect_uri") || "").host; } catch {}
  // Show the app's own logo only when its identity is proven by its domain: a
  // client ID that is an https URL (a Client ID Metadata Document) and a logo on
  // https. A client that registered itself could claim any logo, so it keeps the
  // plain initial and cannot pose as a well-known app.
  // Candidates in order; the first one that loads replaces the initial.
  function showLogo(candidates) {
    if (!clientId.startsWith("https://")) return;
    const urls = candidates.filter((url) => { try { return new URL(url).protocol === "https:"; } catch { return false; } });
    const tryNext = () => {
      const url = urls.shift();
      if (!url) return;
      const img = document.createElement("img");
      img.alt = "";
      img.referrerPolicy = "no-referrer";
      img.addEventListener("load", () => document.getElementById("client-initial").replaceChildren(img));
      img.addEventListener("error", tryNext);
      img.src = url;
    };
    tryNext();
  }
  getJson("/oauth2/public-client?client_id=" + encodeURIComponent(clientId))
    .then((client) => {
      if (client && client.client_name) setClient(String(client.client_name).slice(0, 80));
      // The app's own logo first. If its document has none, use the standard icons
      // from the domain that hosts its client ID, which is the domain we verified.
      const candidates = [];
      if (client && client.logo_uri) candidates.push(String(client.logo_uri));
      try {
        const origin = new URL(clientId).origin;
        candidates.push(origin + "/apple-touch-icon.png", origin + "/favicon.ico");
      } catch {}
      showLogo(candidates);
    })
    .catch(() => {});
  getJson("/get-session")
    .then((session) => { document.getElementById("account").textContent = (session && session.user && session.user.email) || "Not signed in"; })
    .catch((error) => { document.getElementById("account").textContent = "Not signed in"; showError(error.message); });
  const labels = {
    openid: "Confirm who you are",
    profile: "See your name",
    email: "See your email address",
    offline_access: "Stay connected until you disconnect it",
  };
  const scopes = (params.get("scope") || "").split(" ").filter(Boolean);
  const list = document.getElementById("grants");
  // Every connection can use the server's tools; the scopes add identity details on top.
  for (const text of ["Use Stockroom Inventory's tools for you in the chosen company", ...scopes.map((scope) => labels[scope] || scope)]) {
    const item = document.createElement("li");
    const icon = document.createElement("span");
    icon.innerHTML = CHECK; // a constant icon, never data
    const label = document.createElement("span");
    label.textContent = text;
    item.append(icon.firstChild, label);
    list.append(item);
  }
  const allow = document.getElementById("allow");
  const deny = document.getElementById("deny");
  async function decide(accept, button) {
    allow.disabled = deny.disabled = true;
    busy(button, true);
    showError("");
    try { follow(await post("/oauth2/consent", { accept })); }
    catch (error) {
      showError(error.message);
      allow.disabled = deny.disabled = false;
      busy(button, false);
    }
  }
  allow.addEventListener("click", () => decide(true, allow));
  deny.addEventListener("click", () => decide(false, deny));`;
  // Only the consent page loads an image: the app's logo, from https.
  return page("Allow access", body, script, newNonce(), "https:");
}

/**
 * Accepting an invitation. The invitee opens the link an admin passed on,
 * signs in (or creates an account) with the invited email address, and accepts.
 * Better Auth's organization plugin checks that the signed-in user's email
 * matches the invitation and that it is still pending and not expired.
 */
export function invitePage(): Response {
  const body = `
<div class="card-header">
  <div class="mark">${MARK}</div>
  <h1 id="title">Join a company on Stockroom</h1>
  <p class="lead" id="lead">Checking your invitation.</p>
</div>
<div class="card-content">
  <div class="alert" id="error" role="alert"></div>
  <dl class="details" id="details" hidden>
    <div><dt>Company</dt><dd id="company"></dd></div>
    <div><dt>Invited by</dt><dd id="inviter"></dd></div>
    <div><dt>Role</dt><dd id="role"></dd></div>
    <div><dt>Signed in as</dt><dd id="me"></dd></div>
  </dl>
  <a class="btn btn-primary" id="signin" href="/login" hidden>Sign in or create an account</a>
  <button class="btn btn-primary" id="accept" type="button" hidden><span class="spin" aria-hidden="true"></span><span>Accept invitation</span></button>
</div>
<div class="card-footer" id="footer">The server sends no email. You got this link from an admin of the company.</div>`;
  const script = `
  const id = new URLSearchParams(location.search).get("id") || "";
  const lead = document.getElementById("lead");
  async function start() {
    if (!/^[A-Za-z0-9_-]{8,128}$/.test(id)) { lead.textContent = ""; return showError("This invitation link is not complete. Ask the admin to send it again."); }
    const session = await fetch("/api/auth/get-session", { credentials: "same-origin", headers: { accept: "application/json" } }).then((r) => r.ok ? r.json() : null).catch(() => null);
    if (!session || !session.user) {
      lead.textContent = "Sign in, or create an account, with the email address the invitation was sent to. You will come back here.";
      const link = document.getElementById("signin");
      link.href = "/login?next=" + encodeURIComponent("/invite?id=" + id);
      link.hidden = false;
      return;
    }
    document.getElementById("me").textContent = session.user.email;
    try {
      const invitation = await getJson("/organization/get-invitation?id=" + encodeURIComponent(id));
      document.getElementById("company").textContent = invitation.organizationName || "";
      document.getElementById("inviter").textContent = invitation.inviterEmail || "";
      document.getElementById("role").textContent = invitation.role || "member";
      document.getElementById("details").hidden = false;
      lead.textContent = "Accept to join this company. Then connect again from Claude or ChatGPT and choose it.";
      document.getElementById("accept").hidden = false;
    } catch {
      lead.textContent = "";
      document.getElementById("details").hidden = false;
      showError("This invitation is not for " + session.user.email + ", or it has expired or been used. Sign in with the invited address, or ask the admin for a new link.");
    }
  }
  document.getElementById("accept").addEventListener("click", async (event) => {
    const button = event.currentTarget;
    busy(button, true);
    showError("");
    try {
      await post("/organization/accept-invitation", { invitationId: id });
      button.hidden = true;
      document.getElementById("title").textContent = "You joined the company";
      lead.textContent = "Go back to Claude or ChatGPT, disconnect Stockroom and connect again. You will be asked which company to use.";
    } catch (error) {
      showError(error.message);
    } finally {
      busy(button, false);
    }
  });
  start();`;
  return page("Join a company on Stockroom", body, script, newNonce());
}
