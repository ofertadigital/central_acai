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

import { timingSafeEqual } from "node:crypto";

const DEFAULT_API_BASE = "https://app.sigilopay.com.br/api/v1";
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
    console.error("sigilopay_error", JSON.stringify({ status: response.status, gatewayCode, gatewayMessage }));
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
    // O callback é montado pelo servidor (nunca aceito do navegador).
    const publicBase = (env.PUBLIC_BASE_URL || "").trim().replace(/\/+$/, "");
    if (publicBase) payload.callbackUrl = `${publicBase}/api/pix/webhook`;

    const result = await callSigilo(fetchFn, env, "/gateway/pix/receive", {
      method: "POST",
      body: JSON.stringify(payload),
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
    const pix = isPlainObject(tx.pix) ? tx.pix : {};
    if (!pix.code) {
      // A Sigilo Pay aceitou, mas a resposta veio sem o código Pix esperado.
      // Registra só os NOMES dos campos recebidos (sem valores) para diagnóstico.
      const fields = `${Object.keys(tx).slice(0, 15).join(",")}|${Object.keys(pix).slice(0, 15).join(",")}`;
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
    // Devolve só o necessário para o cliente pagar — nada de dados do cliente.
    return sendJson(res, 201, {
      transactionId: tx.transactionId ?? null,
      status: tx.status ?? "PENDING",
      pix: {
        code: pix.code ?? null,
        image: pix.image ?? null,
        expiresAt: pix.expiresAt ?? null,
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
      return sendJson(res, 200, {
        ok: true,
        status: result.ok ? result.body.status : "NOT_FOUND",
      });
    }
    return sendJson(res, 200, { ok: true });
  };
}
