// Testes locais das Vercel Functions do Pix com mock da Sigilo Pay.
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
