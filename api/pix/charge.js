// POST /api/pix/charge — cria a cobrança Pix (Vercel Serverless Function).
// A lógica fica em api/_lib/pix.js; as chaves vêm das Environment
// Variables da Vercel, nunca deste repositório.
import { createChargeHandler } from "../_lib/pix.js";

export default createChargeHandler();
