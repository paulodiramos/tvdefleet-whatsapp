# Dockerfile para serviço WhatsApp Baileys (Node.js)
# Deploy em Railway.app ou qualquer container runtime
FROM node:20-slim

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

# Expor porta (Railway/Render atribuem via $PORT; default 3001)
ENV WHATSAPP_SERVICE_PORT=3001
EXPOSE 3001

# Healthcheck interno
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
    CMD node -e "require('http').get('http://localhost:' + (process.env.WHATSAPP_SERVICE_PORT || 3001) + '/health', r => process.exit(r.statusCode === 200 ? 0 : 1)).on('error', () => process.exit(1))"

# Comando de arranque
CMD ["node", "index.js"]
