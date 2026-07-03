// ============================================================
// PROXY ARPA LOMBARDIA
// Reverse-proxy verso iris.arpalombardia.it, servito dallo stesso
// dominio della dashboard (sotto /arpa/...). Serve a rendere il
// login "guest" un cookie di PRIMO livello invece che di terze
// parti, così Safari (e gli altri browser con blocco cookie
// third-party) non lo scarta più quando la pagina è dentro
// l'iframe della dashboard.
//
// Ambito: riscrive i cookie di sessione, i redirect e gli header
// che bloccherebbero l'iframe (X-Frame-Options / CSP). Riscrive
// anche i link/risorse HTML e CSS che puntano al dominio ARPA o a
// path assoluti, così restano sotto /arpa/. Le chiamate costruite
// dinamicamente in JavaScript (es. tile WMS caricate via script)
// restano invece dirette verso iris.arpalombardia.it: per la
// maggior parte sono risorse pubbliche che non richiedono il
// cookie di sessione, quindi funzionano comunque. Se durante l'uso
// reale noti richieste che falliscono (guarda il tab Network del
// browser), fammelo sapere così le gestiamo caso per caso.
// ============================================================

const TARGET_HOST = "iris.arpalombardia.it";
const PROXY_PREFIX = "/arpa";

function rewriteUrlToProxy(raw) {
  if (!raw) return raw;

  // URL assoluto (http/https) o protocol-relative verso il target
  const absMatch = raw.match(/^(https?:)?\/\/iris\.arpalombardia\.it(\/.*)?$/i);
  if (absMatch) {
    try {
      const u = new URL(raw, `https://${TARGET_HOST}`);
      return PROXY_PREFIX + u.pathname + u.search + u.hash;
    } catch (e) {
      return raw;
    }
  }

  // Path root-relative (inizia con "/" singolo) non ancora sotto /arpa
  if (raw.startsWith("/") && !raw.startsWith("//") && !raw.startsWith(PROXY_PREFIX)) {
    return PROXY_PREFIX + raw;
  }

  return raw;
}

class AttrRewriter {
  constructor(attr) {
    this.attr = attr;
  }
  element(el) {
    const val = el.getAttribute(this.attr);
    if (!val) return;
    const rewritten = rewriteUrlToProxy(val);
    if (rewritten !== val) el.setAttribute(this.attr, rewritten);
  }
}

export async function onRequest(context) {
  const { request, params } = context;
  const incomingUrl = new URL(request.url);

  const pathParts = params.path ? (Array.isArray(params.path) ? params.path : [params.path]) : [];
  const targetPath = "/" + pathParts.join("/");
  const targetUrl = new URL(`https://${TARGET_HOST}${targetPath}${incomingUrl.search}`);

  const proxyHeaders = new Headers(request.headers);
  proxyHeaders.set("Host", TARGET_HOST);
  proxyHeaders.set("Referer", targetUrl.toString());
  proxyHeaders.set("Origin", `https://${TARGET_HOST}`);
  proxyHeaders.delete("cf-connecting-ip");
  proxyHeaders.delete("x-forwarded-host");

  const init = {
    method: request.method,
    headers: proxyHeaders,
    redirect: "manual",
  };
  if (!["GET", "HEAD"].includes(request.method)) {
    init.body = await request.arrayBuffer();
  }

  let upstream;
  try {
    upstream = await fetch(targetUrl.toString(), init);
  } catch (err) {
    return new Response("Errore proxy ARPA: " + err.message, { status: 502 });
  }

  const respHeaders = new Headers(upstream.headers);

  // Redirect: se puntano al dominio target, riscrivili sotto /arpa
  if (respHeaders.has("location")) {
    try {
      const locUrl = new URL(respHeaders.get("location"), targetUrl);
      if (locUrl.hostname === TARGET_HOST) {
        respHeaders.set("location", PROXY_PREFIX + locUrl.pathname + locUrl.search + locUrl.hash);
      }
    } catch (e) {
      /* location non valida, la lasciamo com'è */
    }
  }

  // Rimuovi gli header che impedirebbero l'iframe
  respHeaders.delete("x-frame-options");
  if (respHeaders.has("content-security-policy")) {
    const csp = respHeaders.get("content-security-policy").replace(/frame-ancestors[^;]*;?/gi, "");
    respHeaders.set("content-security-policy", csp);
  }

  // Riscrivi i Set-Cookie: niente Domain (diventano cookie di primo
  // livello sul nostro dominio), Path ristretto a /arpa
  respHeaders.delete("set-cookie");
  const rawSetCookies =
    typeof upstream.headers.getSetCookie === "function"
      ? upstream.headers.getSetCookie()
      : upstream.headers.get("set-cookie")
      ? [upstream.headers.get("set-cookie")]
      : [];
  for (const cookie of rawSetCookies) {
    const parts = cookie
      .split(";")
      .map((p) => p.trim())
      .filter((p) => !/^domain=/i.test(p) && !/^path=/i.test(p));
    parts.push("Path=" + PROXY_PREFIX);
    respHeaders.append("set-cookie", parts.join("; "));
  }

  const contentType = respHeaders.get("content-type") || "";

  if (contentType.includes("text/html")) {
    respHeaders.delete("content-length");
    const passthrough = new Response(upstream.body, {
      headers: respHeaders,
      status: upstream.status,
      statusText: upstream.statusText,
    });
    return new HTMLRewriter()
      .on("a", new AttrRewriter("href"))
      .on("link", new AttrRewriter("href"))
      .on("script", new AttrRewriter("src"))
      .on("img", new AttrRewriter("src"))
      .on("iframe", new AttrRewriter("src"))
      .on("source", new AttrRewriter("src"))
      .on("form", new AttrRewriter("action"))
      .transform(passthrough);
  }

  if (contentType.includes("text/css")) {
    respHeaders.delete("content-length");
    let text = await upstream.text();
    text = text.replace(/url\((['"]?)(\/(?!\/)[^'")]*)\1\)/g, (m, q, p) => `url(${q}${PROXY_PREFIX}${p}${q})`);
    return new Response(text, {
      headers: respHeaders,
      status: upstream.status,
      statusText: upstream.statusText,
    });
  }

  return new Response(upstream.body, {
    headers: respHeaders,
    status: upstream.status,
    statusText: upstream.statusText,
  });
}
