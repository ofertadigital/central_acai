# Central do Açaí

Site de delivery da Central do Açaí e servidor do Pix (LX Pay), tudo neste
repositório:

- **Site** — `index.html` na raiz, publicado via GitHub Pages em
  https://ofertadigital.github.io/central_acai/
- **Servidor do Pix** — funções em `api/pix/` (`charge`, `status`, `webhook`,
  lógica compartilhada em `api/_lib/pix.js`), executadas pela **Vercel** a
  partir deste repositório. GitHub Pages não roda código de servidor nem
  guarda segredos, por isso o servidor roda na Vercel e o site chama
  `POST /api/pix/charge` e `GET /api/pix/status` lá.
- `pix-server/` guarda a versão anterior do mesmo servidor como Cloudflare
  Worker, só como referência.

## Variáveis de ambiente do servidor Pix (Vercel)

As chaves vão **só** nas Environment Variables da Vercel
(Settings → Environment Variables), nunca neste repositório nem no site:

- `LXPAY_PUBLIC_KEY` — chave pública de vendas da LX Pay (`pk_live_...`)
- `LXPAY_SECRET_KEY` — chave secreta de vendas da LX Pay (`sk_live_...`)
- `LXPAY_WEBHOOK_SECRET` — (opcional) secret do webhook da LX Pay (`whsec_...`);
  cadastre o webhook apontando para `/api/pix/webhook`

Com as duas chaves da LX Pay cadastradas, o Pix é gerado pela LX Pay. Sem
elas, o servidor continua usando a Sigilo Pay (variáveis abaixo), para a
troca não derrubar o pagamento.

- `SIGILOPAY_PUBLIC_KEY` — chave pública da Sigilo Pay
- `SIGILOPAY_SECRET_KEY` — chave secreta da Sigilo Pay
- `SIGILOPAY_WEBHOOK_TOKEN` — token do webhook do painel Sigilo Pay
- `ALLOWED_ORIGIN` — origem do site no CORS (padrão
  `https://ofertadigital.github.io`)
- `PUBLIC_BASE_URL` — URL pública do projeto na Vercel
  (ex.: `https://central-acai.vercel.app`), usada no `callbackUrl` do webhook

## UTMify (envio de vendas)

O site carrega o pixel e o script de UTMs da UTMify. O servidor também envia
cada pedido para a UTMify pela API de vendas: ao gerar o Pix vai um pedido
`waiting_payment` e, quando o pagamento é confirmado, o mesmo pedido é
atualizado para `paid` (inclusive pelo aviso de pagamento da LX Pay, com o
site fechado). Os parâmetros de campanha (`utm_source`, `utm_campaign`,
`utm_medium`, `utm_content`, `utm_term`, `src`, `sck`) são lidos do que o
script da UTMify guardou no navegador.

- `UTMIFY_API_TOKEN` — token da UTMify (Integrações → Webhooks →
  Credenciais de API). Sem ele, nada é enviado à UTMify.
- `UTMIFY_API_BASE` — (opcional) padrão `https://api.utmify.com.br`
- `UTMIFY_PLATFORM` — (opcional) nome da plataforma no painel UTMify
  (padrão `CentralDoAcai`)
- `UTMIFY_ORDER_SECRET` — (opcional) chave para assinar os dados do pedido;
  se faltar, é usada a chave secreta do provedor de pagamento

## Testes

```bash
npm test
```

Testes locais das funções da Vercel com a LX Pay e a Sigilo Pay simuladas (mock) — sem
rede real e sem chaves reais.
