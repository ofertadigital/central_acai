// Testes locais do worker com mock da Sigilo Pay.
// Sem rede real e sem chaves reais: o fetch é substituído por um mock.
import test from "node:test";
import assert from "node:assert/strict";
import { handleRequest } from "../src/worker.js";

const ENV = {
  SIGILOPAY_PUBLIC_KEY: "publica-de-teste",
  SIGILOPAY_SECRET_KEY: "secreta-de-teste",
  SIGILOPAY_WEBHOOK_TOKEN: "token-webhook-de-teste",
  ALLOWED_ORIGIN: "https://loja.exemplo.com",
  PUBLIC_BASE_URL: "https://central-do-acai-pix.exemplo.workers.dev",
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

function chargeRequest(body, origin = ENV.ALLOWED_ORIGIN) {
  return new Request("https://worker.exemplo/pix/charge", {
    method: "POST",
    headers: { "content-type": "application/json", origin },
    body: JSON.stringify(body),
  });
}

test("cobrança criada: recalcula amount, usa chaves do env e filtra a resposta", async () => {
  const { calls, fetchFn } = mockSigilo();
  const res = await handleRequest(
    chargeRequest({ amount: 25.8, client: CLIENT, products: PRODUCTS }),
    ENV,
    { fetch: fetchFn, cache: new Map() },
  );
  assert.equal(res.status, 201);
  const body = await res.json();
  assert.equal(body.transactionId, "tx-123");
  assert.equal(body.status, "PENDING");
  assert.equal(body.pix.code, "000201pix-copia-e-cola-de-teste");
  assert.equal(body.pix.image, "https://exemplo.com/qr.png");
  assert.equal(body.client, undefined, "dados do cliente não podem voltar ao navegador");

  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, "https://app.sigilopay.com.br/api/v1/gateway/pix/receive");
  assert.equal(calls[0].init.headers["x-public-key"], "publica-de-teste");
  assert.equal(calls[0].init.headers["x-secret-key"], "secreta-de-teste");
  const sent = JSON.parse(calls[0].init.body);
  assert.equal(sent.amount, 25.8);
  assert.equal(sent.client.document, "12345678909");
  assert.equal(sent.callbackUrl, "https://central-do-acai-pix.exemplo.workers.dev/pix/webhook");
});

test("amount divergente é recusado sem chamar a Sigilo Pay", async () => {
  const { calls, fetchFn } = mockSigilo();
  const res = await handleRequest(
    chargeRequest({ amount: 1.0, client: CLIENT, products: PRODUCTS }),
    ENV,
    { fetch: fetchFn, cache: new Map() },
  );
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, "amount_mismatch");
  assert.equal(calls.length, 0);
});

test("sem CPF/CNPJ a cobrança é recusada", async () => {
  const { calls, fetchFn } = mockSigilo();
  const res = await handleRequest(
    chargeRequest({ client: { ...CLIENT, document: "" }, products: PRODUCTS }),
    ENV,
    { fetch: fetchFn, cache: new Map() },
  );
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error.code, "invalid_client_document");
  assert.equal(calls.length, 0);
});

test("origem fora do CORS é bloqueada", async () => {
  const { calls, fetchFn } = mockSigilo();
  const res = await handleRequest(
    chargeRequest({ client: CLIENT, products: PRODUCTS }, "https://site-malicioso.exemplo"),
    ENV,
    { fetch: fetchFn, cache: new Map() },
  );
  assert.equal(res.status, 403);
  assert.equal(calls.length, 0);
});

test("status consulta a Sigilo Pay e usa cache de 5s", async () => {
  const { calls, fetchFn } = mockSigilo();
  const cache = new Map();
  const make = () =>
    new Request("https://worker.exemplo/pix/status?id=tx-123", {
      headers: { origin: ENV.ALLOWED_ORIGIN },
    });
  const first = await handleRequest(make(), ENV, { fetch: fetchFn, cache });
  const second = await handleRequest(make(), ENV, { fetch: fetchFn, cache });
  assert.equal(first.status, 200);
  assert.equal((await first.json()).status, "COMPLETED");
  assert.equal(second.status, 200);
  assert.equal(calls.length, 1, "segunda consulta em 5s deve vir do cache");
});

test("webhook com token errado é recusado", async () => {
  const { calls, fetchFn } = mockSigilo();
  const res = await handleRequest(
    new Request("https://worker.exemplo/pix/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ event: "TRANSACTION_PAID", token: "errado", transaction: { id: "tx-123" } }),
    }),
    ENV,
    { fetch: fetchFn, cache: new Map() },
  );
  assert.equal(res.status, 401);
  assert.equal(calls.length, 0);
});

test("webhook com token certo reconsulta a transação e responde 200", async () => {
  const { calls, fetchFn } = mockSigilo();
  const res = await handleRequest(
    new Request("https://worker.exemplo/pix/webhook", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        event: "TRANSACTION_PAID",
        token: "token-webhook-de-teste",
        transaction: { id: "tx-123", status: "COMPLETED" },
      }),
    }),
    ENV,
    { fetch: fetchFn, cache: new Map() },
  );
  assert.equal(res.status, 200);
  assert.equal((await res.json()).status, "COMPLETED");
  assert.equal(calls.length, 1, "deve reconsultar a transação na Sigilo Pay");
  assert.match(calls[0].url, /\/gateway\/transactions\?id=tx-123/);
});

test("sem chaves configuradas responde erro genérico sem vazar detalhe", async () => {
  const { fetchFn } = mockSigilo();
  const res = await handleRequest(
    chargeRequest({ client: CLIENT, products: PRODUCTS }),
    { ALLOWED_ORIGIN: ENV.ALLOWED_ORIGIN },
    { fetch: fetchFn, cache: new Map() },
  );
  assert.equal(res.status, 500);
  assert.equal((await res.json()).error.code, "server_not_configured");
});
