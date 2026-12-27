// Testes locais das Vercel Functions do Pix com mock da LX Pay e da Sigilo Pay.
// Sem rede real e sem chaves reais: fetch e env são substituídos.
import test from "node:test";
import assert from "node:assert/strict";
import {
  createChargeHandler,
  createStatusHandler,
  createWebhookHandler,
} from "../api/_lib/pix.js";

const ENV = {
  SIGILOPAY_PUBLIC_KEY: "publica-de-teste",
  SIGILOPAY_SECRET_KEY: "secreta-de-teste",
  SIGILOPAY_WEBHOOK_TOKEN: "token-webhook-de-teste",
  ALLOWED_ORIGIN: "https://ofertadigital.github.io",
  PUBLIC_BASE_URL: "https://central-acai.exemplo.vercel.app",
};

const CLIENT = {
  name: "Cliente Teste",
  email: "cliente@exemplo.com",
  phone: "(11) 99999-0000",
  document: "123.456.789-09",
};
const PRODUCTS = [
  { id: "acai-especial", name: "Açaí Especial com Nutella", quantity: 2, price: 9.9 },
  { id: "coca-lata", name: "Coca-Cola Lata 350ml", quantity: 1, price: 6.0 },
]; // total recalculado: 25.80

function mockSigilo() {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    if (url.endsWith("/gateway/pix/receive")) {
      return new Response(
        JSON.stringify({
          transactionId: "tx-123",
          status: "PENDING",
          client: CLIENT, // não pode vazar para o navegador
          pix: {
            code: "000201pix-copia-e-cola-de-teste",
            image: "https://exemplo.com/qr.png",
            expiresAt: "2026-12-27T15:30:00.000Z",
          },
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    if (url.includes("/gateway/transactions")) {
      return new Response(
        JSON.stringify({ transactionId: "tx-123", status: "COMPLETED", paidAt: "2026-12-27T15:01:00.000Z" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  };
  return { calls, fetchFn };
}

function mockReq({ method = "POST", url = "/api/pix/charge", origin = ENV.ALLOWED_ORIGIN, body, query } = {}) {
  return {
    method,
    url,
    query: query || {},
    headers: origin ? { origin, "content-type": "application/json" } : { "content-type": "application/json" },
    body,
  };
}

function mockRes() {
  return {
    statusCode: null,
    headers: {},
    body: null,
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    status(code) {
      this.statusCode = code;
      return this;
    },
    json(payload) {
      this.body = payload;
      return this;
    },
    end() {
      return this;
    },
  };
}

test("cobrança criada: recalcula amount, usa chaves do env e filtra a resposta", async () => {
  const { calls, fetchFn } = mockSigilo();
  const handler = createChargeHandler({ env: ENV, fetch: fetchFn, cache: new Map() });
  const res = mockRes();
  await handler(mockReq({ body: { amount: 25.8, client: CLIENT, products: PRODUCTS } }), res);

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.transactionId, "tx-123");
  assert.equal(res.body.status, "PENDING");
  assert.equal(res.body.pix.code, "000201pix-copia-e-cola-de-teste");
  assert.equal(res.body.pix.image, "https://exemplo.com/qr.png");
  assert.equal(res.body.client, undefined, "dados do cliente não podem voltar ao navegador");
  assert.equal(res.headers["access-control-allow-origin"], ENV.ALLOWED_ORIGIN);

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://app.sigilopay.com.br/api/v1/gateway/pix/receive");
  assert.equal(calls[0].init.headers["x-public-key"], "publica-de-teste");
  assert.equal(calls[0].init.headers["x-secret-key"], "secreta-de-teste");
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.amount, 25.8);
  assert.equal(sent.client.document, "12345678909");
  assert.equal(sent.callbackUrl, "https://central-acai.exemplo.vercel.app/api/pix/webhook");
});

test("amount divergente é recusado sem chamar a Sigilo Pay", async () => {
  const { calls, fetchFn } = mockSigilo();
  const handler = createChargeHandler({ env: ENV, fetch: fetchFn, cache: new Map() });
  const res = mockRes();
  await handler(mockReq({ body: { amount: 1.0, client: CLIENT, products: PRODUCTS } }), res);
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error.code, "amount_mismatch");
  assert.equal(calls.length, 0);
});

test("sem CPF/CNPJ a cobrança é recusada", async () => {
  const { calls, fetchFn } = mockSigilo();
  const handler = createChargeHandler({ env: ENV, fetch: fetchFn, cache: new Map() });
  const res = mockRes();
  await handler(
    mockReq({ body: { client: { ...CLIENT, document: "" }, products: PRODUCTS } }),
    res,
  );
  assert.equal(res.statusCode, 400);
  assert.equal(res.body.error.code, "invalid_client_document");
  assert.equal(calls.length, 0);
});

test("CORS: origem fora da lista é bloqueada e preflight da origem certa passa", async () => {
  const { calls, fetchFn } = mockSigilo();
  const handler = createChargeHandler({ env: ENV, fetch: fetchFn, cache: new Map() });

  const blocked = mockRes();
  await handler(
    mockReq({ origin: "https://site-malicioso.exemplo", body: { client: CLIENT, products: PRODUCTS } }),
    blocked,
  );
  assert.equal(blocked.statusCode, 403);
  assert.equal(blocked.headers["access-control-allow-origin"], undefined);
  assert.equal(calls.length, 0);

  const preflight = mockRes();
  await handler(mockReq({ method: "OPTIONS" }), preflight);
  assert.equal(preflight.statusCode, 204);
  assert.equal(preflight.headers["access-control-allow-origin"], ENV.ALLOWED_ORIGIN);
  assert.match(preflight.headers["access-control-allow-methods"], /POST/);
});

test("status consulta a Sigilo Pay e usa cache de 5s", async () => {
  const { calls, fetchFn } = mockSigilo();
  const handler = createStatusHandler({ env: ENV, fetch: fetchFn, cache: new Map() });
  const make = () =>
    mockReq({ method: "GET", url: "/api/pix/status?id=tx-123", query: { id: "tx-123" } });

  const first = mockRes();
  await handler(make(), first);
  const second = mockRes();
  await handler(make(), second);

  assert.equal(first.statusCode, 200);
  assert.equal(first.body.status, "COMPLETED");
  assert.equal(second.statusCode, 200);
  assert.equal(calls.length, 1, "segunda consulta em 5s deve vir do cache");
});

test("webhook com token errado é recusado", async () => {
  const { calls, fetchFn } = mockSigilo();
  const handler = createWebhookHandler({ env: ENV, fetch: fetchFn, cache: new Map() });
  const res = mockRes();
  await handler(
    mockReq({
      url: "/api/pix/webhook",
      origin: null,
      body: { event: "TRANSACTION_PAID", token: "errado", transaction: { id: "tx-123" } },
    }),
    res,
  );
  assert.equal(res.statusCode, 401);
  assert.equal(calls.length, 0);
});

test("webhook com token certo reconsulta a transação e responde 200", async () => {
  const { calls, fetchFn } = mockSigilo();
  const handler = createWebhookHandler({ env: ENV, fetch: fetchFn, cache: new Map() });
  const res = mockRes();
  await handler(
    mockReq({
      url: "/api/pix/webhook",
      origin: null,
      body: {
        event: "TRANSACTION_PAID",
        token: "token-webhook-de-teste",
        transaction: { id: "tx-123", status: "COMPLETED" },
      },
    }),
    res,
  );
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, "COMPLETED");
  assert.equal(calls.length, 1, "deve reconsultar a transação na Sigilo Pay");
  assert.match(calls[0].url, /\/gateway\/transactions\?id=tx-123/);
});

test("sem chaves configuradas responde erro genérico sem vazar detalhe", async () => {
  const { fetchFn } = mockSigilo();
  const handler = createChargeHandler({
    env: { ALLOWED_ORIGIN: ENV.ALLOWED_ORIGIN },
    fetch: fetchFn,
    cache: new Map(),
  });
  const res = mockRes();
  await handler(mockReq({ body: { client: CLIENT, products: PRODUCTS } }), res);
  assert.equal(res.statusCode, 500);
  assert.equal(res.body.error.code, "server_not_configured");
});

// ---------- LX Pay ----------
import { createHmac } from "node:crypto";

const LX_ENV = {
  ...ENV, // chaves da Sigilo continuam lá: a LX Pay tem prioridade
  LXPAY_PUBLIC_KEY: "pk_live_teste",
  LXPAY_SECRET_KEY: "sk_live_teste",
  LXPAY_WEBHOOK_SECRET: "whsec_teste",
};

function mockLx(status = "pending") {
  const calls = [];
  const fetchFn = async (url, init) => {
    calls.push({ url, init });
    if (init.method === "POST" && url.endsWith("/api/v1/transactions")) {
      return new Response(
        JSON.stringify({
          id: "0192f8c1-2b3a-7f10-9c4d-a1b2c3d4e5f6",
          amount: 2580,
          status: "pending",
          pixQrCode: "data:image/png;base64,AAAA",
          pixCopyPaste: "00020126lx-copia-e-cola",
          pixExpiresAt: "2026-12-27T16:00:00.000Z",
        }),
        { status: 201 },
      );
    }
    if (init.method === "GET" && url.includes("/api/v1/transactions/")) {
      return new Response(JSON.stringify({ id: "0192f8c1-2b3a-7f10-9c4d-a1b2c3d4e5f6", status, paidAt: null }), { status: 200 });
    }
    return new Response(JSON.stringify({ errorCode: "NOT_FOUND", message: "não existe" }), { status: 404 });
  };
  return { calls, fetchFn };
}

test("LX Pay: cobrança vai em centavos, com Basic Auth, e devolve o QR code", async () => {
  const { calls, fetchFn } = mockLx();
  const handler = createChargeHandler({ env: LX_ENV, fetch: fetchFn, cache: new Map() });
  const res = mockRes();
  await handler(
    mockReq({ body: { amount: 25.8, identifier: "central-acai-123", client: CLIENT, products: PRODUCTS } }),
    res,
  );

  assert.equal(res.statusCode, 201);
  assert.equal(res.body.transactionId, "0192f8c1-2b3a-7f10-9c4d-a1b2c3d4e5f6");
  assert.equal(res.body.status, "PENDING");
  assert.equal(res.body.pix.code, "00020126lx-copia-e-cola");
  assert.equal(res.body.pix.image, "data:image/png;base64,AAAA");
  assert.equal(res.body.pix.expiresAt, "2026-12-27T16:00:00.000Z");

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://api.lxpayoficial.online/api/v1/transactions");
  assert.equal(
    calls[0].init.headers.authorization,
    "Basic " + Buffer.from("pk_live_teste:sk_live_teste").toString("base64"),
  );
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.amount, 2580);
  assert.equal(sent.method, "pix");
  assert.equal(sent.idempotencyKey, "central-acai-123");
  assert.equal(sent.customer.document, "12345678909");
  assert.equal(sent.customer.phone, "+5511999990000");
});

test("LX Pay: recusa da LX Pay volta com o motivo", async () => {
  const fetchFn = async () =>
    new Response(JSON.stringify({ errorCode: "INVALID_SECRET_KEY", message: "A secreta não confere com a pública" }), { status: 401 });
  const handler = createChargeHandler({ env: LX_ENV, fetch: fetchFn, cache: new Map() });
  const res = mockRes();
  await handler(mockReq({ body: { client: CLIENT, products: PRODUCTS } }), res);
  assert.equal(res.statusCode, 502);
  assert.equal(res.body.error.gatewayCode, "INVALID_SECRET_KEY");
  assert.equal(res.body.error.gatewayMessage, "A secreta não confere com a pública");
});

test("LX Pay: status paid vira COMPLETED e failed vira FAILED", async () => {
  for (const [lxStatus, expected] of [["paid", "COMPLETED"], ["pending", "PENDING"], ["failed", "FAILED"], ["refunded", "REFUNDED"]]) {
    const { calls, fetchFn } = mockLx(lxStatus);
    const handler = createStatusHandler({ env: LX_ENV, fetch: fetchFn, cache: new Map() });
    const res = mockRes();
    const id = "0192f8c1-2b3a-7f10-9c4d-a1b2c3d4e5f6";
    await handler(mockReq({ method: "GET", url: "/api/pix/status?id=" + id, query: { id } }), res);
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.status, expected);
    assert.equal(calls[0].url, "https://api.lxpayoficial.online/api/v1/transactions/" + id);
  }
});

test("LX Pay: webhook exige assinatura válida", async () => {
  const { fetchFn } = mockLx("paid");
  const handler = createWebhookHandler({ env: LX_ENV, fetch: fetchFn, cache: new Map() });
  const body = JSON.stringify({
    event: "payment_completed",
    data: { transactionId: "0192f8c1-2b3a-7f10-9c4d-a1b2c3d4e5f6", status: "completed" },
  });
  const timestamp = "2026-12-27T15:02:11.000Z";
  const signature = createHmac("sha256", "whsec_teste")
    .update(`${Math.floor(Date.parse(timestamp) / 1000)}.${body}`)
    .digest("hex");
  const make = (sig) => ({
    method: "POST",
    url: "/api/pix/webhook",
    headers: { "x-webhook-timestamp": timestamp, "x-webhook-signature": sig },
    body,
  });

  const bad = mockRes();
  await handler(make("0".repeat(64)), bad);
  assert.equal(bad.statusCode, 401);

  const good = mockRes();
  await handler(make(signature), good);
  assert.equal(good.statusCode, 200);
  assert.equal(good.body.status, "COMPLETED");
});


test("LX Pay: rota Vercel preserva espaços do corpo assinado", async () => {
  const { POST } = await import("../api/pix/webhook.js");
  const previous = { ...process.env };
  const originalFetch = globalThis.fetch;
  try {
    Object.assign(process.env, LX_ENV);
    globalThis.fetch = mockLx("paid").fetchFn;
    const body = '{ "event": "transaction.paid", "data": { "transactionId": "tx-route" } }';
    const timestamp = "2026-12-27T15:02:11.000Z";
    const signature = createHmac("sha256", LX_ENV.LXPAY_WEBHOOK_SECRET)
      .update(`${Math.floor(Date.parse(timestamp) / 1000)}.${body}`).digest("hex");
    const response = await POST(new Request("https://centralacai.vercel.app/api/pix/webhook", {
      method: "POST", headers: { "content-type": "application/json",
        "x-webhook-timestamp": timestamp, "x-webhook-signature": signature }, body,
    }));
    assert.equal(response.status, 200);
    assert.equal((await response.json()).status, "COMPLETED");
  } finally {
    globalThis.fetch = originalFetch;
    for (const key of Object.keys(LX_ENV)) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
});


test("LX Pay: pedido sem e-mail gera Pix sem inventar e-mail do cliente", async () => {
  const { calls, fetchFn } = mockLx();
  const handler = createChargeHandler({ env: LX_ENV, fetch: fetchFn, cache: new Map() });
  const { email, ...client } = CLIENT;
  const res = mockRes();
  await handler(mockReq({ body: { client, products: PRODUCTS } }), res);
  assert.equal(res.statusCode, 201);
  assert.equal(Object.hasOwn(JSON.parse(calls[0].init.body).customer, "email"), false);
});
