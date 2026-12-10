/**
 * TVDEFleet WhatsApp Service v2 - Powered by Baileys
 * - SEM Chromium (WebSocket directo)
 * - Sessões persistidas em ficheiros com auto-reconnect
 * - Multi-parceiro (cada parceiro tem a sua sessão)
 */

const { makeWASocket, useMultiFileAuthState, DisconnectReason, fetchLatestBaileysVersion, fetchLatestWaWebVersion, makeCacheableSignalKeyStore, downloadMediaMessage } = require('@whiskeysockets/baileys');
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

// Versão atual do WhatsApp Web (evita o erro 405 com versões antigas); as funções não lançam erro, usam isLatest
let ultimaVersaoBoa = [2, 3000, 1057757983];
async function escolherVersao() {
  for (const obter of [fetchLatestWaWebVersion, fetchLatestBaileysVersion]) {
    try {
      const r = await obter();
      if (r && r.isLatest && Array.isArray(r.version)) return (ultimaVersaoBoa = r.version);
    } catch (e) {
      console.error('Falha a obter versão do WhatsApp Web:', e.message);
    }
  }
  return ultimaVersaoBoa;
}

// ==================== HISTÓRICO DE GRUPOS ====================
// Âncora = mensagem mais recente vista em cada grupo (precisa-se de uma para pedir o histórico ao telemóvel)
const ANCORAS_FILE = path.join(AUTH_BASE_PATH, 'ancoras-grupos.json');
let ancoras = {};  // sid -> { grupoJid: { key, ts } }
try { ancoras = JSON.parse(fs.readFileSync(ANCORAS_FILE, 'utf8')); } catch (e) { ancoras = {}; }
let ancorasTimer = null;
const recentes = new Map();  // `${sid}|${grupo}` -> últimas mensagens com ficheiro vistas em direto
const esperaHistorico = new Map();  // `${sid}|${grupo}` -> callback
const importacoesAtivas = new Set();

const tsMsg = (m) => Number(m.messageTimestamp?.toString?.() ?? m.messageTimestamp ?? 0);
const temFicheiro = (m) => !!m.message && MEDIA_KEYS.some(k => m.message[k]);

function guardarAncora(sid, m) {
  const g = m.key?.remoteJid || '';
  if (!(g.endsWith('@g.us') || g.endsWith('@s.whatsapp.net') || g.endsWith('@lid')) || !m.key?.id) return;
  const ts = tsMsg(m);
  const atual = ancoras[sid]?.[g];
  if (!atual || ts >= atual.ts) {
    ancoras[sid] = ancoras[sid] || {};
    ancoras[sid][g] = { key: { remoteJid: g, id: m.key.id, fromMe: !!m.key.fromMe, participant: m.key.participant }, ts };
    if (!ancorasTimer) ancorasTimer = setTimeout(() => {
      ancorasTimer = null;
      try { fs.writeFileSync(ANCORAS_FILE, JSON.stringify(ancoras)); } catch (e) {}
    }, 5000);
  }
  if (temFicheiro(m)) {
    const k = `${sid}|${g}`;
    const lista = recentes.get(k) || [];
    lista.push(m);
    recentes.set(k, lista.slice(-300));
  }
}

function receberHistorico(sid, messages) {
  const porGrupo = {};
  for (const m of messages || []) {
    guardarAncora(sid, m);
    const g = m.key?.remoteJid || '';
    if (g && g !== 'status@broadcast') (porGrupo[g] = porGrupo[g] || []).push(m);
  }
  for (const [g, msgs] of Object.entries(porGrupo)) {
    const cb = esperaHistorico.get(`${sid}|${g}`);
    if (cb) cb(msgs);
  }
}

async function pedirHistorico(sid, sock, grupo, desdeMs) {
  const anc = ancoras[sid]?.[grupo];
  if (!anc) throw new Error('SEM_ANCORA');
  const k = `${sid}|${grupo}`;
  const vistas = new Map();
  for (const m of recentes.get(k) || []) vistas.set(m.key.id, m);
  let maisAntiga = anc;
  for (let volta = 0; volta < 30 && maisAntiga.ts * 1000 >= desdeMs; volta++) {
    const chegou = new Promise((resolve) => {
      const t = setTimeout(() => { esperaHistorico.delete(k); resolve([]); }, 30000);
      esperaHistorico.set(k, (msgs) => { clearTimeout(t); esperaHistorico.delete(k); resolve(msgs); });
    });
    await sock.fetchMessageHistory(50, maisAntiga.key, maisAntiga.ts * 1000);
    const msgs = await chegou;
    let novas = 0;
    for (const m of msgs) if (m.key?.id && !vistas.has(m.key.id)) { vistas.set(m.key.id, m); novas++; }
    if (!novas) break;
    const antiga = msgs.reduce((a, m) => (tsMsg(m) < tsMsg(a) ? m : a));
    maisAntiga = { key: antiga.key, ts: tsMsg(antiga) };
  }
  return [...vistas.values()].filter(m => !m.key.fromMe && temFicheiro(m) && tsMsg(m) * 1000 >= desdeMs)
    .sort((a, b) => tsMsg(a) - tsMsg(b));
}

// chats: lista de conversas (grupos ou privadas); com várias, as que não têm âncora são ignoradas
async function importarHistorico(sid, sock, chats, desdeMs, importacao_id) {
  const resumo = { ficheiros: 0, falhados: [], erro: null };
  for (const chat of chats) {
    try {
      const msgs = await pedirHistorico(sid, sock, chat, desdeMs);
      resumo.ficheiros += msgs.length;
      for (const m of msgs) {
        const r = await forwardIncoming(sid, sock, m, { importacao_id, messageTimestamp: tsMsg(m) });
        if (!r.ok) {
          const pn = chat.endsWith('@g.us') ? await jidParticipante(sock, m.key) : await jidPrivado(sock, m.key);
          resumo.falhados.push({ nome: m.pushName || '', numero: (pn || '').split('@')[0], data: new Date(tsMsg(m) * 1000).toISOString() });
        }
      }
    } catch (e) {
      if (chats.length > 1) { if (e.message !== 'SEM_ANCORA') console.error(`[${sid}] Verificação ${importacao_id}: ${chat} falhou:`, e.message); continue; }
      resumo.erro = e.message === 'SEM_ANCORA' ? 'Ainda não há nenhuma mensagem deste grupo no serviço' : e.message;
      console.error(`[${sid}] Importação ${importacao_id} falhou (${chat}):`, e.message);
    }
  }
  if (BACKEND_API_URL && WEBHOOK_SECRET) {
    try {
      await fetch(`${BACKEND_API_URL}/import-job/${encodeURIComponent(importacao_id)}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'x-webhook-secret': WEBHOOK_SECRET },
        body: JSON.stringify(resumo),
      });
    } catch (e) { console.error(`[${sid}] Falha a enviar resumo da importação:`, e.message); }
  }
}

// Número (JID @s.whatsapp.net) de quem enviou num grupo; resolve LID → número quando o WhatsApp só dá o LID
async function jidParticipante(sock, key) {
  const pn = [key.participantPn, key.participantAlt, key.participant].find(j => j && j.endsWith('@s.whatsapp.net'));
  if (pn) return pn;
  if (key.participant && key.participant.endsWith('@lid')) {
    try {
      const r = await sock.signalRepository?.lidMapping?.getPNForLID(key.participant);
      if (r) return String(r).replace(/:\d+@/, '@');
    } catch (e) {}
  }
  return '';
}

// Número de quem escreveu numa conversa privada; resolve LID → número
async function jidPrivado(sock, key) {
  const pn = [key.senderPn, key.remoteJidAlt, key.remoteJid].find(j => j && j.endsWith('@s.whatsapp.net'));
  if (pn) return pn;
  if ((key.remoteJid || '').endsWith('@lid')) {
    try {
      const r = await sock.signalRepository?.lidMapping?.getPNForLID(key.remoteJid);
      if (r) return String(r).replace(/:\d+@/, '@');
    } catch (e) {}
  }
  return '';
}

// Devolve { ok } — ok=false quando o ficheiro não pôde ser descarregado ou o backend não o recebeu
async function forwardIncoming(parceiro_id, sock, msg, extra = {}) {
  if (!BACKEND_INCOMING_URL || !WEBHOOK_SECRET) return { ok: false };
  const remoteJid = msg.key.remoteJid || '';
  if (remoteJid === 'status@broadcast') return { ok: true };
  const emGrupo = remoteJid.endsWith('@g.us');
  // Grupos: só ficheiros (o backend decide se o grupo está escolhido para recibos/comprovativos)
  if (emGrupo && !temFicheiro(msg)) return { ok: true };
  let media_base64 = null;
  if (temFicheiro(msg)) {
    try {
      // reuploadRequest: se o ficheiro já expirou nos servidores, pede ao telemóvel para o reenviar
      const buf = await downloadMediaMessage(msg, 'buffer', {}, { logger, reuploadRequest: sock.updateMediaMessage });
      media_base64 = buf.toString('base64');
    } catch (e) {
      console.error(`[${parceiro_id}] Falha a descarregar media:`, e.message);
      if (extra.importacao_id) return { ok: false };
    }
  }
  const pnJid = emGrupo ? await jidParticipante(sock, msg.key) : await jidPrivado(sock, msg.key);
  const body = {
    key: { id: msg.key.id, remoteJid, fromMe: false, senderPn: pnJid || undefined, participant: msg.key.participant || undefined },
    message: JSON.parse(JSON.stringify(msg.message, (k, v) => (v && v.type === 'Buffer') || v instanceof Uint8Array ? undefined : v)),
    media_base64,
    reply_jid: pnJid && pnJid.endsWith('@s.whatsapp.net') ? pnJid : remoteJid,
    ...extra,
  };
  try {
    const r = await fetch(`${BACKEND_INCOMING_URL.replace(/\/$/, '')}/${encodeURIComponent(parceiro_id)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-webhook-secret': WEBHOOK_SECRET },
      body: JSON.stringify(body),
    });
    if (!r.ok) console.error(`[${parceiro_id}] Backend respondeu ${r.status}`);
    return { ok: r.ok };
  } catch (e) {
    console.error(`[${parceiro_id}] Falha a encaminhar mensagem:`, e.message);
    return { ok: false };
  }
}

// Cópia cifrada das sessões no backend TVDEFleet (sobrevive a reinícios/republicações)
const BACKEND_API_URL = (process.env.BACKEND_API_URL || BACKEND_INCOMING_URL.replace(/\/incoming\/?$/, '')).replace(/\/$/, '');
const backupTimers = new Map();

async function backendAuth(method, sid, body) {
  if (!BACKEND_API_URL || !WEBHOOK_SECRET) return null;
  try {
    const r = await fetch(`${BACKEND_API_URL}/auth-backup${sid ? '/' + encodeURIComponent(sid) : ''}`, {
      method, headers: { 'Content-Type': 'application/json', 'x-webhook-secret': WEBHOOK_SECRET },
      body: body ? JSON.stringify(body) : undefined,
    });
    if (!r.ok) { if (r.status !== 404) console.error(`[backup] ${method} ${sid || ''} -> ${r.status}`); return null; }
    return await r.json();
  } catch (e) {
    console.error(`[backup] ${method} ${sid || ''} falhou:`, e.message);
    return null;
  }
}

function credsOk(authPath) {
  const f = path.join(authPath, 'creds.json');
  return fs.existsSync(f) && fs.statSync(f).size > 1500;
}

async function guardarCopia(parceiro_id) {
  const authPath = path.join(AUTH_BASE_PATH, `session-${parceiro_id}`);
  if (!credsOk(authPath)) return;
  const files = {};
  for (const nome of fs.readdirSync(authPath)) {
    const f = path.join(authPath, nome);
    if (fs.statSync(f).isFile()) files[nome] = fs.readFileSync(f).toString('base64');
  }
  await backendAuth('PUT', parceiro_id, { files });
}

function agendarCopia(parceiro_id, ms = 10000) {
  if (backupTimers.has(parceiro_id)) clearTimeout(backupTimers.get(parceiro_id));
  backupTimers.set(parceiro_id, setTimeout(() => { backupTimers.delete(parceiro_id); guardarCopia(parceiro_id); }, ms));
}

async function reporCopia(parceiro_id, authPath) {
  if (credsOk(authPath)) return true;
  const r = await backendAuth('GET', parceiro_id);
  if (!r || !r.files || !r.files['creds.json']) return false;
  fs.mkdirSync(authPath, { recursive: true });
  for (const [nome, b64] of Object.entries(r.files)) {
    fs.writeFileSync(path.join(authPath, path.basename(nome)), Buffer.from(b64, 'base64'));
  }
  console.log(`[${parceiro_id}] Sessão reposta a partir da cópia (${Object.keys(r.files).length} ficheiros)`);
  return true;
}

function apagarCopia(parceiro_id) {
  if (backupTimers.has(parceiro_id)) { clearTimeout(backupTimers.get(parceiro_id)); backupTimers.delete(parceiro_id); }
  backendAuth('DELETE', parceiro_id);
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
    await reporCopia(parceiro_id, authPath);
    const { state, saveCreds } = await useMultiFileAuthState(authPath);
    const version = await escolherVersao();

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
          apagarCopia(parceiro_id);
          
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
        agendarCopia(parceiro_id, 3000);
      }
    });

    // Save credentials on update
    sock.ev.on('creds.update', async () => { await saveCreds(); agendarCopia(parceiro_id); });

    // Histórico (sincronização inicial e pedidos de "Importar desde…")
    sock.ev.on('messaging-history.set', ({ messages }) => receberHistorico(parceiro_id, messages));

    // Message handler (for future use)
    sock.ev.on('messages.upsert', async ({ messages, type }) => {
      for (const m of messages) guardarAncora(parceiro_id, m);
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
    apagarCopia(parceiro_id);
    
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
    apagarCopia(parceiro_id);
    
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
    res.json({ success: true, grupos: Object.values(grupos).map((g) => ({ id: g.id, nome: g.subject, participantes: (g.participants || []).length || g.size || null })) });
  } catch (e) {
    res.status(500).json({ success: false, error: e.message });
  }
});

// Importar ficheiros de um grupo desde uma data (responde já; o resumo vai para o backend no fim)
app.post('/import-history/:parceiro_id', (req, res) => {
  const { parceiro_id } = req.params;
  const { grupo, desde_ms, importacao_id } = req.body || {};
  const sock = getSession(parceiro_id);
  if (!sock || !getStatus(parceiro_id).connected) return res.status(503).json({ success: false, error: 'WhatsApp não está ligado' });
  if (!grupo || !grupo.endsWith('@g.us') || !importacao_id) return res.status(400).json({ success: false, error: 'Pedido inválido' });
  if (!ancoras[parceiro_id]?.[grupo]) {
    return res.status(409).json({ success: false, error: 'Ainda não há nenhuma mensagem deste grupo no serviço. Escreva qualquer mensagem no grupo (pode apagá-la depois) e tente de novo.' });
  }
  const k = `${parceiro_id}|${grupo}`;
  if (importacoesAtivas.has(k)) return res.status(409).json({ success: false, error: 'Já está a decorrer uma importação deste grupo' });
  importacoesAtivas.add(k);
  importarHistorico(parceiro_id, sock, [grupo], Number(desde_ms) || 0, importacao_id).finally(() => importacoesAtivas.delete(k));
  res.status(202).json({ success: true });
});

// Verificar as últimas horas: conversas privadas com atividade desde desde_ms + grupos indicados (o backend nunca duplica)
app.post('/import-recent/:parceiro_id', (req, res) => {
  const { parceiro_id } = req.params;
  const { desde_ms, importacao_id, grupos } = req.body || {};
  const sock = getSession(parceiro_id);
  if (!sock || !getStatus(parceiro_id).connected) return res.status(503).json({ success: false, error: 'WhatsApp não está ligado' });
  const desde = Number(desde_ms) || 0;
  if (!importacao_id || !desde) return res.status(400).json({ success: false, error: 'Pedido inválido' });
  const k = `${parceiro_id}|recentes`;
  if (importacoesAtivas.has(k)) return res.status(409).json({ success: false, error: 'Já está a decorrer uma verificação' });
  const anc = ancoras[parceiro_id] || {};
  const escolhidos = new Set((grupos || []).filter(g => typeof g === 'string' && g.endsWith('@g.us')));
  const chats = Object.entries(anc)
    .filter(([jid, a]) => a.ts * 1000 >= desde && (!jid.endsWith('@g.us') || escolhidos.has(jid)))
    .map(([jid]) => jid);
  importacoesAtivas.add(k);
  importarHistorico(parceiro_id, sock, chats, desde, importacao_id).finally(() => importacoesAtivas.delete(k));
  res.status(202).json({ success: true, conversas: chats.length });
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
  restaurarSessoes();
});

// Ao arrancar: religa todas as sessões autenticadas (ficheiros locais + cópias no backend), sem novo QR
async function restaurarSessoes() {
  const locais = fs.readdirSync(AUTH_BASE_PATH).filter(n => n.startsWith('session-')).map(n => n.slice(8));
  const copias = ((await backendAuth('GET')) || {}).sids || [];
  const todas = [...new Set([...locais, ...copias])];
  for (const sid of todas) {
    const authPath = path.join(AUTH_BASE_PATH, `session-${sid}`);
    if (!sessions.has(sid) && (await reporCopia(sid, authPath))) {
      console.log(`[${sid}] A religar sessão guardada...`);
      await createSession(sid);
      await new Promise(r => setTimeout(r, 1500));
    }
  }
  console.log(`Restauro concluído: ${todas.length} sessão(ões) verificadas`);
}

// Cópia periódica (chaves de sinal mudam sem creds.update)
setInterval(() => { for (const [sid, st] of sessionStatus.entries()) if (st.connected) guardarCopia(sid); }, 15 * 60 * 1000);
