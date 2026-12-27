// Testes do site (index.html): parâmetros de campanha lidos para a UTMify e
// identificação do pedido na consulta de status.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import vm from "node:vm";

const html = readFileSync(new URL("../index.html", import.meta.url), "utf8");

function extract(startMarker, endMarker) {
  const start = html.indexOf(startMarker);
  const end = html.indexOf(endMarker, start);
  assert.ok(start >= 0 && end > start, `trecho não encontrado: ${startMarker}`);
  return html.slice(start, end);
}

test("parâmetros de campanha: lê os UTMs guardados pela UTMify e ignora os expirados", () => {
  const code = extract("function trackingParams(){", "function pixPayload(){");
  const storage = {
    utm_source: "FB",
    utm_campaign: "CAMPANHA_1",
    utm_term: "antigo",
    utm_term_exp: "2020-01-01T00:00:00.000Z",
    src: "fb-src",
  };
  const context = {
    URLSearchParams,
    Date,
    window: { location: { search: "?sck=fb-sck&utm_medium=CONJUNTO_1" } },
    localStorage: { getItem: (key) => (Object.hasOwn(storage, key) ? storage[key] : null) },
  };
  vm.createContext(context);
  vm.runInContext(code, context);
  const tracking = context.trackingParams();
  assert.deepEqual(
    { ...tracking },
    {
      src: "fb-src",
      sck: "fb-sck",
      utm_source: "FB",
      utm_campaign: "CAMPANHA_1",
      utm_medium: "CONJUNTO_1",
      utm_content: null,
      utm_term: null,
    },
  );
});

test("consulta de status leva o token do pedido quando existe", () => {
  const code = extract("function pixStatusUrl(", "function checkPixStatus(){");
  const context = { PIX_API_URL: "https://example.test/api", encodeURIComponent };
  vm.createContext(context);
  vm.runInContext(code, context);
  assert.equal(
    context.pixStatusUrl("tx-1", "abc.def"),
    "https://example.test/api/pix/status?id=tx-1&order=abc.def",
  );
  assert.equal(
    context.pixStatusUrl("tx-1", null),
    "https://example.test/api/pix/status?id=tx-1",
  );
});

test("geração do Pix envia os parâmetros de campanha para o servidor", () => {
  const code = extract("function pixPayload(){", "function setPixStatus(");
  const context = {
    cartTotal: () => 9.9,
    cart: [{ pid: "acai", name: "Açaí", qty: 1, unit: 9.9 }],
    pixIdentifier: "central-acai-1",
    trackingParams: () => ({ utm_source: "FB", src: null }),
    docDigits: () => "12345678909",
    $: (id) => ({ value: id === "custName" ? "Cliente Teste" : "(91) 99999-0000" }),
  };
  vm.createContext(context);
  vm.runInContext(code, context);
  const payload = context.pixPayload();
  assert.deepEqual({ ...payload.tracking }, { utm_source: "FB", src: null });
  assert.equal(payload.identifier, "central-acai-1");
  assert.equal(payload.amount, 9.9);
});
