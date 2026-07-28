# Spike — Hostinger API

> **Status: PARCIAL.** As descobertas abaixo foram obtidas **sem um token válido**.
> A fase que exige token (formato das respostas, campos de criação de VPS) está
> pendente — ver [§5](#5-pendente-exige-token-válido).
> **Última atualização:** 2026-07-28 · Runner: `installer/scripts/spike-hostinger.js`

Item aberto #1 do [RUNBOOK §3](RUNBOOK.md). Os paths e nomes de campo em
`src/hostinger/{client,provision,wait}.js` e em `test/helpers/mock-hostinger.js`
foram escritos **antes** de alguém ter um token real — o próprio mock declara isso:

> `Not a faithful copy of the real API surface — only the shapes our tools depend on.`

Este documento registra o que a API real respondeu.

## 1. Como reproduzir

```bash
cd installer
export HOSTINGER_API_TOKEN='<hPanel → API>'
node scripts/spike-hostinger.js                      # só GET, não cria nada
node scripts/spike-hostinger.js --out evidence.json  # evidência bruta
```

O runner é **read-only por padrão**. A criação real de VPS exige duas autorizações
independentes (`--create` **e** `HOSTINGER_SPIKE_ALLOW_CREATE=yes`) porque provisiona
uma máquina cobrada na conta do operador, e a destruição é manual.

O token é lido do ambiente e redigido de toda saída. A evidência bruta contém
identificadores da conta (ids de VPS, IPv4) e **não deve entrar neste repositório,
que é público** — por isso este documento carrega apenas formatos, nunca valores.

## 2. A API roteia antes de autenticar

Descoberta que destrava o resto do spike sem credencial: um path inexistente devolve
**404**, enquanto um path existente devolve **401**. Isso dá um oráculo de existência
de endpoint utilizável com qualquer token inválido.

| Endpoint | Resposta | Existe? | Relevância |
|---|---|---|---|
| `/api/vps/v1/virtual-machines` | 401 | ✅ | Path para onde `provision.js` faz POST e `wait.js` faz GET — **confirmado** |
| `/api/vps/v1/data-centers` | 401 | ✅ | Valores válidos de `data_center` (código assume `'eu'`) |
| `/api/vps/v1/templates` | 401 | ✅ | Templates de SO — `provision.js` hoje não envia nenhum |
| `/api/vps/v1/public-keys` | 401 | ✅ | Registro de chaves SSH — relevante para RUNBOOK §3(b) |
| `/api/vps/v1/plans` | **404** | ❌ | **Não existe.** Ver [§4.2](#42-plan-kvm1-não-tem-endpoint-de-catálogo) |
| `/api/billing/v1/catalog` | 401 | ✅ | Provável casa dos identificadores de plano |
| `/api/billing/v1/subscriptions` | 401 | ✅ | Assinatura prévia à criação de VPS (mapeia a 402 / `NO_BALANCE`) |

O path central do Subsystem A — `/api/vps/v1/virtual-machines` — **está correto**.

## 3. Rate limit

Todo endpoint roteado devolve:

```
x-ratelimit-limit: 90
x-ratelimit-remaining: <decrementa a cada request>
```

**90 requisições por janela.** A duração da janela não é declarada em header e
permanece desconhecida — é a primeira coisa a medir quando houver token.

## 4. Defeitos encontrados

### 4.1 `429` não é tratado, e vira um diagnóstico errado

`client.js` mapeia `401/403 → BAD_TOKEN` e `402 → NO_BALANCE`. **Qualquer outro
status cai no caminho de sucesso:**

```js
return { ok: true, status: res.status, data: data };   // client.js:34
```

Um `429` portanto retorna `ok: true`. O `waitForVps` então lê `d.state` e `d.ipv4`
de um corpo de erro, não encontra nenhum dos dois, e **continua no loop** — gastando
o resto do orçamento de requisições — até estourar o timeout e devolver:

> `VPS not ready within 600000ms` · *"The server is taking longer than expected to boot"*

O operador é informado de que **o servidor dele está lento**, quando na verdade o
installer foi bloqueado por rate-limit. Diagnóstico incorreto, numa ferramenta cujo
público-alvo é gente não-técnica em situação de coação.

O orçamento é apertado o suficiente para isso importar:

| | |
|---|---|
| `waitForVps` — `timeoutMs` | 600000 (10 min) |
| `waitForVps` — `pollMs` | 10000 (10 s) |
| **Polls no pior caso** | **60** |
| **Orçamento observado** | **90** |

Uma única instalação lenta consome **dois terços** da janela. Um `runInstall`
retomado após falha pode facilmente ultrapassá-la.

**Correção sugerida:** mapear `429` para um código dedicado (`RATE_LIMITED`) e
respeitar `retry-after`; ou, no mínimo, tratar `status >= 400` como falha estruturada
em vez de sucesso. Também vale reduzir a frequência de poll (20–30 s) — provisionar
uma VPS leva minutos, e polls de 10 s não aceleram nada.

### 4.2 `plan: 'kvm1'` não tem endpoint de catálogo

`provision.js` envia `plan: 'kvm1'` e `data_center: 'eu'` como padrões. O endpoint
`/api/vps/v1/plans` **não existe** (404) — logo esses identificadores não foram
verificados contra nenhuma fonte. Os planos provavelmente vivem em
`/api/billing/v1/catalog`, que existe mas exige token para ser lido.

Enquanto isso não for confirmado, `provisionVps` pode estar enviando um identificador
de plano inválido — e, como o corpo de erro correspondente cairia no mesmo caminho de
sucesso descrito em §4.1, a falha se manifestaria como `'Hostinger did not return a
VPS id'`, mais uma vez sem apontar a causa real.

## 5. Pendente (exige token válido)

Nada abaixo pode ser resolvido sem credencial:

1. **Formato do objeto VPS** — `wait.js` assume `{ state: 'running', ipv4: [{ address }] }`.
   Um único `GET /api/vps/v1/virtual-machines` confirma ou refuta.
2. **Corpo de criação** — nomes reais dos campos em `POST /virtual-machines`
   (`plan`, `data_center`, `label`, `ssh_keys`). Cruzar com o
   [MCP server oficial](https://github.com/hostinger/api-mcp-server) e o recurso
   Terraform `hostinger_vps`, conforme RUNBOOK §3(2).
3. **Injeção de chave SSH** — `provision.js` envia a chave pública inline em
   `ssh_keys`. A existência de `/api/vps/v1/public-keys` sugere que a API pode exigir
   uma chave **pré-registrada por id**. Se for o caso, o Subsystem A precisa de um
   passo novo antes de `provisionVps`.
4. **Valores válidos** de `data_center` e do plano.
5. **Duração da janela de rate-limit** (§3).
6. **Uma criação real ponta a ponta** — opcional, custa dinheiro, destruição manual.

Se paths ou campos divergirem, RUNBOOK §3(3) é explícito: atualizar `client.js` e
`mock-hostinger.js` **juntos**, e rodar `node --test` de novo.

## 6. Recomendação de merge — preliminar

**NO-GO por enquanto**, mas por uma margem estreita e por um motivo específico.

O que está sólido: os 60 testes unitários passam, o path principal da API está
confirmado, e o mapeamento `401 → BAD_TOKEN` foi verificado **contra a API real**,
não contra o mock. A arquitetura de client injetável se provou — foi ela que permitiu
rodar este spike sem tocar em nenhuma linha de `src/`.

O que trava: o defeito de §4.1 não é cosmético. Ele faz o installer **mentir sobre a
causa da falha** justamente no cenário mais provável de erro em produção, e o
orçamento de 60/90 requisições torna esse cenário plausível numa instalação normal.
É uma correção pequena — algumas linhas em `client.js` mais um teste — e não deveria
mergear sem ela.

Os itens de §5 são genuinamente bloqueantes para a promessa de "auto-provision
funciona", mas não para o merge em si: o restante do Subsystem A (BYO-VPS, deploy,
HTTPS, verify) não depende deles e já está testado.

**Sugestão:** corrigir §4.1, rodar o spike com token para fechar §5, e então mergear.
A decisão é do Reviewer (Ronaldo) — este documento não a executa.
