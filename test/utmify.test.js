// Testes locais do envio de vendas para a UTMify, com LX Pay e UTMify simuladas.
// Sem rede real e sem chaves reais: fetch e env são substituídos.
import test from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import {
  createChargeHandler,
  createStatusHandler,
  createWebhookHandler,
} from "../api/_lib/pix.js";

const TX_ID = "0192f8c1-2b3a-7f10-9c4d-a1b2c3d4e5f6";
const NOW = Date.parse("2026-12-27T18:30:00Z");
const PAID_AT = "2026-12-27T18:35:10.000Z";

const ENV = {
  LXPAY_PUBLIC_KEY: "pk_live_teste",
  LXPAY_SECRET_KEY: "sk_live_teste",
  LXPAY_WEBHOOK_SECRET: "whsec_teste",
  UTMIFY_API_TOKEN: "utmify-token-de-teste",
  ALLOWED_ORIGIN: "https://centralacai.vercel.app",
};

const CLIENT = {
  name: "Cliente Teste",
  phone: "(91) 99999-0000",
  document: "123.456.789-09",
};
const PRODUCTS = [
  { id: "acai-especial", name: "Açaí Especial com Nutella", quantity: 2, price: 9.9 },
]; // total: 19,80
const TRACKING = {
  src: "fb-src",
  sck: "fb-sck",
  utm_source: "FB",
  utm_campaign: "CAMPANHA_1",
  utm_medium: "CONJUNTO_1",
  utm_content: "ANUNCIO_1",
  utm_term: "Feed",
};

function mockWorld({ lxStatus = "pending", utmifyResponse } = {}) {
  const lxCharges = [];
  const lxLookups = [];
  const utmifyCalls = [];
  let storedMetadata = null;
  let currentStatus = lxStatus;

  const fetchFn = async (url, init) => {
    if (url.endsWith("/api-credentials/orders")) {
      utmifyCalls.push({ url, init });
      if (utmifyResponse) return utmifyResponse();
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (init.method === "POST" && url.endsWith("/api/v1/transactions")) {
      lxCharges.push({ url, init });
      const body = JSON.parse(init.body);
      storedMetadata = body.metadata ?? null;
      return new Response(
        JSON.stringify({
          id: TX_ID,
          amount: body.amount,
          status: "pending",
          pixQrCode: "data:image/png;base64,AAAA",
          pixCopyPaste: "00020126lx-copia-e-cola",
          pixExpiresAt: "2026-12-27T19:00:00.000Z",
        }),
        { status: 201, headers: { "content-type": "application/json" } },
      );
    }
    if (init.method === "GET" && url.includes("/api/v1/transactions/")) {
      lxLookups.push({ url, init });
      return new Response(
        JSON.stringify({
          id: TX_ID,
          status: currentStatus,
          paidAt: currentStatus === "paid" ? PAID_AT : null,
          metadata: storedMetadata,
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }
    return new Response(JSON.stringify({ error: "not found" }), { status: 404 });
  };

  return {
    fetchFn,
    lxCharges,
    lxLookups,
    utmifyCalls,
    setStatus(status) {
      currentStatus = status;
    },
    clearStoredMetadata() {
      storedMetadata = null;
    },
  };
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

function chargeBody(extra = {}) {
  return {
    amount: 19.8,
    identifier: "central-acai-1",
    client: CLIENT,
    products: PRODUCTS,
    tracking: TRACKING,
    ...extra,
  };
}

test("UTMify: gerar Pix envia o pedido como waiting_payment com UTMs e centavos", async () => {
  const world = mockWorld();
  const handler = createChargeHandler({
    env: ENV,
    fetch: world.fetchFn,
    cache: new Map(),
    utmifySent: new Map(),
    now: () => NOW,
  });
  const res = mockRes();
  await handler(mockReq({ body: chargeBody() }), res);

  assert.equal(res.statusCode, 201);
  assert.equal(typeof res.body.orderToken, "string");
  assert.equal(res.body.pix.code, "00020126lx-copia-e-cola");

  assert.equal(world.utmifyCalls.length, 1);
  const call = world.utmifyCalls[0];
  assert.equal(call.url, "https://api.utmify.com.br/api-credentials/orders");
  assert.equal(call.init.method, "POST");
  assert.equal(call.init.headers["x-api-token"], ENV.UTMIFY_API_TOKEN);
  const sent = JSON.parse(call.init.body);
  assert.equal(sent.orderId, "central-acai-1");
  assert.equal(sent.platform, "CentralDoAcai");
  assert.equal(sent.paymentMethod, "pix");
  assert.equal(sent.status, "waiting_payment");
  assert.equal(sent.createdAt, "2026-12-27 18:30:00");
  assert.equal(sent.approvedDate, null);
  assert.equal(sent.refundedAt, null);
  assert.equal(sent.customer.name, "Cliente Teste");
  assert.equal(sent.customer.email, "");
  assert.equal(sent.customer.phone, "91999990000");
  assert.equal(sent.customer.document, "12345678909");
  assert.equal(sent.customer.country, "BR");
  assert.equal(sent.products.length, 1);
  assert.equal(sent.products[0].id, "acai-especial");
  assert.equal(sent.products[0].name, "Açaí Especial com Nutella");
  assert.equal(sent.products[0].quantity, 2);
  assert.equal(sent.products[0].priceInCents, 990);
  assert.deepEqual(sent.trackingParameters, {
    src: "fb-src",
    sck: "fb-sck",
    utm_source: "FB",
    utm_campaign: "CAMPANHA_1",
    utm_medium: "CONJUNTO_1",
    utm_content: "ANUNCIO_1",
    utm_term: "Feed",
  });
  assert.equal(sent.commission.totalPriceInCents, 1980);
  assert.equal(sent.commission.gatewayFeeInCents, 0);
  assert.equal(sent.commission.userCommissionInCents, 1980);
  assert.equal(sent.commission.currency, "BRL");
  assert.equal(sent.isTest, false);

  // O retrato assinado do pedido vai junto da cobrança na LX Pay, para a
  // confirmação de pagamento funcionar mesmo com o site fechado.
  const lxBody = JSON.parse(world.lxCharges[0].init.body);
  assert.equal(typeof lxBody.metadata.utmifyOrder, "string");
});

test("UTMify: pagamento confirmado atualiza o mesmo pedido para paid e não reenvia em seguida", async () => {
  const world = mockWorld();
  const charge = createChargeHandler({
    env: ENV,
    fetch: world.fetchFn,
    cache: new Map(),
    utmifySent: new Map(),
    now: () => NOW,
  });
  const chargeRes = mockRes();
  await charge(mockReq({ body: chargeBody() }), chargeRes);

  world.setStatus("paid");
  const status = createStatusHandler({
    env: ENV,
    fetch: world.fetchFn,
    cache: new Map(),
    utmifySent: new Map(),
  });
  const makeStatus = () =>
    mockReq({ method: "GET", url: "/api/pix/status?id=" + TX_ID, query: { id: TX_ID } });

  const res = mockRes();
  await status(makeStatus(), res);
  assert.equal(res.statusCode, 200);
  assert.equal(res.body.status, "COMPLETED");
  assert.equal(res.body.metadata, undefined, "dados internos não vão para o navegador");
  assert.equal(res.body.orderToken, undefined);

  assert.equal(world.utmifyCalls.length, 2);
  const waiting = JSON.parse(world.utmifyCalls[0].init.body);
  const paid = JSON.parse(world.utmifyCalls[1].init.body);
  assert.equal(paid.orderId, waiting.orderId);
  assert.equal(paid.createdAt, waiting.createdAt, "createdAt deve ser o mesmo em toda atualização");
  assert.equal(paid.status, "paid");
  assert.equal(paid.approvedDate, "2026-12-27 18:35:10");
  assert.equal(paid.refundedAt, null);
  assert.equal(paid.commission.totalPriceInCents, 1980);
  assert.deepEqual(paid.trackingParameters, waiting.trackingParameters);

  // Nova consulta logo em seguida não reenvia o mesmo pedido pago.
  const again = mockRes();
  await status(makeStatus(), again);
  assert.equal(world.utmifyCalls.length, 2);
});

test("UTMify: consulta de status usa o token assinado do pedido quando a cobrança não traz os dados", async () => {
  const world = mockWorld();
  const charge = createChargeHandler({
    env: ENV,
    fetch: world.fetchFn,
    cache: new Map(),
    utmifySent: new Map(),
    now: () => NOW,
  });
  const chargeRes = mockRes();
  await charge(mockReq({ body: chargeBody() }), chargeRes);
  const orderToken = chargeRes.body.orderToken;
  assert.equal(typeof orderToken, "string");

  // Simula provedor que não devolve o metadata na consulta.
  world.clearStoredMetadata();
  world.setStatus("paid");
  const status = createStatusHandler({
    env: ENV,
    fetch: world.fetchFn,
    cache: new Map(),
    utmifySent: new Map(),
  });

  // Token adulterado não é aceito.
  const tampered = mockRes();
  await status(
    mockReq({
      method: "GET",
      url: "/api/pix/status?id=" + TX_ID + "&order=" + encodeURIComponent(orderToken.slice(0, -2) + "xx"),
      query: { id: TX_ID, order: orderToken.slice(0, -2) + "xx" },
    }),
    tampered,
  );
  assert.equal(tampered.statusCode, 200);
  assert.equal(world.utmifyCalls.length, 1, "token adulterado não gera envio de pagamento");

  // Token válido do próprio pedido atualiza para paid.
  const ok = mockRes();
  await status(
    mockReq({
      method: "GET",
      url: "/api/pix/status?id=" + TX_ID + "&order=" + encodeURIComponent(orderToken),
      query: { id: TX_ID, order: orderToken },
    }),
    ok,
  );
  assert.equal(ok.statusCode, 200);
  assert.equal(world.utmifyCalls.length, 2);
  const paid = JSON.parse(world.utmifyCalls[1].init.body);
  assert.equal(paid.status, "paid");
  assert.equal(paid.orderId, "central-acai-1");
});

test("UTMify: falha da UTMify não impede a geração do Pix", async () => {
  const world = mockWorld({
    utmifyResponse: () => new Response("erro interno", { status: 500 }),
  });
  const originalError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(" "));
  try {
    const handler = createChargeHandler({
      env: ENV,
      fetch: world.fetchFn,
      cache: new Map(),
      utmifySent: new Map(),
      now: () => NOW,
    });
    const res = mockRes();
    await handler(mockReq({ body: chargeBody() }), res);
    assert.equal(res.statusCode, 201);
    assert.equal(res.body.pix.code, "00020126lx-copia-e-cola");
    assert.equal(world.utmifyCalls.length, 1);
    assert.ok(logged.some((line) => line.includes("utmify_error") && line.includes("500")));
    assert.ok(!logged.some((line) => line.includes(ENV.UTMIFY_API_TOKEN)), "token nunca vai para o log");
  } finally {
    console.error = originalError;
  }
});

test("UTMify: sem token configurado nada é enviado e a resposta não muda", async () => {
  const world = mockWorld();
  const { UTMIFY_API_TOKEN, ...envWithoutToken } = ENV;
  const handler = createChargeHandler({
    env: envWithoutToken,
    fetch: world.fetchFn,
    cache: new Map(),
    utmifySent: new Map(),
    now: () => NOW,
  });
  const res = mockRes();
  await handler(mockReq({ body: chargeBody() }), res);
  assert.equal(res.statusCode, 201);
  assert.equal(world.utmifyCalls.length, 0);
  assert.equal(res.body.orderToken, undefined);
  const lxBody = JSON.parse(world.lxCharges[0].init.body);
  assert.equal(lxBody.metadata, undefined);
});

test("UTMify: aviso de pagamento da LX Pay atualiza o pedido para paid", async () => {
  const world = mockWorld();
  const charge = createChargeHandler({
    env: ENV,
    fetch: world.fetchFn,
    cache: new Map(),
    utmifySent: new Map(),
    now: () => NOW,
  });
  await charge(mockReq({ body: chargeBody() }), mockRes());

  world.setStatus("paid");
  const webhook = createWebhookHandler({
    env: ENV,
    fetch: world.fetchFn,
    cache: new Map(),
    utmifySent: new Map(),
  });
  const body = JSON.stringify({
    event: "payment_completed",
    timestamp: PAID_AT,
    data: { transactionId: TX_ID, status: "completed" },
  });
  const timestamp = "2026-12-27T18:35:11.000Z";
  const signature = createHmac("sha256", ENV.LXPAY_WEBHOOK_SECRET)
    .update(`${Math.floor(Date.parse(timestamp) / 1000)}.${body}`)
    .digest("hex");
  const res = mockRes();
  await webhook(
    {
      method: "POST",
      url: "/api/pix/webhook",
      headers: { "x-webhook-timestamp": timestamp, "x-webhook-signature": signature },
      body,
    },
    res,
  );
  assert.equal(res.statusCode, 200);
  assert.equal(world.utmifyCalls.length, 2);
  const paid = JSON.parse(world.utmifyCalls[1].init.body);
  assert.equal(paid.status, "paid");
  assert.equal(paid.orderId, "central-acai-1");
  assert.equal(paid.approvedDate, "2026-12-27 18:35:10");
});
