/**
 * TVDEFleet WhatsApp Service v2 - Powered by Baileys
 * - SEM Chromium (WebSocket directo)
 * - Sessões persistidas em ficheiros com auto-reconnect
 * - Multi-parceiro (cada parceiro tem a sua sessão)
 */

const { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, makeCacheableSignalKeyStore, downloadMediaMessage } = require('@whiskeysockets/baileys');
const express = require('express');
const cors = require('cors');
const QRCode = require('qrcode');
const fs = require('fs');
const path = require('path');
const pino = require('pino');

const app = express();
app.use(cors());
app.use(express.json({ limit: '10mb' }));

const PORT = process.env.PORT || process.env.WHATSAPP_SERVICE_PORT || 3001;
const AUTH_BASE_PATH = path.join(__dirname, '.baileys_auth');
const logger = pino({ level: 'warn' });
// Encaminhamento de mensagens recebidas para o backend TVDEFleet (ex: https://tvdefleet.com/api/whatsapp-web/incoming)
const BACKEND_INCOMING_URL = process.env.BACKEND_INCOMING_URL || '';
const WEBHOOK_SECRET = process.env.WHATSAPP_SERVICE_WEBHOOK_SECRET || '';
const MEDIA_KEYS = ['imageMessage', 'documentMessage', 'documentWithCaptionMessage'];

async function forwardIncoming(parceiro_id, sock, msg) {
  if (!BACKEND_INCOMING_URL || !WEBHOOK_SECRET) return;
  const remoteJid = msg.key.remoteJid || '';
  if (remoteJid.endsWith('@g.us') || remoteJid === 'status@broadcast') return;
  let media_base64 = null;
  if (MEDIA_KEYS.some(k => msg.message[k])) {
    try {
      const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
      media_base64 = buf.toString('base64');
    } catch (e) {
      console.error(`[${parceiro_id}] Falha a descarregar media:`, e.message);
    }
  }
  const pnJid = msg.key.senderPn || msg.key.remoteJidAlt || '';
  const body = {
    key: { id: msg.key.id, remoteJid, fromMe: false, senderPn: pnJid || undefined },
    message: JSON.parse(JSON.stringify(msg.message, (k, v) => (v && v.type === 'Buffer') || v instanceof Uint8Array ? undefined : v)),
    media_base64,
    reply_jid: pnJid && pnJid.endsWith('@s.whatsapp.net') ? pnJid : remoteJid,
  };
  try {
    const r = await fetch(`${BACKEND_INCOMING_URL.replace(/\/$/, '')}/${encodeURIComponent(parceiro_id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-secret': WEBHOOK_SECRET },
      body: JSON.stringify(body),
    });
    if (!r.ok) console.error(`[${parceiro_id}] Backend respondeu ${r.status}`);
  } catch (e) {
    console.error(`[${parceiro_id}] Falha a encaminhar mensagem:`, e.message);
  }
}

// Ensure auth directory exists
if (!fs.existsSync(AUTH_BASE_PATH)) {
  fs.mkdirSync(AUTH_BASE_PATH, { recursive: true });
}

// Store sessions per partner
const sessions = new Map();   // parceiro_id -> socket
const sessionStatus = new Map(); // parceiro_id -> { connected, ready, qr, error, user }
const reconnectTimers = new Map();

// ==================== SESSION MANAGEMENT ====================

async function createSession(parceiro_id) {
  const authPath = path.join(AUTH_BASE_PATH, `session-${parceiro_id}`);
  
  // Ensure auth directory for this session
  if (!fs.existsSync(authPath)) {
    fs.mkdirSync(authPath, { recursive: true });
  }

  try {
    const { state, saveCreds } = await useMultiFileAuthState(authPath);
    // WhatsApp passou a rejeitar (405) a versão publicada pelo Baileys: usar a versão live do WhatsApp Web
    let version;
    try {
      const baileys = require('@whiskeysockets/baileys');
      if (process.env.WA_VERSION) {
        version = process.env.WA_VERSION.split(/[.,]/).map(Number);
      } else if (typeof baileys.fetchLatestWaWebVersion === 'function') {
        const r = await baileys.fetchLatestWaWebVersion();
        version = r && r.version;
      }
    } catch (e) {
      console.log(`[${parceiro_id}] fetchLatestWaWebVersion falhou: ${e.message}`);
    }
    if (!version) {
      version = (await fetchLatestBaileysVersion()).version;
    }
    console.log(`[${parceiro_id}] WA Web version: ${version.join('.')}`);

    const sock = makeWASocket({
      version,
      auth: {
        creds: state.creds,
        keys: makeCacheableSignalKeyStore(state.keys, logger)
      },
      printQRInTerminal: false,
      logger,
      browser: ['TVDEFleet', 'Chrome', '1.0.0'],
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 30000,
      keepAliveIntervalMs: 25000,
      retryRequestDelayMs: 500,
      markOnlineOnConnect: false,
      generateHighQualityLinkPreview: false
    });

    // Initialize status
    sessionStatus.set(parceiro_id, {
      connected: false,
      ready: false,
      qr: null,
      qrDataUrl: null,
      error: null,
      user: null,
      lastActivity: new Date().toISOString()
    });

    // Connection update handler
    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update;
      const status = sessionStatus.get(parceiro_id) || {};

      if (qr) {
        // Generate QR code as data URL for frontend
        try {
          const qrDataUrl = await QRCode.toDataURL(qr, { width: 300, margin: 2 });
          sessionStatus.set(parceiro_id, {
            ...status,
            connected: false,
            ready: false,
            qr: qr,
            qrDataUrl: qrDataUrl,
            error: null,
            lastActivity: new Date().toISOString()
          });
          console.log(`[${parceiro_id}] QR Code gerado`);
        } catch (err) {
          console.error(`[${parceiro_id}] Erro ao gerar QR:`, err.message);
        }
      }

      if (connection === 'close') {
        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const reason = DisconnectReason;
        
        sessions.delete(parceiro_id);
        console.log(`[${parceiro_id}] Desconectado. Código: ${statusCode}`);

        if (statusCode === reason.loggedOut || statusCode === 401) {
          // LOGOUT or DEVICE_REMOVED - full cleanup, NO auto-reconnect
          console.log(`[${parceiro_id}] Logout/device_removed. Limpando sessão completa...`);
          
          // Cancel any pending reconnect
          if (reconnectTimers.has(parceiro_id)) {
            clearTimeout(reconnectTimers.get(parceiro_id));
            reconnectTimers.delete(parceiro_id);
          }
          
          // Clear auth files completely
          try {
            fs.rmSync(authPath, { recursive: true, force: true });
          } catch (e) {}
          
          // Clear status - user must manually click "Conectar" again
          sessionStatus.set(parceiro_id, {
            connected: false,
            ready: false,
            qr: null,
            qrDataUrl: null,
            error: null,
            loggedOut: true,
            lastActivity: new Date().toISOString()
          });
          
        } else if (statusCode === 408) {
          // QR expired - only regenerate if user has the modal open (frontend will poll)
          console.log(`[${parceiro_id}] QR expirado. Aguardando pedido do frontend...`);
          sessionStatus.set(parceiro_id, {
            ...status,
            connected: false,
            ready: false,
            qr: null,
            qrDataUrl: null,
            error: null,
            lastActivity: new Date().toISOString()
          });
          // Don't auto-recreate - let frontend's /qr endpoint handle it
          
        } else {
          // Other errors (515, network issues) - auto-reconnect ONLY if truly authenticated
          const hasAuth = fs.existsSync(path.join(authPath, 'creds.json'));
          const credSize = hasAuth ? fs.statSync(path.join(authPath, 'creds.json')).size : 0;
          // Only reconnect if creds file is large enough to be a real authenticated session
          // Fresh sessions have small creds (~500 bytes), authenticated ones are larger (~2KB+)
          const wasAuthenticated = hasAuth && credSize > 1500;
          
          if (wasAuthenticated) {
            const delay = Math.min(3000 + Math.random() * 2000, 5000);
            console.log(`[${parceiro_id}] Reconectando sessão autenticada em ${Math.round(delay/1000)}s... (creds: ${credSize} bytes)`);
            
            if (reconnectTimers.has(parceiro_id)) {
              clearTimeout(reconnectTimers.get(parceiro_id));
            }
            
            const timer = setTimeout(() => {
              reconnectTimers.delete(parceiro_id);
              createSession(parceiro_id);
            }, delay);
            reconnectTimers.set(parceiro_id, timer);
          } else {
            console.log(`[${parceiro_id}] Sessão não autenticada (creds: ${credSize} bytes). Aguardando QR scan...`);
            sessionStatus.set(parceiro_id, {
              ...status,
              connected: false,
              ready: false,
              error: null,
              lastActivity: new Date().toISOString()
            });
          }
        }
      }

      if (connection === 'open') {
        const user = sock.user;
        sessionStatus.set(parceiro_id, {
          connected: true,
          ready: true,
          qr: null,
          qrDataUrl: null,
          error: null,
          user: user ? {
            id: user.id,
            name: user.name || user.verifiedName || '',
            phone: user.id?.split(':')[0] || ''
          } : null,
          lastActivity: new Date().toISOString()
        });
        console.log(`[${parceiro_id}] Conectado! Utilizador: ${user?.name || user?.id}`);
      }
    });

    // Save credentials on update
    sock.ev.on('creds.update', saveCreds);

    // Message handler (for future use)
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      if (type === 'notify') {
        for (const msg of messages) {
          if (!msg.key.fromMe && msg.message) {
            const from = msg.key.remoteJid;
            const text = msg.message.conversation || 
                        msg.message.extendedTextMessage?.text || '';
            console.log(`[${parceiro_id}] Mensagem de ${from}: ${text.substring(0, 50)}`);
            forwardIncoming(parceiro_id, sock, msg);
          }
        }
      }
    });

    sessions.set(parceiro_id, sock);
    return sock;

  } catch (error) {
    console.error(`[${parceiro_id}] Erro ao criar sessão:`, error.message);
    sessionStatus.set(parceiro_id, {
      connected: false,
      ready: false,
      qr: null,
      qrDataUrl: null,
      error: error.message,
      user: null,
      lastActivity: new Date().toISOString()
    });
    return null;
  }
}

function getSession(parceiro_id) {
  return sessions.get(parceiro_id);
}

function getStatus(parceiro_id) {
  return sessionStatus.get(parceiro_id) || {
    connected: false,
    ready: false,
    qr: null,
    qrDataUrl: null,
    error: null,
    user: null
  };
}

// ==================== REST API ENDPOINTS ====================

// Health check
app.get('/health', (req, res) => {
  res.json({
    status: 'online',
    service: 'TVDEFleet WhatsApp v2 (Baileys)',
    activeSessions: sessions.size,
    uptime: process.uptime()
  });
});

// System info
app.get('/system-info', (req, res) => {
  const allSessions = [];
  for (const [id, status] of sessionStatus.entries()) {
    allSessions.push({ parceiro_id: id, ...status });
  }
  res.json({
    service: 'Baileys v2',
    activeSessions: sessions.size,
    sessions: allSessions,
    memoryUsage: process.memoryUsage(),
    uptime: process.uptime()
  });
});

// Start session (non-blocking) - just triggers creation and returns immediately
app.post('/connect/:parceiro_id', async (req, res) => {
  const { parceiro_id } = req.params;
  const status = getStatus(parceiro_id);
  
  if (status.connected && status.ready) {
    return res.json({ success: true, message: 'Já conectado', connected: true });
  }
  
  // Clear loggedOut flag so new session can be created
  if (status.loggedOut) {
    sessionStatus.set(parceiro_id, { ...status, loggedOut: false });
  }
  
  // Cancel any pending reconnect timers
  if (reconnectTimers.has(parceiro_id)) {
    clearTimeout(reconnectTimers.get(parceiro_id));
    reconnectTimers.delete(parceiro_id);
  }
  
  // If session doesn't exist, create it in background
  if (!sessions.has(parceiro_id)) {
    console.log(`[${parceiro_id}] Connect: Criando nova sessão...`);
    createSession(parceiro_id); // Fire and forget
  }
  
  res.json({ success: true, message: 'Sessão a iniciar...', connected: false });
});

// Get session status
app.get('/status/:parceiro_id', (req, res) => {
  const { parceiro_id } = req.params;
  const status = getStatus(parceiro_id);
  res.json({
    connected: status.connected,
    ready: status.ready,
    hasQrCode: !!status.qr,
    user: status.user,
    error: status.error,
    lastActivity: status.lastActivity,
    parceiro_id
  });
});

// Get QR code (creates session if needed)
app.get('/qr/:parceiro_id', async (req, res) => {
  const { parceiro_id } = req.params;
  
  let status = getStatus(parceiro_id);
  
  // If connected, no QR needed
  if (status.connected && status.ready) {
    return res.json({
      connected: true,
      qr: null,
      qrCode: null,
      message: 'Já conectado'
    });
  }
  
  // If QR is already available (from polling), return it immediately
  if (status.qrDataUrl) {
    return res.json({
      connected: false,
      qr: status.qrDataUrl,
      qrCode: status.qrDataUrl,
      qrRaw: status.qr || null,
      error: null,
      parceiro_id
    });
  }
  
  // Create session if it doesn't exist
  if (!sessions.has(parceiro_id)) {
    // Clear loggedOut flag when explicitly requesting QR
    if (status.loggedOut) {
      sessionStatus.set(parceiro_id, { ...status, loggedOut: false });
    }
    
    console.log(`[${parceiro_id}] Criando nova sessão para QR...`);
    await createSession(parceiro_id);
    
    // Wait for QR generation with fast polling (up to 8 seconds)
    let qrReady = false;
    for (let i = 0; i < 16; i++) {
      await new Promise(resolve => setTimeout(resolve, 500));
      status = getStatus(parceiro_id);
      if (status.qrDataUrl || status.connected) {
        qrReady = true;
        break;
      }
      if (status.error) {
        console.log(`[${parceiro_id}] Erro durante criação: ${status.error}`);
        break;
      }
    }
    if (!qrReady) {
      console.log(`[${parceiro_id}] QR não gerado em 8s. Status: connected=${status.connected}, error=${status.error}`);
    }
  } else {
    // Session exists but no QR yet - wait a bit (up to 3s)
    for (let i = 0; i < 6; i++) {
      await new Promise(resolve => setTimeout(resolve, 500));
      status = getStatus(parceiro_id);
      if (status.qrDataUrl || status.connected) break;
    }
  }
  
  status = getStatus(parceiro_id);
  
  res.json({
    connected: status.connected,
    qr: status.qrDataUrl || null,
    qrCode: status.qrDataUrl || null,
    qrRaw: status.qr || null,
    error: status.error,
    parceiro_id
  });
});

// Logout session
app.post('/logout/:parceiro_id', async (req, res) => {
  const { parceiro_id } = req.params;
  
  try {
    const sock = getSession(parceiro_id);
    if (sock) {
      await sock.logout();
      sessions.delete(parceiro_id);
    }
    
    // Clear session data
    const authPath = path.join(AUTH_BASE_PATH, `session-${parceiro_id}`);
    if (fs.existsSync(authPath)) {
      fs.rmSync(authPath, { recursive: true, force: true });
    }
    
    sessionStatus.set(parceiro_id, {
      connected: false,
      ready: false,
      qr: null,
      qrDataUrl: null,
      error: null,
      user: null,
      lastActivity: new Date().toISOString()
    });
    
    res.json({ success: true, message: 'Sessão terminada' });
  } catch (error) {
    res.json({ success: false, error: error.message });
  }
});

// Restart session
app.post('/restart/:parceiro_id', async (req, res) => {
  const { parceiro_id } = req.params;
  
  try {
    // Close existing
    const sock = getSession(parceiro_id);
    if (sock) {
      try { sock.end(new Error('restart')); } catch(e) {}
      sessions.delete(parceiro_id);
    }
    
    // Clear reconnect timer
    if (reconnectTimers.has(parceiro_id)) {
      clearTimeout(reconnectTimers.get(parceiro_id));
      reconnectTimers.delete(parceiro_id);
    }
    
    // Create new session
    await createSession(parceiro_id);
    await new Promise(resolve => setTimeout(resolve, 2000));
    
    const status = getStatus(parceiro_id);
    res.json({
      success: true,
      message: 'Sessão reiniciada',
      connected: status.connected,
      hasQrCode: !!status.qr
    });
  } catch (error) {
    res.json({ success: false, error: error.message });
  }
});

// Force reset (clear all session data and start fresh)
app.post('/force-reset/:parceiro_id', async (req, res) => {
  const { parceiro_id } = req.params;
  
  try {
    // Close existing connection
    const sock = getSession(parceiro_id);
    if (sock) {
      try { sock.end(new Error('force-reset')); } catch(e) {}
      sessions.delete(parceiro_id);
    }
    
    // Clear reconnect timer
    if (reconnectTimers.has(parceiro_id)) {
      clearTimeout(reconnectTimers.get(parceiro_id));
      reconnectTimers.delete(parceiro_id);
    }
    
    // Delete session files
    const authPath = path.join(AUTH_BASE_PATH, `session-${parceiro_id}`);
    if (fs.existsSync(authPath)) {
      fs.rmSync(authPath, { recursive: true, force: true });
    }
    
    sessionStatus.delete(parceiro_id);
    
    // Create fresh session
    await createSession(parceiro_id);
    
    // Wait for QR generation (up to 15 seconds)
    let status;
    for (let i = 0; i < 15; i++) {
      await new Promise(resolve => setTimeout(resolve, 1000));
      status = getStatus(parceiro_id);
      if (status.qrDataUrl || status.connected) break;
    }
    status = status || getStatus(parceiro_id);
    
    res.json({
      success: true,
      message: 'Sessão limpa e reiniciada',
      hasQrCode: !!status.qr,
      qr: status.qrDataUrl || null
    });
  } catch (error) {
    res.json({ success: false, error: error.message });
  }
});

// ==================== MESSAGING ====================

// Send text message
// Lista de grupos de WhatsApp da sessão (para escolher o grupo de notificações)
app.get('/groups/:parceiro_id', async (req, res) => {
  const sock = getSession(req.params.parceiro_id);
  if (!sock) return res.status(503).json({ success: false, error: 'Sessão não conectada' });
  try {
    const grupos = await sock.groupFetchAllParticipating();
    res.json({ success: true, grupos: Object.values(grupos).map((g) => ({ id: g.id, nome: g.subject })) });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

app.post('/send/:parceiro_id', async (req, res) => {
  const { parceiro_id } = req.params;
  const { phone, message } = req.body;
  
  const sock = getSession(parceiro_id);
  if (!sock) {
    return res.status(503).json({ success: false, error: 'Sessão não conectada' });
  }
  
  const status = getStatus(parceiro_id);
  if (!status.connected || !status.ready) {
    return res.status(503).json({ success: false, error: 'WhatsApp não está pronto' });
  }
  
  try {
    // Aceita número ou JID completo (ex: ...@lid para respostas automáticas)
    const cleanPhone = phone.includes('@') ? phone.split('@')[0] : phone.replace(/[^0-9]/g, '');
    const jid = phone.includes('@') ? phone : `${cleanPhone}@s.whatsapp.net`;
    
    const result = await sock.sendMessage(jid, { text: message });
    
    res.json({
      success: true,
      messageId: result?.key?.id,
      to: cleanPhone
    });
  } catch (error) {
    console.error(`[${parceiro_id}] Erro ao enviar:`, error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Send document/PDF
app.post('/send-document/:parceiro_id', async (req, res) => {
  const { parceiro_id } = req.params;
  const { phone, document, fileName, caption, mimeType } = req.body;
  
  const sock = getSession(parceiro_id);
  if (!sock) {
    return res.status(503).json({ success: false, error: 'Sessão não conectada' });
  }
  
  try {
    const cleanPhone = phone.replace(/[^0-9]/g, '');
    const jid = phone.includes('@') ? phone : `${cleanPhone}@s.whatsapp.net`;  // grupos: ...@g.us
    
    // document should be base64
    const buffer = Buffer.from(document, 'base64');
    
    const result = await sock.sendMessage(jid, {
      document: buffer,
      mimetype: mimeType || 'application/pdf',
      fileName: fileName || 'relatorio.pdf',
      caption: caption || ''
    });
    
    res.json({
      success: true,
      messageId: result?.key?.id,
      to: cleanPhone
    });
  } catch (error) {
    console.error(`[${parceiro_id}] Erro ao enviar documento:`, error.message);
    res.status(500).json({ success: false, error: error.message });
  }
});

// Send bulk messages
app.post('/send-bulk/:parceiro_id', async (req, res) => {
  const { parceiro_id } = req.params;
  const { recipients, message } = req.body;
  
  const sock = getSession(parceiro_id);
  if (!sock) {
    return res.status(503).json({ success: false, error: 'Sessão não conectada' });
  }
  
  const results = [];
  
  for (const recipient of recipients) {
    try {
      const cleanPhone = recipient.phone.replace(/[^0-9]/g, '');
      const jid = `${cleanPhone}@s.whatsapp.net`;
      
      // Personalize message
      const personalizedMsg = message
        .replace(/{nome}/g, recipient.name || '')
        .replace(/{telefone}/g, recipient.phone || '');
      
      const result = await sock.sendMessage(jid, { text: personalizedMsg });
      results.push({ phone: recipient.phone, success: true, messageId: result?.key?.id });
      
      // Small delay between messages to avoid rate limiting
      await new Promise(resolve => setTimeout(resolve, 1000 + Math.random() * 2000));
    } catch (error) {
      results.push({ phone: recipient.phone, success: false, error: error.message });
    }
  }
  
  res.json({
    success: true,
    total: recipients.length,
    sent: results.filter(r => r.success).length,
    failed: results.filter(r => !r.success).length,
    results
  });
});

// ==================== START SERVER ====================

app.listen(PORT, '0.0.0.0', () => {
  console.log(`WhatsApp Service v2 (Baileys) running on port ${PORT}`);
  console.log(`Auth path: ${AUTH_BASE_PATH}`);
  console.log('Ready to accept connections. No Chromium needed!');
});
