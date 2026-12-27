// GET /api/pix/status?id=... — consulta o status do Pix (cache de 5s).
// A lógica fica em api/_lib/pix.js; as chaves vêm das Environment
// Variables da Vercel, nunca deste repositório.
import { createStatusHandler } from "../_lib/pix.js";

export default createStatusHandler();
