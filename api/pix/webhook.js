// POST /api/pix/webhook — aviso de pagamento da Sigilo Pay.
// A lógica fica em api/_lib/pix.js; o token vem das Environment
// Variables da Vercel, nunca deste repositório.
import { createWebhookHandler } from "../_lib/pix.js";

export default createWebhookHandler();
