// Central do Açaí — servidor seguro do Pix (Sigilo Pay)
// Cloudflare Worker, JavaScript puro, sem dependências.
//
// A chave secreta da Sigilo Pay vive SOMENTE nas variáveis de ambiente
// (secrets) deste worker. O navegador nunca vê a chave: ele chama
// POST /pix/charge e GET /pix/status aqui, e este servidor fala com a
// Sigilo Pay por trás.
//
// Variáveis de ambiente:
//   SIGILOPAY_PUBLIC_KEY    (secret) chave pública da Sigilo Pay
//   SIGILOPAY_SECRET_KEY    (secret) chave secreta da Sigilo Pay
//   SIGILOPAY_WEBHOOK_TOKEN (secret) token do webhook do painel Sigilo Pay
//   ALLOWED_ORIGIN          origem do site autorizada no CORS
//                           (ex.: https://central-do-acai.exemplo.com)
//   PUBLIC_BASE_URL         (opcional) URL pública deste worker, usada para
//                           montar o callbackUrl do webhook
//                           (ex.: https://central-do-acai-pix.SEUUSUARIO.workers.dev)
//   SIGILOPAY_API_BASE      (opcional) padrão https://app.sigilopay.com.br/api/v1

const DEFAULT_API_BASE = "https://app.sigilopay.com.br/api/v1";
const STATUS_CACHE_TTL_MS = 5000;
const MAX_BODY_BYTES = 64 * 1024;

// Cache curto do status para não martelar a Sigilo Pay (polling gera 429).
const statusCache = new Map();

function jsonResponse(body, status, corsHeaders) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
      ...corsHeaders,
    },
  });
}

function errorResponse(status, code, message, corsHeaders) {
  return jsonResponse({ error: { code, message } }, status, corsHeaders);
}

// CORS restrito: só a origem configurada em ALLOWED_ORIGIN recebe
// Access-Control-Allow-Origin. Sem ALLOWED_ORIGIN, nenhum CORS é liberado
// (chamadas do navegador de outra origem são bloqueadas pelo browser).
function corsHeadersFor(request, env) {
  const allowed = (env.ALLOWED_ORIGIN || "").trim();
  const origin = request.headers.get("origin") || "";
  if (!allowed || origin !== allowed) return {};
  return {
    "access-control-allow-origin": allowed,
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "content-type",
    "access-control-max-age": "86400",
    vary: "Origin",
  };
}

function isOriginAllowed(request, env) {
  const allowed = (env.ALLOWED_ORIGIN || "").trim();
  if (!allowed) return true; // sem configuração, não bloqueia (mas também não libera CORS)
  const origin = request.headers.get("origin");
  if (!origin) return true; // curl/servidor: sem Origin, CORS não se aplica
  return origin === allowed;
}

async function readJsonBody(request) {
  const text = await request.text();
  if (text.length > MAX_BODY_BYTES) return { error: "payload_too_large" };
  if (!text) return { error: "invalid_json" };
  try {
    return { data: JSON.parse(text) };
  } catch {
    return { error: "invalid_json" };
  }
}

function onlyDigits(value) {
  return String(value ?? "").replace(/\D/g, "");
}

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

// Valida o pedido do navegador e recalcula o valor NO SERVIDOR a partir
// dos produtos. O amount enviado pelo cliente nunca é confiado: se vier
// divergente do recalculado, a cobrança é recusada.
function validateChargePayload(data) {
  if (!isPlainObject(data)) return { error: "invalid_payload" };

  const client = data.client;
  if (!isPlainObject(client)) return { error: "invalid_client" };

  const name = String(client.name ?? "").trim();
  const email = String(client.email ?? "").trim();
  const phone = onlyDigits(client.phone);
  const document = onlyDigits(client.document);

  if (name.length < 2 || name.length > 120) return { error: "invalid_client_name" };
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160) {
    return { error: "invalid_client_email" };
  }
  if (phone.length < 10 || phone.length > 13) return { error: "invalid_client_phone" };
  // A Sigilo Pay exige CPF/CNPJ na prática (422 "Required document").
  if (document.length !== 11 && document.length !== 14) {
    return { error: "invalid_client_document" };
  }

  const products = data.products;
  if (!Array.isArray(products) || products.length === 0 || products.length > 50) {
    return { error: "invalid_products" };
  }

  let amountCents = 0;
  const cleanProducts = [];
  for (const item of products) {
    if (!isPlainObject(item)) return { error: "invalid_products" };
    const id = String(item.id ?? "").trim();
    const productName = String(item.name ?? "").trim();
    const quantity = item.quantity;
    const price = item.price;
    if (!id || id.length > 80) return { error: "invalid_products" };
    if (!productName || productName.length > 160) return { error: "invalid_products" };
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 99) {
      return { error: "invalid_products" };
    }
    if (typeof price !== "number" || !Number.isFinite(price) || price <= 0 || price > 10000) {
      return { error: "invalid_products" };
    }
    const priceCents = Math.round(price * 100);
    amountCents += priceCents * quantity;
    cleanProducts.push({ id, name: productName, quantity, price: priceCents / 100 });
  }

  const amount = amountCents / 100;
  if (amount < 1) return { error: "amount_below_minimum" };

  if (data.amount !== undefined) {
    const sentCents = Math.round(Number(data.amount) * 100);
    if (!Number.isFinite(sentCents) || sentCents !== amountCents) {
      return { error: "amount_mismatch" };
    }
  }

  const payload = {
    amount,
    client: { name, email, phone, document },
    products: cleanProducts,
  };

  if (typeof data.description === "string" && data.description.trim()) {
    payload.description = data.description.trim().slice(0, 255);
  }
  if (typeof data.identifier === "string" && /^[A-Za-z0-9._-]{1,80}$/.test(data.identifier)) {
    payload.identifier = data.identifier;
  }
  if (isPlainObject(data.metadata)) {
    const metadata = {};
    for (const [key, value] of Object.entries(data.metadata).slice(0, 10)) {
      if (["string", "number", "boolean"].includes(typeof value)) {
        metadata[String(key).slice(0, 40)] = typeof value === "string" ? value.slice(0, 120) : value;
      }
    }
    if (Object.keys(metadata).length > 0) payload.metadata = metadata;
  }
  if (typeof data.dueDate === "string" && !Number.isNaN(Date.parse(data.dueDate))) {
    payload.dueDate = data.dueDate;
  }

  return { payload };
}

function apiBase(env) {
  return (env.SIGILOPAY_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, "");
}

function sigiloHeaders(env) {
  return {
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": "central-do-acai-pix-server/1.0",
    "x-public-key": env.SIGILOPAY_PUBLIC_KEY,
    "x-secret-key": env.SIGILOPAY_SECRET_KEY,
  };
}

function hasKeys(env) {
  return Boolean(env.SIGILOPAY_PUBLIC_KEY && env.SIGILOPAY_SECRET_KEY);
}

// Chama a Sigilo Pay sem nunca devolver o corpo cru de erro dela ao
// navegador (pode conter dados do cliente ou detalhes internos).
async function callSigilo(fetchFn, env, path, init) {
  let response;
  try {
    response = await fetchFn(`${apiBase(env)}${path}`, {
      ...init,
      headers: sigiloHeaders(env),
      redirect: "manual",
    });
  } catch {
    return { ok: false, status: 502, code: "gateway_unavailable" };
  }

  let data = null;
  try {
    data = await response.json();
  } catch {
    data = null;
  }

  if (!response.ok) {
    if (response.status === 429) return { ok: false, status: 429, code: "gateway_rate_limited" };
    if (response.status === 404) return { ok: false, status: 404, code: "transaction_not_found" };
    if (response.status === 422 || response.status === 400) {
      return { ok: false, status: 422, code: "charge_rejected" };
    }
    return { ok: false, status: 502, code: "gateway_error" };
  }
  return { ok: true, status: response.status, data };
}

async function handleCharge(request, env, deps, corsHeaders) {
  if (!hasKeys(env)) {
    return errorResponse(500, "server_not_configured", "Pagamento indisponível no momento.", corsHeaders);
  }
  const { data, error } = await readJsonBody(request);
  if (error) return errorResponse(400, error, "Pedido inválido.", corsHeaders);

  const validation = validateChargePayload(data);
  if (validation.error) {
    const messages = {
      amount_mismatch: "Valor do pedido divergente. Atualize a página e tente de novo.",
      amount_below_minimum: "Valor mínimo para Pix é R$ 1,00.",
      invalid_client_document: "Informe um CPF ou CNPJ válido para pagar via Pix.",
    };
    return errorResponse(
      400,
      validation.error,
      messages[validation.error] || "Confira os dados do pedido e tente de novo.",
      corsHeaders,
    );
  }

  const payload = validation.payload;
  // O callback é montado pelo servidor (nunca aceito do navegador).
  const publicBase = (env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, "");
  if (publicBase) payload.callbackUrl = `${publicBase}/pix/webhook`;

  const result = await callSigilo(deps.fetch, env, "/gateway/pix/receive", {
    method: "POST",
    body: JSON.stringify(payload),
  });
  if (!result.ok) {
    return errorResponse(result.status, result.code, "Não foi possível gerar o Pix agora.", corsHeaders);
  }

  const tx = result.data || {};
  const pix = isPlainObject(tx.pix) ? tx.pix : {};
  // Devolve só o necessário para o cliente pagar — nada de dados do cliente.
  return jsonResponse(
    {
      transactionId: tx.transactionId ?? null,
      status: tx.status ?? "PENDING",
      pix: {
        code: pix.code ?? null,
        image: pix.image ?? null,
        expiresAt: pix.expiresAt ?? null,
      },
    },
    201,
    corsHeaders,
  );
}

async function fetchTransactionStatus(env, deps, id) {
  const cache = deps.cache;
  const now = deps.now();
  const cached = cache.get(id);
  if (cached && now - cached.at < STATUS_CACHE_TTL_MS) return cached.result;

  const result = await callSigilo(
    deps.fetch,
    env,
    `/gateway/transactions?id=${encodeURIComponent(id)}`,
    { method: "GET" },
  );
  const mapped = result.ok
    ? {
        ok: true,
        body: {
          transactionId: result.data?.transactionId ?? result.data?.id ?? id,
          status: result.data?.status ?? "PENDING",
          paidAt: result.data?.paidAt ?? null,
        },
      }
    : { ok: false, status: result.status, code: result.code };
  // Só cacheia sucesso; erro pode ser transitório.
  if (mapped.ok) cache.set(id, { at: now, result: mapped });
  return mapped;
}

async function handleStatus(request, env, deps, corsHeaders) {
  if (!hasKeys(env)) {
    return errorResponse(500, "server_not_configured", "Pagamento indisponível no momento.", corsHeaders);
  }
  const id = new URL(request.url).searchParams.get("id") || "";
  if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) {
    return errorResponse(400, "invalid_transaction_id", "Transação inválida.", corsHeaders);
  }
  const result = await fetchTransactionStatus(env, deps, id);
  if (!result.ok) {
    return errorResponse(result.status, result.code, "Não foi possível consultar o pagamento.", corsHeaders);
  }
  return jsonResponse(result.body, 200, corsHeaders);
}

function tokensMatch(received, expected) {
  if (typeof received !== "string" || typeof expected !== "string") return false;
  if (received.length !== expected.length) return false;
  let diff = 0;
  for (let i = 0; i < received.length; i++) diff |= received.charCodeAt(i) ^ expected.charCodeAt(i);
  return diff === 0;
}

async function handleWebhook(request, env, deps) {
  // Webhook é servidor-a-servidor: sem CORS.
  if (!env.SIGILOPAY_WEBHOOK_TOKEN) {
    return errorResponse(500, "server_not_configured", "Webhook não configurado.", {});
  }
  const { data, error } = await readJsonBody(request);
  if (error || !isPlainObject(data)) {
    return errorResponse(400, "invalid_payload", "Payload inválido.", {});
  }
  if (!tokensMatch(data.token, env.SIGILOPAY_WEBHOOK_TOKEN)) {
    return errorResponse(401, "invalid_token", "Token inválido.", {});
  }

  const tx = isPlainObject(data.transaction) ? data.transaction : {};
  const id = tx.transactionId ?? tx.id ?? data.transactionId ?? data.id;
  if (typeof id !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(id)) {
    return errorResponse(400, "invalid_transaction_id", "Transação inválida.", {});
  }

  // Nunca confiar só no payload: reconsulta a transação na Sigilo Pay
  // antes de considerar o pedido pago. (Este worker não guarda pedidos;
  // a liberação do pedido é feita pelo site consultando /pix/status.)
  if (hasKeys(env)) {
    const result = await fetchTransactionStatus(env, deps, id);
    if (!result.ok && result.status !== 404) {
      // Erro transitório: 502 faz a Sigilo Pay tentar de novo depois.
      return errorResponse(502, "gateway_error", "Tente novamente.", {});
    }
    return jsonResponse({ ok: true, status: result.ok ? result.body.status : "NOT_FOUND" }, 200, {});
  }
  return jsonResponse({ ok: true }, 200, {});
}

export async function handleRequest(request, env, deps = {}) {
  const resolvedDeps = {
    fetch: deps.fetch || globalThis.fetch,
    cache: deps.cache || statusCache,
    now: deps.now || (() => Date.now()),
  };
  const url = new URL(request.url);
  const corsHeaders = corsHeadersFor(request, env);

  if (request.method === "OPTIONS") {
    if (!isOriginAllowed(request, env)) {
      return errorResponse(403, "origin_not_allowed", "Origem não autorizada.", {});
    }
    return new Response(null, { status: 204, headers: corsHeaders });
  }

  if (url.pathname === "/" && request.method === "GET") {
    return jsonResponse({ ok: true, service: "central-do-acai-pix" }, 200, corsHeaders);
  }

  if (url.pathname === "/pix/webhook") {
    if (request.method !== "POST") {
      return errorResponse(405, "method_not_allowed", "Método não permitido.", {});
    }
    return handleWebhook(request, env, resolvedDeps);
  }

  if (url.pathname === "/pix/charge" || url.pathname === "/pix/status") {
    if (!isOriginAllowed(request, env)) {
      return errorResponse(403, "origin_not_allowed", "Origem não autorizada.", {});
    }
    if (url.pathname === "/pix/charge") {
      if (request.method !== "POST") {
        return errorResponse(405, "method_not_allowed", "Método não permitido.", corsHeaders);
      }
      return handleCharge(request, env, resolvedDeps, corsHeaders);
    }
    if (request.method !== "GET") {
      return errorResponse(405, "method_not_allowed", "Método não permitido.", corsHeaders);
    }
    return handleStatus(request, env, resolvedDeps, corsHeaders);
  }

  return errorResponse(404, "not_found", "Rota não encontrada.", corsHeaders);
}

export default {
  fetch(request, env) {
    return handleRequest(request, env);
  },
};
