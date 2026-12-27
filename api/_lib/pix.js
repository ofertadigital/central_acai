// Central do Açaí — servidor seguro do Pix (LX Pay; Sigilo Pay como reserva)
// Vercel Serverless Functions (Node), sem dependências.
//
// O código vive no repositório GitHub ofertadigital/central_acai, mas quem
// executa é a Vercel: GitHub Pages não roda código de servidor nem guarda
// segredos. A chave secreta da Sigilo Pay vive SOMENTE nas Environment
// Variables da Vercel. O navegador nunca vê a chave: ele chama
// POST /api/pix/charge e GET /api/pix/status aqui, e este servidor fala
// com a Sigilo Pay por trás.
//
// Provedor: se LXPAY_PUBLIC_KEY e LXPAY_SECRET_KEY existirem, o Pix é
// gerado pela LX Pay. Enquanto elas não forem cadastradas, o servidor
// continua usando a Sigilo Pay (para a troca não derrubar o pagamento).
//
// Variáveis de ambiente (Vercel → Settings → Environment Variables):
//   LXPAY_PUBLIC_KEY        chave pública de vendas da LX Pay (pk_live_...)
//   LXPAY_SECRET_KEY        chave secreta de vendas da LX Pay (sk_live_...)
//   LXPAY_WEBHOOK_SECRET    (opcional) secret do webhook da LX Pay (whsec_...)
//   LXPAY_API_BASE          (opcional) padrão https://api.lxpayoficial.online
//   SIGILOPAY_PUBLIC_KEY    chave pública da Sigilo Pay
//   SIGILOPAY_SECRET_KEY    chave secreta da Sigilo Pay
//   SIGILOPAY_WEBHOOK_TOKEN token do webhook do painel Sigilo Pay
//   ALLOWED_ORIGIN          origem do site autorizada no CORS
//                           (padrão: https://ofertadigital.github.io)
//   PUBLIC_BASE_URL         (opcional) URL pública deste projeto na Vercel,
//                           usada para montar o callbackUrl do webhook
//                           (ex.: https://central-acai.vercel.app)
//   SIGILOPAY_API_BASE      (opcional) padrão https://app.sigilopay.com.br/api/v1
//   UTMIFY_API_TOKEN        token da UTMify (Integrações → Webhooks →
//                           Credenciais de API). Sem ele, nada é enviado.
//   UTMIFY_API_BASE         (opcional) padrão https://api.utmify.com.br
//   UTMIFY_PLATFORM         (opcional) nome da plataforma no painel UTMify
//                           (padrão: CentralDoAcai)
//   UTMIFY_ORDER_SECRET     (opcional) chave para assinar os dados do pedido
//                           enviados à UTMify; se faltar, usa a chave secreta
//                           do provedor de pagamento
//
// Os pedidos também são enviados à UTMify (rastreamento de vendas): ao gerar
// o Pix vai um pedido "waiting_payment" e, quando o pagamento é confirmado,
// o mesmo pedido é atualizado para "paid". O token da UTMify fica só aqui.
// Este arquivo fica em api/_lib/ de propósito: pastas/arquivos com "_"
// não viram rota na Vercel, é só módulo compartilhado.

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

const DEFAULT_API_BASE = "https://app.sigilopay.com.br/api/v1";
const DEFAULT_LXPAY_API_BASE = "https://api.lxpayoficial.online";
const DEFAULT_ALLOWED_ORIGIN = "https://ofertadigital.github.io";
const STATUS_CACHE_TTL_MS = 5000;
const MAX_BODY_BYTES = 64 * 1024;
const DEFAULT_UTMIFY_API_BASE = "https://api.utmify.com.br";
const UTMIFY_TRACKING_KEYS = [
  "src",
  "sck",
  "utm_source",
  "utm_campaign",
  "utm_medium",
  "utm_content",
  "utm_term",
];
const UTMIFY_SENT_TTL_MS = 10 * 60 * 1000;
const UTMIFY_TIMEOUT_MS = 4000;

// Cache curto do status para não martelar a Sigilo Pay (polling gera 429).
// Vive na memória da instância da função; some quando ela recicla, tudo bem.
const statusCache = new Map();
// Evita reenviar o mesmo pedido/status à UTMify a cada consulta de status.
const utmifySentCache = new Map();

function sendJson(res, status, body) {
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.status(status).json(body);
}

function sendError(res, status, code, message) {
  sendJson(res, status, { error: { code, message } });
}

// CORS restrito: só a origem configurada em ALLOWED_ORIGIN (ou o padrão,
// o site no GitHub Pages) recebe Access-Control-Allow-Origin.
function allowedOrigins(env) {
  const fromEnv = (env.ALLOWED_ORIGIN || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  return [...new Set([DEFAULT_ALLOWED_ORIGIN, "https://centralacai.vercel.app", ...fromEnv])];
}

function applyCors(req, res, env) {
  const origin = req.headers?.origin || "";
  if (!allowedOrigins(env).includes(origin)) return false;
  res.setHeader("access-control-allow-origin", origin);
  res.setHeader("access-control-allow-methods", "GET, POST, OPTIONS");
  res.setHeader("access-control-allow-headers", "content-type");
  res.setHeader("access-control-max-age", "86400");
  res.setHeader("vary", "Origin");
  return true;
}

function isOriginAllowed(req, env) {
  const origin = req.headers?.origin;
  if (!origin) return true; // curl/servidor: sem Origin, CORS não se aplica
  if (allowedOrigins(env).includes(origin)) return true;
  console.error("origin_not_allowed", JSON.stringify({ origin }));
  return false;
}

// Responde o preflight OPTIONS. Retorna true se a requisição era OPTIONS
// (e já foi respondida), false para seguir o fluxo normal.
function handlePreflight(req, res, env) {
  if (req.method !== "OPTIONS") return false;
  if (!isOriginAllowed(req, env)) {
    sendError(res, 403, "origin_not_allowed", "Origem não autorizada.");
    return true;
  }
  applyCors(req, res, env);
  res.status(204).end();
  return true;
}

// Na Vercel, req.body já vem parseado quando o content-type é JSON.
// Aceita objeto, string, Buffer ou stream, sempre com limite de tamanho.
async function readJsonBody(req) {
  let raw = req.body;
  if (raw === undefined || raw === null) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) return { error: "payload_too_large" };
      chunks.push(chunk);
    }
    raw = Buffer.concat(chunks).toString("utf8");
  }
  if (Buffer.isBuffer(raw)) raw = raw.toString("utf8");
  if (typeof raw === "string") {
    if (raw.length > MAX_BODY_BYTES) return { error: "payload_too_large" };
    if (!raw) return { error: "invalid_json" };
    try {
      return { data: JSON.parse(raw) };
    } catch {
      return { error: "invalid_json" };
    }
  }
  if (typeof raw === "object") {
    if (JSON.stringify(raw).length > MAX_BODY_BYTES) return { error: "payload_too_large" };
    return { data: raw };
  }
  return { error: "invalid_json" };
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
  if (email && (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160)) {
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
    client: { name, ...(email ? { email } : {}), phone, document },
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
  // Parâmetros de campanha capturados pelo script de UTMs da UTMify no site.
  if (isPlainObject(data.tracking)) {
    const tracking = {};
    for (const key of UTMIFY_TRACKING_KEYS) {
      const value = data.tracking[key];
      if (typeof value === "string" && value.trim()) {
        tracking[key] = value.trim().slice(0, 255);
      }
    }
    if (Object.keys(tracking).length > 0) payload.tracking = tracking;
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
  return Boolean(
    (env.LXPAY_PUBLIC_KEY && env.LXPAY_SECRET_KEY) ||
      (env.SIGILOPAY_PUBLIC_KEY && env.SIGILOPAY_SECRET_KEY),
  );
}

// Chama a Sigilo Pay sem nunca devolver o corpo cru de erro dela ao
// navegador (pode conter dados do cliente ou detalhes internos).
async function callSigilo(fetchFn, env, path, init) {
  return callGateway(fetchFn, `${apiBase(env)}${path}`, sigiloHeaders(env), init, "sigilopay_error");
}

// ---------- LX Pay ----------
function usesLxPay(env) {
  return Boolean(env.LXPAY_PUBLIC_KEY && env.LXPAY_SECRET_KEY);
}

function lxApiBase(env) {
  return (env.LXPAY_API_BASE || DEFAULT_LXPAY_API_BASE).replace(/\/+$/, "");
}

// Vendas na LX Pay usam HTTP Basic: usuário = chave pública, senha = secreta.
function lxHeaders(env) {
  const basic = Buffer.from(`${env.LXPAY_PUBLIC_KEY}:${env.LXPAY_SECRET_KEY}`).toString("base64");
  return {
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": "central-do-acai-pix-server/1.0",
    authorization: `Basic ${basic}`,
  };
}

async function callLxPay(fetchFn, env, path, init) {
  return callGateway(fetchFn, `${lxApiBase(env)}${path}`, lxHeaders(env), init, "lxpay_error");
}

// A LX Pay responde em minúsculas; o site espera os nomes abaixo.
function mapLxStatus(status) {
  switch (String(status || "").toLowerCase()) {
    case "paid":
      return "COMPLETED";
    case "failed":
    case "cancelled":
      return "FAILED";
    case "refunded":
      return "REFUNDED";
    default:
      return "PENDING"; // pending, processing
  }
}

// ---------- UTMify (envio de vendas) ----------
function usesUtmify(env) {
  return Boolean(env.UTMIFY_API_TOKEN);
}

function utmifyApiBase(env) {
  return (env.UTMIFY_API_BASE || DEFAULT_UTMIFY_API_BASE).replace(/\/+$/, "");
}

// UTMify espera datas em UTC no formato "YYYY-MM-DD HH:MM:SS".
function formatUtmifyDate(value) {
  const date = value ? new Date(value) : new Date();
  const valid = Number.isNaN(date.getTime()) ? new Date() : date;
  return valid.toISOString().slice(0, 19).replace("T", " ");
}

function clientIp(req) {
  const headers = req?.headers || {};
  const raw = headers["x-forwarded-for"] || headers["x-real-ip"] || headers["X-Forwarded-For"] || "";
  const ip = String(raw).split(",")[0].trim();
  return /^[0-9a-fA-F:.]{3,45}$/.test(ip) ? ip : null;
}

// Retrato do pedido no momento da cobrança. Fica assinado (para não ser
// alterado pelo navegador) e é anexado aos dados da cobrança na LX Pay, para
// que a confirmação de pagamento consiga atualizar a UTMify mesmo com a
// página fechada.
function buildUtmifySnapshot(payload, ip, nowMs) {
  const tracking = {};
  for (const key of UTMIFY_TRACKING_KEYS) {
    tracking[key] = payload.tracking?.[key] ?? null;
  }
  return {
    orderId: payload.identifier,
    createdAt: formatUtmifyDate(nowMs),
    customer: {
      name: payload.client.name,
      email: payload.client.email || "",
      phone: payload.client.phone || null,
      document: payload.client.document || null,
      country: "BR",
      ...(ip ? { ip } : {}),
    },
    products: payload.products.map((product) => ({
      id: product.id,
      name: product.name,
      quantity: product.quantity,
      priceInCents: Math.round(product.price * 100),
    })),
    tracking,
    totalCents: Math.round(payload.amount * 100),
  };
}

function orderSigningKey(env) {
  const secret =
    env.UTMIFY_ORDER_SECRET ||
    env.LXPAY_SECRET_KEY ||
    env.SIGILOPAY_SECRET_KEY ||
    env.UTMIFY_API_TOKEN ||
    "";
  return createHmac("sha256", "central-do-acai-utmify-order").update(String(secret)).digest();
}

function signOrderToken(env, snapshot) {
  const body = Buffer.from(JSON.stringify(snapshot)).toString("base64url");
  const signature = createHmac("sha256", orderSigningKey(env)).update(body).digest("base64url");
  return `${body}.${signature}`;
}

function verifyOrderToken(env, token) {
  if (typeof token !== "string" || token.length === 0 || token.length > 16384) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  const expected = createHmac("sha256", orderSigningKey(env)).update(parts[0]).digest("base64url");
  if (!tokensMatch(parts[1], expected)) return null;
  try {
    const snapshot = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8"));
    return isPlainObject(snapshot) && typeof snapshot.orderId === "string" ? snapshot : null;
  } catch {
    return null;
  }
}

function snapshotFromMetadata(env, metadata) {
  if (!isPlainObject(metadata)) return null;
  return verifyOrderToken(env, metadata.utmifyOrder);
}

function snapshotFromOrderToken(env, token, transactionId) {
  const snapshot = verifyOrderToken(env, token);
  if (!snapshot) return null;
  // O token vindo do navegador só vale para a transação que o gerou.
  if (snapshot.transactionId !== transactionId) return null;
  return snapshot;
}

function toUtmifyPayload(env, snapshot, status, approvedAt) {
  const tracking = isPlainObject(snapshot.tracking) ? snapshot.tracking : {};
  const trackingParameters = {};
  for (const key of UTMIFY_TRACKING_KEYS) {
    const value = tracking[key];
    trackingParameters[key] = typeof value === "string" && value ? value : null;
  }
  const customer = isPlainObject(snapshot.customer) ? snapshot.customer : {};
  const totalCents = Number.isInteger(snapshot.totalCents) ? snapshot.totalCents : 0;
  return {
    orderId: snapshot.orderId,
    platform: env.UTMIFY_PLATFORM || "CentralDoAcai",
    paymentMethod: "pix",
    status,
    createdAt: snapshot.createdAt,
    approvedDate: status === "paid" ? formatUtmifyDate(approvedAt) : null,
    refundedAt: status === "refunded" ? formatUtmifyDate(approvedAt) : null,
    customer: {
      name: customer.name || "",
      email: customer.email || "",
      phone: customer.phone || null,
      document: customer.document || null,
      country: customer.country || "BR",
      ...(customer.ip ? { ip: customer.ip } : {}),
    },
    products: (Array.isArray(snapshot.products) ? snapshot.products : []).map((product) => ({
      id: String(product.id),
      name: String(product.name),
      planId: null,
      planName: null,
      quantity: product.quantity,
      priceInCents: product.priceInCents,
    })),
    trackingParameters,
    commission: {
      totalPriceInCents: totalCents,
      gatewayFeeInCents: 0,
      userCommissionInCents: totalCents,
      currency: "BRL",
    },
    isTest: false,
  };
}

// Envia (ou atualiza) o pedido na UTMify. Falha aqui nunca derruba o Pix:
// só registra o status e a mensagem, sem token nem dados do cliente.
async function sendUtmifyOrder(fetchFn, env, snapshot, status, approvedAt, sentCache) {
  if (!usesUtmify(env) || !isPlainObject(snapshot) || typeof snapshot.orderId !== "string") {
    return { ok: false, skipped: true };
  }
  const cache = sentCache || utmifySentCache;
  const now = Date.now();
  const cacheKey = `${snapshot.orderId}:${status}`;
  const previous = cache.get(cacheKey);
  if (previous && now - previous < UTMIFY_SENT_TTL_MS) return { ok: true, skipped: true };

  const body = JSON.stringify(toUtmifyPayload(env, snapshot, status, approvedAt));
  let response;
  try {
    response = await fetchFn(`${utmifyApiBase(env)}/api-credentials/orders`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "user-agent": "central-do-acai-pix-server/1.0",
        "x-api-token": env.UTMIFY_API_TOKEN,
      },
      body,
      redirect: "manual",
      signal:
        typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function"
          ? AbortSignal.timeout(UTMIFY_TIMEOUT_MS)
          : undefined,
    });
  } catch {
    console.error("utmify_error", JSON.stringify({ status: 0, message: "unavailable", orderStatus: status }));
    return { ok: false, status: 502 };
  }
  if (!response.ok) {
    let message = null;
    try {
      const text = await response.text();
      message = text ? text.slice(0, 300) : null;
    } catch {
      message = null;
    }
    console.error("utmify_error", JSON.stringify({ status: response.status, message, orderStatus: status }));
    return { ok: false, status: response.status };
  }
  cache.set(cacheKey, now);
  if (cache.size > 200) {
    for (const [key, at] of cache) {
      if (now - at > UTMIFY_SENT_TTL_MS) cache.delete(key);
    }
  }
  return { ok: true };
}

// Converte o pedido já validado para o formato da LX Pay:
// valor em CENTAVOS e idempotencyKey = identificador do pedido.
function toLxPayload(payload, utmifyToken) {
  const phone = payload.client.phone;
  const body = {
    amount: Math.round(payload.amount * 100),
    currency: "BRL",
    method: "pix",
    description: payload.description || "Pedido Central do Açaí",
    idempotencyKey: payload.identifier && payload.identifier.length >= 6 ? payload.identifier : `central-acai-${randomUUID()}`,
    customer: {
      name: payload.client.name,
      ...(payload.client.email ? { email: payload.client.email } : {}),
      document: payload.client.document,
      phone: phone.length >= 12 && phone.startsWith("55") ? `+${phone}` : `+55${phone}`,
    },
  };
  const metadata = { ...(payload.metadata || {}) };
  if (utmifyToken) metadata.utmifyOrder = utmifyToken;
  if (Object.keys(metadata).length > 0) body.metadata = metadata;
  return body;
}

async function callGateway(fetchFn, url, headers, init, logLabel) {
  let response;
  try {
    response = await fetchFn(url, {
      ...init,
      headers,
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
    // Diagnóstico sem dados pessoais: só status e código/mensagem da Sigilo.
    const gatewayCode =
      (typeof data?.errorCode === "string" && data.errorCode) ||
      (typeof data?.code === "string" && data.code) ||
      (typeof data?.error?.code === "string" && data.error.code) ||
      null;
    const gatewayMessage =
      (typeof data?.message === "string" && data.message.slice(0, 200)) ||
      (typeof data?.error?.message === "string" && data.error.message.slice(0, 200)) ||
      null;
    console.error(logLabel, JSON.stringify({ status: response.status, gatewayCode, gatewayMessage }));
    if (response.status === 429) return { ok: false, status: 429, code: "gateway_rate_limited", gatewayCode, gatewayMessage };
    if (response.status === 404) return { ok: false, status: 404, code: "transaction_not_found", gatewayCode, gatewayMessage };
    if (response.status === 422 || response.status === 400) {
      return { ok: false, status: 422, code: "charge_rejected", gatewayCode, gatewayMessage };
    }
    return { ok: false, status: 502, code: "gateway_error", gatewayCode, gatewayMessage };
  }
  return { ok: true, status: response.status, data };
}

async function fetchTransactionStatus(env, deps, id) {
  const cache = deps.cache;
  const now = deps.now();
  const cached = cache.get(id);
  if (cached && now - cached.at < STATUS_CACHE_TTL_MS) return cached.result;

  const lx = usesLxPay(env);
  const result = lx
    ? await callLxPay(deps.fetch, env, `/api/v1/transactions/${encodeURIComponent(id)}`, { method: "GET" })
    : await callSigilo(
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
          status: lx ? mapLxStatus(result.data?.status) : result.data?.status ?? "PENDING",
          paidAt: result.data?.paidAt ?? null,
        },
        // Uso interno (não vai para o navegador): traz o retrato do pedido
        // anexado na cobrança para atualizar a UTMify quando for pago.
        metadata: result.data?.metadata ?? null,
      }
    : { ok: false, status: result.status, code: result.code };
  // Só cacheia sucesso; erro pode ser transitório.
  if (mapped.ok) cache.set(id, { at: now, result: mapped });
  return mapped;
}

function tokensMatch(received, expected) {
  if (typeof received !== "string" || typeof expected !== "string") return false;
  const a = Buffer.from(received);
  const b = Buffer.from(expected);
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

function resolveDeps(deps = {}) {
  return {
    env: deps.env || process.env,
    fetch: deps.fetch || globalThis.fetch,
    cache: deps.cache || statusCache,
    utmifySent: deps.utmifySent || utmifySentCache,
    now: deps.now || (() => Date.now()),
  };
}

// POST /api/pix/charge — cria a cobrança Pix na Sigilo Pay.
export function createChargeHandler(deps = {}) {
  return async function handler(req, res) {
    const { env, fetch: fetchFn, cache, now, utmifySent } = resolveDeps(deps);
    if (handlePreflight(req, res, env)) return;
    applyCors(req, res, env);
    if (!isOriginAllowed(req, env)) {
      return sendError(res, 403, "origin_not_allowed", "Origem não autorizada.");
    }
    if (req.method !== "POST") {
      return sendError(res, 405, "method_not_allowed", "Método não permitido.");
    }
    if (!hasKeys(env)) {
      return sendError(res, 500, "server_not_configured", "Pagamento indisponível no momento.");
    }

    const { data, error } = await readJsonBody(req);
    if (error) return sendError(res, 400, error, "Pedido inválido.");

    const validation = validateChargePayload(data);
    if (validation.error) {
      const messages = {
        amount_mismatch: "Valor do pedido divergente. Atualize a página e tente de novo.",
        amount_below_minimum: "Valor mínimo para Pix é R$ 1,00.",
        invalid_client_document: "Informe um CPF ou CNPJ válido para pagar via Pix.",
      };
      return sendError(
        res,
        400,
        validation.error,
        messages[validation.error] || "Confira os dados do pedido e tente de novo.",
      );
    }

    const payload = validation.payload;
    if (!payload.identifier) payload.identifier = `central-acai-${randomUUID()}`;
    const utmifyEnabled = usesUtmify(env);
    const snapshot = buildUtmifySnapshot(payload, clientIp(req), now());
    // Assinado para ir junto da cobrança na LX Pay; o aviso de pagamento
    // consegue então atualizar a UTMify mesmo com o site fechado.
    const metadataToken = utmifyEnabled ? signOrderToken(env, snapshot) : null;
    const lx = usesLxPay(env);
    let result;
    if (lx) {
      result = await callLxPay(fetchFn, env, "/api/v1/transactions", {
        method: "POST",
        body: JSON.stringify(toLxPayload(payload, metadataToken)),
      });
    } else {
      // O callback é montado pelo servidor (nunca aceito do navegador).
      const publicBase = (env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, "");
      if (publicBase) payload.callbackUrl = `${publicBase}/api/pix/webhook`;
      const sigiloPayload = { ...payload };
      delete sigiloPayload.tracking;
      if (metadataToken) {
        sigiloPayload.metadata = { ...(payload.metadata || {}), utmifyOrder: metadataToken };
      }
      result = await callSigilo(fetchFn, env, "/gateway/pix/receive", {
        method: "POST",
        body: JSON.stringify(sigiloPayload),
      });
    }
    if (!result.ok) {
      return sendJson(res, result.status, {
        error: {
          code: result.code,
          message: "Não foi possível gerar o Pix agora.",
          gatewayCode: result.gatewayCode ?? null,
          gatewayMessage: result.gatewayMessage ?? null,
        },
      });
    }

    let tx = result.data || {};
    if (lx) {
      // Resposta da LX Pay: id, status, pixCopyPaste, pixQrCode (imagem), pixExpiresAt.
      tx = {
        transactionId: tx.id ?? null,
        status: mapLxStatus(tx.status),
        pix: {
          code: tx.pixCopyPaste ?? null,
          image: tx.pixQrCode ?? null,
          expiresAt: tx.pixExpiresAt ?? null,
        },
        _fields: Object.keys(tx),
      };
    }
    const pix = isPlainObject(tx.pix) ? tx.pix : {};
    if (!pix.code) {
      // A Sigilo Pay aceitou, mas a resposta veio sem o código Pix esperado.
      // Registra só os NOMES dos campos recebidos (sem valores) para diagnóstico.
      const fields = `${(tx._fields || Object.keys(tx)).slice(0, 20).join(",")}|${Object.keys(pix).slice(0, 15).join(",")}`;
      console.error("sigilopay_missing_pix_code", JSON.stringify({ fields }));
      return sendJson(res, 502, {
        error: {
          code: `pix_code_missing [${fields}]`,
          message: "A cobrança foi criada, mas o código Pix não veio na resposta.",
          gatewayCode: null,
          gatewayMessage: null,
        },
      });
    }
    let orderToken = null;
    if (utmifyEnabled) {
      // Envia o pedido como aguardando pagamento; se a UTMify falhar, o Pix
      // continua valendo (a falha só fica registrada no log).
      await sendUtmifyOrder(fetchFn, env, snapshot, "waiting_payment", null, utmifySent);
      // Este token vai para o navegador e só vale para esta transação.
      orderToken = signOrderToken(env, { ...snapshot, transactionId: tx.transactionId ?? null });
    }
    // Devolve só o necessário para o cliente pagar — nada de dados do cliente.
    return sendJson(res, 201, {
      transactionId: tx.transactionId ?? null,
      status: tx.status ?? "PENDING",
      pix: {
        code: pix.code ?? null,
        image: pix.image ?? null,
        expiresAt: pix.expiresAt ?? null,
      },
      ...(orderToken ? { orderToken } : {}),
    });
  };
}

// GET /api/pix/status?id=... — consulta se o Pix já foi pago (cache de 5s).
export function createStatusHandler(deps = {}) {
  return async function handler(req, res) {
    const resolved = resolveDeps(deps);
    const { env } = resolved;
    if (handlePreflight(req, res, env)) return;
    applyCors(req, res, env);
    if (!isOriginAllowed(req, env)) {
      return sendError(res, 403, "origin_not_allowed", "Origem não autorizada.");
    }
    if (req.method !== "GET") {
      return sendError(res, 405, "method_not_allowed", "Método não permitido.");
    }
    if (!hasKeys(env)) {
      return sendError(res, 500, "server_not_configured", "Pagamento indisponível no momento.");
    }
    const search = new URL(req.url || "/", "http://localhost").searchParams;
    const id = req.query?.id || search.get("id") || "";
    const orderParam = req.query?.order || search.get("order") || "";
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) {
      return sendError(res, 400, "invalid_transaction_id", "Transação inválida.");
    }
    const result = await fetchTransactionStatus(env, resolved, id);
    if (!result.ok) {
      return sendError(res, result.status, result.code, "Não foi possível consultar o pagamento.");
    }
    if (result.body.status === "COMPLETED" && usesUtmify(env)) {
      // Usa o retrato assinado anexado na cobrança (LX Pay) ou, se não vier,
      // o token assinado que o navegador devolveu junto da consulta.
      const snapshot =
        snapshotFromMetadata(env, result.metadata) ||
        snapshotFromOrderToken(env, orderParam, id);
      if (snapshot) {
        await sendUtmifyOrder(
          resolved.fetch,
          env,
          snapshot,
          "paid",
          result.body.paidAt,
          resolved.utmifySent,
        );
      }
    }
    return sendJson(res, 200, result.body);
  };
}

// Aviso de pagamento da LX Pay. Este servidor não guarda pedidos (o site
// libera o pedido consultando /api/pix/status), então o aviso só é
// conferido e reconhecido. Com LXPAY_WEBHOOK_SECRET configurado, a
// assinatura HMAC-SHA256("<unix>.<corpo>") é exigida.
async function handleLxWebhook(req, res, resolved) {
  const { env } = resolved;
  let raw = req.body;
  if (raw === undefined || raw === null) {
    const chunks = [];
    let size = 0;
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) return sendError(res, 400, "payload_too_large", "Payload inválido.");
        chunks.push(chunk);
      }
    } catch {
      return sendError(res, 400, "invalid_payload", "Payload inválido.");
    }
    raw = Buffer.concat(chunks).toString("utf8");
  } else if (Buffer.isBuffer(raw)) raw = raw.toString("utf8");
  else if (typeof raw !== "string") raw = JSON.stringify(raw);

  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    return sendError(res, 400, "invalid_payload", "Payload inválido.");
  }
  if (!isPlainObject(data)) return sendError(res, 400, "invalid_payload", "Payload inválido.");

  const secret = env.LXPAY_WEBHOOK_SECRET;
  if (!secret) {
    // Sem secret não dá para conferir quem enviou: reconhece e não faz nada.
    return sendJson(res, 200, { ok: true, verified: false });
  }
  const seconds = Math.floor(Date.parse(String(req.headers?.["x-webhook-timestamp"] || "")) / 1000);
  const expected = createHmac("sha256", secret).update(`${seconds}.${raw}`).digest("hex");
  if (!Number.isFinite(seconds) || !tokensMatch(String(req.headers?.["x-webhook-signature"] || ""), expected)) {
    return sendError(res, 401, "invalid_signature", "Assinatura inválida.");
  }

  const id = data.data?.transactionId;
  if (typeof id !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(id)) {
    return sendJson(res, 200, { ok: true }); // evento sem venda (ex.: saque)
  }
  // Nunca confiar só no aviso: reconsulta a venda na LX Pay.
  const result = await fetchTransactionStatus(env, resolved, id);
  if (!result.ok && result.status !== 404) {
    return sendError(res, 502, "gateway_error", "Tente novamente.");
  }
  const lxPaidEvent =
    data.event === "payment_completed" ||
    data.event === "transaction.paid" ||
    String(data.data?.status || "").toLowerCase() === "completed";
  if (lxPaidEvent && usesUtmify(env)) {
    const snapshot =
      snapshotFromMetadata(env, result.metadata) ||
      snapshotFromMetadata(env, data.data?.metadata);
    if (snapshot) {
      const approvedAt = (result.ok && result.body.paidAt) || data.data?.paidAt || data.timestamp || null;
      await sendUtmifyOrder(resolved.fetch, env, snapshot, "paid", approvedAt, resolved.utmifySent);
    }
  }
  return sendJson(res, 200, { ok: true, status: result.ok ? result.body.status : "NOT_FOUND" });
}

// POST /api/pix/webhook — aviso de pagamento (LX Pay ou Sigilo Pay).
// Servidor-a-servidor: sem CORS, autenticado pelo token do painel.
export function createWebhookHandler(deps = {}) {
  return async function handler(req, res) {
    const resolved = resolveDeps(deps);
    const { env } = resolved;
    if (req.method !== "POST") {
      return sendError(res, 405, "method_not_allowed", "Método não permitido.");
    }
    if (usesLxPay(env)) return handleLxWebhook(req, res, resolved);
    if (!env.SIGILOPAY_WEBHOOK_TOKEN) {
      return sendError(res, 500, "server_not_configured", "Webhook não configurado.");
    }
    const { data, error } = await readJsonBody(req);
    if (error || !isPlainObject(data)) {
      return sendError(res, 400, "invalid_payload", "Payload inválido.");
    }
    if (!tokensMatch(data.token, env.SIGILOPAY_WEBHOOK_TOKEN)) {
      return sendError(res, 401, "invalid_token", "Token inválido.");
    }

    const tx = isPlainObject(data.transaction) ? data.transaction : {};
    const id = tx.transactionId ?? tx.id ?? data.transactionId ?? data.id;
    if (typeof id !== "string" || !/^[A-Za-z0-9._-]{1,128}$/.test(id)) {
      return sendError(res, 400, "invalid_transaction_id", "Transação inválida.");
    }

    // Nunca confiar só no payload: reconsulta a transação na Sigilo Pay
    // antes de considerar o pedido pago. (Este servidor não guarda pedidos;
    // a liberação do pedido é feita pelo site consultando /api/pix/status.)
    if (hasKeys(env)) {
      const result = await fetchTransactionStatus(env, resolved, id);
      if (!result.ok && result.status !== 404) {
        // Erro transitório: 502 faz a Sigilo Pay tentar de novo depois.
        return sendError(res, 502, "gateway_error", "Tente novamente.");
      }
      const sigiloPaidEvent = String(data.event || "").toUpperCase() === "TRANSACTION_PAID";
      if ((result.ok && result.body.status === "COMPLETED" || sigiloPaidEvent) && usesUtmify(env)) {
        const snapshot =
          snapshotFromMetadata(env, result.metadata) ||
          snapshotFromMetadata(env, data.metadata);
        if (snapshot) {
          await sendUtmifyOrder(
            resolved.fetch,
            env,
            snapshot,
            "paid",
            result.ok ? result.body.paidAt : null,
            resolved.utmifySent,
          );
        }
      }
      return sendJson(res, 200, {
        ok: true,
        status: result.ok ? result.body.status : "NOT_FOUND",
      });
    }
    return sendJson(res, 200, { ok: true });
  };
}
