# 📲 Deploy do serviço WhatsApp (Baileys) no Railway.app

Guia passo-a-passo para correr o microserviço Node.js de WhatsApp numa
plataforma cloud (Railway), conectando-o à aplicação TVDEFleet em produção.

---

## 🎯 Porque é que isto é necessário?

O deploy nativo da Emergent **só corre** backend (FastAPI), frontend (React) e
MongoDB. O serviço Node.js que fala com o WhatsApp Web (biblioteca Baileys)
precisa de ser hospedado **à parte**. Este guia usa o Railway.app porque é
gratuito para o nosso volume e oferece volumes persistentes (para manter a
sessão QR ativa entre redeploys).

```
 ┌─────────────────────────┐           ┌──────────────────────────┐
 │  tvdefleet.com          │           │  Railway.app             │
 │  (Emergent Deploy)      │  HTTPS    │                          │
 │  FastAPI + React + Mongo│──────────►│  Node.js + Baileys  :3001│──► WhatsApp Web
 └─────────────────────────┘           └──────────────────────────┘
```

---

## 🛠️ Pré-requisitos

- Conta GitHub ou email (grátis)
- Cartão de crédito (Railway pede para validação, não cobra enquanto estiveres
  dentro dos $5/mês grátis)

---

## Passo 1 — Criar conta em Railway

1. Abre https://railway.app
2. Clica **Start a New Project** → **Login with GitHub** (ou email)
3. Valida o cartão em **Account → Billing** (não é cobrado nos primeiros $5/mês)

---

## Passo 2 — Criar o projeto e fazer upload

Há duas formas. A mais fácil é via **GitHub**:

### Opção A — Via GitHub (recomendada)

1. Cria um repositório GitHub novo e privado (ex: `tvdefleet-whatsapp`)
2. Faz upload de **todos** os ficheiros da pasta `/app/backend/whatsapp_service/`
   **exceto** `.baileys_auth/`, `.wwebjs_auth/` e `node_modules/`:
   - `index.js`
   - `package.json`
   - `Dockerfile`
   - `railway.json`
   - `.dockerignore`
   - `README-RAILWAY.md` (opcional)
3. No Railway, clica **New Project** → **Deploy from GitHub Repo** → escolhe o
   repositório.
4. O Railway vai detetar o `Dockerfile` e fazer build automático.

### Opção B — Via ZIP (sem GitHub)

1. Pede ao agente o ficheiro `/app/whatsapp-service.zip` (gerado
   automaticamente — ver secção ZIP abaixo).
2. Railway CLI:
   ```bash
   npm i -g @railway/cli
   railway login
   railway init
   railway link
   railway up
   ```

---

## Passo 3 — Adicionar Volume Persistente (⚠️ CRÍTICO)

Sem isto, perdes a sessão QR a cada redeploy.

1. No projeto Railway, clica no serviço `tvdefleet-whatsapp`
2. Separador **Settings** → secção **Volumes**
3. Clica **New Volume**:
   - **Mount Path:** `/app/.baileys_auth`
   - **Size:** 1 GB (suficiente)
4. Guarda. O Railway reinicia o serviço automaticamente.

---

## Passo 4 — Copiar o URL público

1. No serviço Railway, separador **Settings** → secção **Networking**
2. Clica **Generate Domain**
3. Copia o URL gerado, exemplo:
   ```
   https://tvdefleet-whatsapp-production.up.railway.app
   ```

---

## Passo 5 — Configurar a TVDEFleet em Produção

Edita o ficheiro `/app/backend/.env.production` e preenche:

```env
WHATSAPP_SERVICE_URL=https://tvdefleet-whatsapp-production.up.railway.app
```

**Nota:** usa exatamente o URL que copiaste, **sem** barra final `/`.

Depois faz **redeploy** da app TVDEFleet no Emergent (botão **Deploy**).

---

## Passo 6 — Testar

1. Abre https://tvdefleet.com e inicia sessão como parceiro
2. Vai a **Configurações → WhatsApp Web**
3. Clica **Conectar WhatsApp** → deverá aparecer um QR code
4. Escaneia com o telemóvel (WhatsApp → ⋮ → **Aparelhos conectados**)
5. Se conectar → 🎉 pronto!

---

## 🔎 Ver logs em tempo real

No Railway: serviço → separador **Deployments** → **View Logs**

Procuras por linhas como:
```
WhatsApp Service v2 (Baileys) running on port 3001
[<parceiro_id>] QR Code gerado
[<parceiro_id>] Conectado! Utilizador: Xxx
```

---

## 💰 Custos estimados

| Recurso                        | Consumo esperado | Custo mensal |
|--------------------------------|-------------------|---------------|
| Railway Hobby plan             | Sempre ativo      | $5 grátis     |
| Serviço Node.js (512MB RAM)   | ~$3-4             | incluído       |
| Volume persistente (1GB)       | ~$0.25            | incluído       |

👉 Na prática: **0€/mês** se não tiveres outros serviços no Railway.

---

## 🆘 Problemas comuns

### Erro "Connection Refused" em produção

- Verifica que `WHATSAPP_SERVICE_URL` no `.env.production` está preenchido
  **e sem `/` final**
- Testa manualmente:
  ```bash
  curl https://teu-dominio.railway.app/health
  ```
  Deve devolver `{"status":"online"...}`

### QR code não aparece

- Volume persistente não foi configurado → sessão antiga corrupta.
- No Railway, apaga o volume e cria novo.
- Depois em TVDEFleet → **WhatsApp** → **Limpar Sessão** e tenta de novo.

### Serviço para de responder após horas

- Railway pode "adormecer" em plano gratuito. Sobe para plano Hobby ($5/mês)
  ou adiciona um cron externo (ex: cron-job.org) que faz `GET /health` a cada
  5 minutos.

### Cliente desligou o WhatsApp no telefone

- Abre **Configurações → WhatsApp Web** em TVDEFleet
- Clica **Limpar Sessão** → **Conectar WhatsApp** → escaneia novo QR

---

## 📧 Suporte

Se precisares de ajuda adicional: contacta o suporte TVDEFleet com o link
da página e logs do Railway.
