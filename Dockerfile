# Dockerfile para serviço WhatsApp Baileys (Node.js)
# Deploy em Railway.app ou qualquer container runtime
FROM node:20-slim

# Instalar dependências de sistema (git + python3 para compilar deps nativas)
RUN apt-get update && apt-get install -y \
    git \
    python3 \
    make \
    g++ \
    && rm -rf /var/lib/apt/lists/*

# Diretório de trabalho
WORKDIR /app

# Copiar package.json primeiro (cache de layers)
COPY package.json ./

# Instalar dependências (production only)
RUN npm install --omit=dev && npm cache clean --force

# Copiar código fonte
COPY index.js ./

# Criar diretório de autenticação (será montado como volume persistente)
RUN mkdir -p /app/.baileys_auth

# Porta (Railway atribui via $PORT; default 3001)
ENV WHATSAPP_SERVICE_PORT=3001
EXPOSE 3001

# Healthcheck interno
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "require('http').get('http://localhost:' + (process.env.WHATSAPP_SERVICE_PORT || 3001) + '/health', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"

# Comando de arranque
CMD ["node", "index.js"]
