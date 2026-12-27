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

## Testes

```bash
npm test
```

Testes locais das funções da Vercel com a LX Pay e a Sigilo Pay simuladas (mock) — sem
rede real e sem chaves reais.
