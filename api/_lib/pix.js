// Central do Açaí — servidor seguro do Pix (Sigilo Pay)
// Vercel Serverless Functions (Node), sem dependências.
//
// O código vive no repositório GitHub ofertadigital/central_acai, mas quem
// executa é a Vercel: GitHub Pages não roda código de servidor nem guarda
// segredos. A chave secreta da Sigilo Pay vive SOMENTE nas Environment
// Variables da Vercel. O navegador nunca vê a chave: ele chama
// POST /api/pix/charge e GET /api/pix/status aqui, e este servidor fala
// com a Sigilo Pay por trás.
//
// Variáveis de ambiente (Vercel → Settings → Environment Variables):
//   SIGILOPAY_PUBLIC_KEY    chave pública da Sigilo Pay
//   SIGILOPAY_SECRET_KEY    chave secreta da Sigilo Pay
//   SIGILOPAY_WEBHOOK_TOKEN token do webhook do painel Sigilo Pay
//   ALLOWED_ORIGIN          origem do site autorizada no CORS
//                           (padrão: https://ofertadigital.github.io)
//   PUBLIC_BASE_URL         (opcional) URL pública deste projeto na Vercel,
//                           usada para montar o callbackUrl do webhook
//                           (ex.: https://central-acai.vercel.app)
//   SIGILOPAY_API_BASE      (opcional) padrão https://app.sigilopay.com.br/api/v1
//
// Este arquivo fica em api/_lib/ de propósito: pastas/arquivos com "_"
// não viram rota na Vercel, é só módulo compartilhado.

import { createHmac, timingSafeEqual } from "node:crypto";

const DEFAULT_API_BASE = "https://api.lxpayoficial.online";
const DEFAULT_ALLOWED_ORIGIN = "https://ofertadigital.github.io";
const STATUS_CACHE_TTL_MS = 5000;
const MAX_BODY_BYTES = 64 * 1024;

// Cache curto do status para não martelar a Sigilo Pay (polling gera 429).
// Vive na memória da instância da função; some quando ela recicla, tudo bem.
const statusCache = new Map();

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
  if (!allowedOrigins(env).includes(origin) && !/^https:\/\/[a-z0-9-]+\.metaaivm\.com$/.test(origin)) return false;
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
  // Prévia do Space dentro do app Muse (subdomínio muda a cada sessão).
  if (/^https:\/\/[a-z0-9-]+\.metaaivm\.com$/.test(origin)) return true;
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

  // Parâmetros de rastreio (UTMify): vão no metadata da Sigilo para o
  // webhook conseguir reenviar o evento "pago" com a mesma atribuição.
  const trackingParameters = {};
  const trackingSource = isPlainObject(data.trackingParameters) ? data.trackingParameters : {};
  for (const key of ["src", "sck", "utm_source", "utm_campaign", "utm_medium", "utm_content", "utm_term"]) {
    const value = trackingSource[key];
    trackingParameters[key] =
      typeof value === "string" && value.trim() ? value.trim().slice(0, 255) : null;
  }
  const trackingMetadata = Object.fromEntries(
    Object.entries(trackingParameters).filter(([, value]) => value),
  );
  if (Object.keys(trackingMetadata).length > 0) {
    payload.metadata = { ...(payload.metadata || {}), ...trackingMetadata };
  }

  return { payload, trackingParameters };
}

function apiBase(env) {
  return (env.LXPAY_API_BASE || DEFAULT_API_BASE).replace(/\/+$/, "");
}

function gatewayHeaders(env) {
  const auth = Buffer.from(`${env.LXPAY_PUBLIC_KEY}:${env.LXPAY_SECRET_KEY}`).toString("base64");
  return {
    "content-type": "application/json",
    accept: "application/json",
    "user-agent": "central-do-acai-pix-server/1.0",
    authorization: `Basic ${auth}`,
  };
}

function hasKeys(env) {
  return Boolean(env.LXPAY_PUBLIC_KEY && env.LXPAY_SECRET_KEY);
}

// ---------- UTMify ----------
// Envia o pedido para a UTMify (Pix gerado = waiting_payment, pago = paid).
// Token só na Environment Variable UTMIFY_API_TOKEN da Vercel. Falha aqui
// nunca bloqueia a cobrança: só registra status/código nos logs.
const UTMIFY_ORDERS_URL = "https://api.utmify.com.br/api-credentials/orders";

function utmifyDate(date) {
  return date.toISOString().slice(0, 19).replace("T", " ");
}

async function sendUtmifyOrder(env, fetchFn, order) {
  if (!env.UTMIFY_API_TOKEN) return { skipped: true };
  try {
    const response = await fetchFn(UTMIFY_ORDERS_URL, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json",
        "x-api-token": env.UTMIFY_API_TOKEN,
      },
      body: JSON.stringify(order),
    });
    let data = null;
    try {
      data = await response.json();
    } catch {
      data = null;
    }
    if (!response.ok) {
      console.error(
        "utmify_error",
        JSON.stringify({
          status: response.status,
          code: data?.code ?? data?.errorCode ?? null,
          message: typeof data?.message === "string" ? data.message.slice(0, 200) : null,
          orderStatus: order.status,
        }),
      );
      return { ok: false, status: response.status };
    }
    console.log("utmify_sent", JSON.stringify({ orderStatus: order.status }));
    return { ok: true, status: response.status };
  } catch {
    console.error("utmify_error", JSON.stringify({ status: 0, orderStatus: order.status }));
    return { ok: false, status: 0 };
  }
}

function buildUtmifyOrder({ orderId, status, createdAt, approvedDate, client, products, amount, trackingParameters }) {
  const totalPriceInCents = Math.round(amount * 100);
  return {
    orderId,
    platform: "CentralDoAcai",
    paymentMethod: "pix",
    status,
    createdAt: utmifyDate(createdAt),
    approvedDate: approvedDate ? utmifyDate(approvedDate) : null,
    refundedAt: null,
    customer: {
      name: client.name,
      email: client.email,
      phone: onlyDigits(client.phone),
      document: onlyDigits(client.document),
      country: "BR",
    },
    products: products.map((item) => ({
      id: String(item.id),
      name: item.name,
      planId: null,
      planName: null,
      quantity: item.quantity,
      priceInCents: Math.round(item.price * 100),
    })),
    trackingParameters: trackingParameters || {
      src: null, sck: null, utm_source: null, utm_campaign: null,
      utm_medium: null, utm_content: null, utm_term: null,
    },
    commission: {
      totalPriceInCents,
      gatewayFeeInCents: 0,
      userCommissionInCents: totalPriceInCents,
    },
  };
}

// Chama a Sigilo Pay sem nunca devolver o corpo cru de erro dela ao
// navegador (pode conter dados do cliente ou detalhes internos).
async function callSigilo(fetchFn, env, path, init) {
  let response;
  try {
    response = await fetchFn(`${apiBase(env)}${path}`, {
      ...init,
      headers: gatewayHeaders(env),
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
    console.error("lxpay_error", JSON.stringify({ status: response.status, gatewayCode, gatewayMessage }));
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

  const result = await callSigilo(
    deps.fetch,
    env,
    `/api/v1/transactions/${encodeURIComponent(id)}`,
    { method: "GET" },
  );
  const mapped = result.ok
    ? {
        ok: true,
        raw: result.data,
        body: {
          transactionId: result.data?.id ?? id,
          status: { paid: "COMPLETED", pending: "PENDING", processing: "PENDING", failed: "FAILED", cancelled: "FAILED", refunded: "REFUNDED" }[result.data?.status] ?? "PENDING",
          paidAt: result.data?.paidAt ?? null,
        },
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
    now: deps.now || (() => Date.now()),
  };
}

// POST /api/pix/charge — cria a cobrança Pix na Sigilo Pay.
export function createChargeHandler(deps = {}) {
  return async function handler(req, res) {
    const { env, fetch: fetchFn, cache, now } = resolveDeps(deps);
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
    // Cobrança Pix na LXPay (valores em centavos, Basic Auth pk:sk).
    const publicBase = (env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, "");
    const phoneDigits = onlyDigits(payload.client.phone);
    const lxPayload = {
      amount: Math.round(payload.amount * 100),
      currency: "BRL",
      method: "pix",
      description: payload.description || "Pedido Central do Açaí",
      customer: {
        name: payload.client.name,
        email: payload.client.email,
        document: payload.client.document,
        phone: phoneDigits.startsWith("55") ? `+${phoneDigits}` : `+55${phoneDigits}`,
      },
      items: payload.products.map((item) => ({
        title: item.name,
        quantity: item.quantity,
        unitPrice: Math.round(item.price * 100),
        externalRef: item.id,
      })),
      metadata: {
        ...(payload.metadata || {}),
        utmify: JSON.stringify({
          client: payload.client,
          products: payload.products,
          amount: payload.amount,
          trackingParameters: validation.trackingParameters,
        }).slice(0, 4000),
      },
      idempotencyKey: payload.identifier || `central-acai-${now()}`,
    };
    if (publicBase) lxPayload.webhookUrl = `${publicBase}/api/pix/webhook`;

    const result = await callSigilo(fetchFn, env, "/api/v1/transactions", {
      method: "POST",
      body: JSON.stringify(lxPayload),
    });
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

    const tx = result.data || {};
    // Pix gerado: avisa a UTMify (waiting_payment) com as UTMs do pedido.
    await sendUtmifyOrder(
      env,
      fetchFn,
      buildUtmifyOrder({
        orderId: payload.identifier || tx.transactionId || tx.id,
        status: "waiting_payment",
        createdAt: new Date(now()),
        approvedDate: null,
        client: payload.client,
        products: payload.products,
        amount: payload.amount,
        trackingParameters: validation.trackingParameters,
      }),
    );
    // Devolve só o necessário para o cliente pagar — nada de dados do cliente.
    return sendJson(res, 201, {
      transactionId: tx.id ?? null,
      status: "PENDING",
      pix: {
        code: tx.pixCopyPaste ?? null,
        image: tx.pixQrCode
          ? tx.pixQrCode.startsWith("data:") || tx.pixQrCode.startsWith("http")
            ? tx.pixQrCode
            : `data:image/png;base64,${tx.pixQrCode}`
          : null,
        expiresAt: tx.pixExpiresAt ?? null,
      },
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
    const id =
      req.query?.id || new URL(req.url || "/", "http://localhost").searchParams.get("id") || "";
    if (!/^[A-Za-z0-9._-]{1,128}$/.test(id)) {
      return sendError(res, 400, "invalid_transaction_id", "Transação inválida.");
    }
    const result = await fetchTransactionStatus(env, resolved, id);
    if (!result.ok) {
      return sendError(res, result.status, result.code, "Não foi possível consultar o pagamento.");
    }
    return sendJson(res, 200, result.body);
  };
}

// POST /api/pix/webhook — aviso de pagamento da Sigilo Pay.
// Servidor-a-servidor: sem CORS, autenticado pelo token do painel.
export function createWebhookHandler(deps = {}) {
  return async function handler(req, res) {
    const resolved = resolveDeps(deps);
    const { env } = resolved;
    if (req.method !== "POST") {
      return sendError(res, 405, "method_not_allowed", "Método não permitido.");
    }
    if (!env.LXPAY_WEBHOOK_TOKEN) {
      return sendError(res, 500, "server_not_configured", "Webhook não configurado.");
    }
    const { data, error } = await readJsonBody(req);
    if (error || !isPlainObject(data)) {
      return sendError(res, 400, "invalid_payload", "Payload inválido.");
    }
    // Assinatura HMAC da LXPay quando o corpo cru está disponível.
    // Sem corpo cru, a reconsulta da transação abaixo é a prova do pagamento.
    const signature = req.headers?.["x-webhook-signature"];
    const timestamp = req.headers?.["x-webhook-timestamp"];
    if (signature && timestamp && typeof req.body === "string") {
      const t = Math.floor(new Date(timestamp).getTime() / 1000);
      const expected = createHmac("sha256", env.LXPAY_WEBHOOK_TOKEN)
        .update(`${t}.${req.body}`)
        .digest("hex");
      if (!tokensMatch(signature, expected)) {
        return sendError(res, 401, "invalid_token", "Assinatura inválida.");
      }
    }

    const tx = isPlainObject(data.data) ? data.data : {};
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
      // Pix pago/reembolsado: avisa a UTMify com os dados da transação.
      const statusMap = { COMPLETED: "paid", REFUNDED: "refunded", CHARGED_BACK: "chargedback" };
      const utmifyStatus = result.ok ? statusMap[result.body.status] : null;
      if (utmifyStatus) {
        const raw = isPlainObject(result.raw) ? result.raw : tx;
        let stored = {};
        try { stored = JSON.parse(raw.metadata?.utmify || "{}"); } catch { stored = {}; }
        const client = stored.client || (raw.customerName ? { name: raw.customerName, email: raw.customerEmail, phone: raw.customerPhone, document: raw.customerDocument } : null);
        const products = stored.products || null;
        const amount = stored.amount || (Number(raw.amount) > 0 ? Number(raw.amount) / 100 : NaN);
        if (isPlainObject(client) && products?.length && Number.isFinite(amount) && amount > 0) {
          const metadata = isPlainObject(raw.metadata) ? raw.metadata : {};
          const trackingParameters = {};
          for (const key of ["src", "sck", "utm_source", "utm_campaign", "utm_medium", "utm_content", "utm_term"]) {
            trackingParameters[key] = stored.trackingParameters?.[key] ?? (typeof metadata[key] === "string" ? metadata[key] : null);
          }
          const createdRaw = raw.createdAt || raw.created_at;
          await sendUtmifyOrder(
            env,
            resolved.fetch,
            buildUtmifyOrder({
              orderId: raw.externalReference || tx.externalReference || id,
              status: utmifyStatus,
              createdAt: createdRaw && !Number.isNaN(Date.parse(createdRaw)) ? new Date(createdRaw) : new Date(resolved.now()),
              approvedDate: utmifyStatus === "paid" ? new Date(resolved.now()) : null,
              client,
              products,
              amount,
              trackingParameters,
            }),
          );
        } else {
          console.error("utmify_skip_missing_data", JSON.stringify({ orderStatus: utmifyStatus }));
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
