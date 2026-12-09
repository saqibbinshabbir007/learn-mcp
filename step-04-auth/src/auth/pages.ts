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
 */

const STYLE = `
  :root { color-scheme: light dark; --accent: #2f6f4f; }
  * { box-sizing: border-box; }
  body { margin: 0; font: 16px/1.5 system-ui, sans-serif; display: grid; place-items: center; min-height: 100vh; background: Canvas; color: CanvasText; }
  main { width: min(420px, 92vw); padding: 32px; border: 1px solid color-mix(in srgb, CanvasText 15%, transparent); border-radius: 12px; }
  h1 { font-size: 22px; margin: 0 0 4px; }
  p.lead { margin: 0 0 24px; opacity: .75; }
  label { display: block; font-size: 14px; margin: 12px 0 4px; }
  input { width: 100%; padding: 10px 12px; font: inherit; border: 1px solid color-mix(in srgb, CanvasText 25%, transparent); border-radius: 8px; background: Canvas; color: CanvasText; }
  button { width: 100%; margin-top: 20px; padding: 11px; font: inherit; font-weight: 600; border: 0; border-radius: 8px; background: var(--accent); color: white; cursor: pointer; }
  button.secondary { background: transparent; color: CanvasText; border: 1px solid color-mix(in srgb, CanvasText 25%, transparent); margin-top: 10px; }
  button:disabled { opacity: .6; cursor: wait; }
  .switch { margin-top: 16px; font-size: 14px; text-align: center; }
  .switch a { color: var(--accent); cursor: pointer; }
  .error { color: #b3261e; font-size: 14px; min-height: 20px; margin-top: 12px; }
  ul.companies { list-style: none; padding: 0; margin: 0; }
  ul.companies button { text-align: left; background: transparent; color: CanvasText; border: 1px solid color-mix(in srgb, CanvasText 25%, transparent); margin-top: 10px; }
  ul.scopes { padding-left: 20px; }
  .brand { font-size: 13px; letter-spacing: .08em; text-transform: uppercase; color: var(--accent); font-weight: 700; margin-bottom: 12px; }
`;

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
    if (!response.ok) throw new Error(data.message || data.error_description || data.error || "Something went wrong. Please try again.");
    return data;
  }
  function follow(data) {
    if (data && data.url) { location.href = data.url; return true; }
    return false;
  }
  function showError(message) { document.getElementById("error").textContent = message; }
`;

function page(title: string, body: string, script: string, nonce: string): Response {
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style nonce="${nonce}">${STYLE}</style>
</head>
<body>
<main>
<div class="brand">Stockroom</div>
${body}
<div class="error" id="error" role="alert"></div>
</main>
<script nonce="${nonce}">${COMMON_SCRIPT}${script}</script>
</body>
</html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      // Only our own inline code runs, the page cannot be framed (clickjacking on
      // the consent button), and requests go back to this origin only.
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`,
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
<h1 id="title">Sign in</h1>
<p class="lead" id="lead">Sign in to connect your Stockroom notes.</p>
<form id="form">
  <div id="name-row" hidden>
    <label for="name">Your name</label>
    <input id="name" name="name" autocomplete="name" maxlength="100">
  </div>
  <label for="email">Email</label>
  <input id="email" name="email" type="email" autocomplete="email" required maxlength="254">
  <label for="password">Password</label>
  <input id="password" name="password" type="password" autocomplete="current-password" required minlength="10" maxlength="128">
  <button id="submit" type="submit">Sign in</button>
</form>
<div class="switch"><span id="switch-text">New to Stockroom?</span> <a id="switch">Create an account</a></div>`;
  const script = `
  let creating = false;
  const form = document.getElementById("form");
  document.getElementById("switch").addEventListener("click", () => {
    creating = !creating;
    document.getElementById("name-row").hidden = !creating;
    document.getElementById("name").required = creating;
    document.getElementById("password").autocomplete = creating ? "new-password" : "current-password";
    document.getElementById("title").textContent = creating ? "Create your account" : "Sign in";
    document.getElementById("lead").textContent = creating
      ? "Your account comes with your own company. You are its admin."
      : "Sign in to connect your Stockroom notes.";
    document.getElementById("submit").textContent = creating ? "Create account" : "Sign in";
    document.getElementById("switch-text").textContent = creating ? "Already have an account?" : "New to Stockroom?";
    document.getElementById("switch").textContent = creating ? "Sign in" : "Create an account";
    showError("");
  });
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    const button = document.getElementById("submit");
    button.disabled = true;
    showError("");
    try {
      const email = document.getElementById("email").value.trim();
      const password = document.getElementById("password").value;
      const data = creating
        ? await post("/sign-up/email", { name: document.getElementById("name").value.trim(), email, password })
        : await post("/sign-in/email", { email, password });
      if (!follow(data)) showError("Signed in. You can close this window and go back to the app.");
    } catch (error) {
      showError(error.message);
    } finally {
      button.disabled = false;
    }
  });`;
  return page("Sign in to Stockroom", body, script, newNonce());
}

export function selectCompanyPage(): Response {
  const body = `
<h1>Choose a company</h1>
<p class="lead">This connection will use the notes and permissions of the company you choose.</p>
<ul class="companies" id="companies"><li>Loading your companies...</li></ul>`;
  const script = `
  async function load() {
    const response = await fetch("/api/auth/organization/list", { credentials: "same-origin", headers: { accept: "application/json" } });
    const list = document.getElementById("companies");
    list.replaceChildren();
    if (!response.ok) { showError("Your session has ended. Please start connecting again."); return; }
    const companies = await response.json();
    for (const company of companies) {
      const item = document.createElement("li");
      const button = document.createElement("button");
      button.type = "button";
      button.textContent = company.name;
      button.addEventListener("click", async () => {
        button.disabled = true;
        try {
          await post("/organization/set-active", { organizationId: company.id });
          const data = await post("/oauth2/continue", { postLogin: true });
          follow(data);
        } catch (error) { showError(error.message); button.disabled = false; }
      });
      item.append(button);
      list.append(item);
    }
  }
  load().catch((error) => showError(error.message));`;
  return page("Choose a company", body, script, newNonce());
}

export function consentPage(): Response {
  const body = `
<h1>Allow access?</h1>
<p class="lead"><strong id="client"></strong> wants to use your Stockroom notes for the company you chose.</p>
<p>It will be able to:</p>
<ul class="scopes" id="scopes"></ul>
<button id="allow" type="button">Allow</button>
<button id="deny" class="secondary" type="button">Deny</button>`;
  const script = `
  const params = new URLSearchParams(location.search);
  const clientId = params.get("client_id") || "This app";
  let clientName = clientId;
  try { clientName = new URL(clientId).hostname; } catch {}
  document.getElementById("client").textContent = clientName;
  const labels = {
    openid: "Confirm who you are",
    profile: "See your name",
    email: "See your email address",
    offline_access: "Stay connected until you disconnect it",
  };
  const scopes = (params.get("scope") || "").split(" ").filter(Boolean);
  const list = document.getElementById("scopes");
  // Every connection can use the notes tools; the scopes add identity details on top.
  for (const text of ["Read, save and delete your notes", ...scopes.map((scope) => labels[scope] || scope)]) {
    const item = document.createElement("li");
    item.textContent = text;
    list.append(item);
  }
  async function decide(accept) {
    document.getElementById("allow").disabled = true;
    document.getElementById("deny").disabled = true;
    try { follow(await post("/oauth2/consent", { accept })); }
    catch (error) {
      showError(error.message);
      document.getElementById("allow").disabled = false;
      document.getElementById("deny").disabled = false;
    }
  }
  document.getElementById("allow").addEventListener("click", () => decide(true));
  document.getElementById("deny").addEventListener("click", () => decide(false));`;
  return page("Allow access", body, script, newNonce());
}
