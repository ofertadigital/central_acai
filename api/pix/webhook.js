// Aviso de pagamento: preserve o corpo cru para verificar a assinatura LX Pay.
import { createWebhookHandler } from "../_lib/pix.js";

export async function POST(request) {
  // O handler compartilhado mantém a validação de assinatura/token e tamanho.
  const req = {
    method: "POST",
    url: request.url,
    headers: Object.fromEntries(request.headers),
    async *[Symbol.asyncIterator]() {
      if (!request.body) return;
      const reader = request.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          yield Buffer.from(value);
        }
      } finally {
        await reader.cancel();
        reader.releaseLock();
      }
    },
  };
  const headers = new Headers();
  let status = 200;
  let response;
  const res = {
    setHeader(name, value) { headers.set(name, value); },
    status(code) { status = code; return this; },
    json(body) { response = new Response(JSON.stringify(body), { status, headers }); return this; },
    end() { response = new Response(null, { status, headers }); return this; },
  };
  await createWebhookHandler()(req, res);
  return response;
}
