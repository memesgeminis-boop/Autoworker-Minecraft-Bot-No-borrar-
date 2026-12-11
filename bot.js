require('dotenv').config();
const fs = require('fs');
const zlib = require('zlib');
const mineflayer = require('mineflayer');
const { pathfinder, Movements, goals } = require('mineflayer-pathfinder');
const pvp = require('mineflayer-pvp').plugin;
const { GoogleGenAI } = require('@google/genai');
const { iniciarRadarWeb } = require('./radarWeb');
const {
  COLORES,
  estadoChatGlobal,
  actualizarEmbedProceso,
  actualizarEmbedChat,
  agregarLineaChatGlobal,
  programarEdicionGlobal,
  registrarEventoServidor,
  notificarCapturado,
  limpiarTextoMC,
  iniciarDiscordBot
} = require('./discordUI');

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const delay = (ms) => new Promise((res) => setTimeout(res, ms));

const cachePremium = new Map();
const contactadosGlobal = new Set();

let botActivoMC = null;
let forzarSaltoServer = null;
let infoRadar = { servidor: 'Iniciando...', hotbar: 'Vacía' };

const RANGOS_STAFF = ['owner', 'admin', 'mod', 'moderador', 'staff', 'helper', 'ayudante', 'dev', 'builder', 'soporte'];

function esStaffPorTexto(texto) {
  const low = (texto || '').toLowerCase();
  return RANGOS_STAFF.some((r) => low.includes(r));
}

// --- CONVERSOR DE MAPA CAPTCHA A PNG DE ALTO CONTRASTE ---
const tablaCRC = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    t[n] = c;
  }
  return t;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = tablaCRC[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function crearChunkPNG(tipo, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(tipo, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function convertirMapaAPngBase64(columnas, filas, dataBytes) {
  try {
    const w = columnas || 128;
    const h = filas || 128;
    const total = w * h;
    if (!dataBytes || dataBytes.length < total) return null;

    // Detectar el color predominante (fondo del mapa) para invertir el contraste
    const conteo = new Map();
    let colorFondo = 0;
    let maxRep = 0;
    for (let i = 0; i < total; i++) {
      const b = dataBytes[i];
      const c = (conteo.get(b) || 0) + 1;
      conteo.set(b, c);
      if (c > maxRep) {
        maxRep = c;
        colorFondo = b;
      }
    }

    const raw = Buffer.alloc(h * (1 + w * 3));
    for (let y = 0; y < h; y++) {
      raw[y * (1 + w * 3)] = 0;
      for (let x = 0; x < w; x++) {
        const val = dataBytes[y * w + x];
        // Fondo blanco (250), cualquier trazo distinto al fondo en negro (10)
        const color = val === colorFondo ? 250 : 10;
        const idx = y * (1 + w * 3) + 1 + x * 3;
        raw[idx] = color;
        raw[idx + 1] = color;
        raw[idx + 2] = color;
      }
    }

    const ihdr = Buffer.alloc(13);
    ihdr.writeUInt32BE(w, 0);
    ihdr.writeUInt32BE(h, 4);
    ihdr[8] = 8;
    ihdr[9] = 2;

    const png = Buffer.concat([
      Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
      crearChunkPNG('IHDR', ihdr),
      crearChunkPNG('IDAT', zlib.deflateSync(raw)),
      crearChunkPNG('IEND', Buffer.alloc(0))
    ]);
    return png.toString('base64');
  } catch (_) {
    return null;
  }
}

function extraerNombreItem(item) {
  if (!item) return null;
  if (item.name && item.name.includes('stained_glass_pane')) return null;

  let nombre = limpiarTextoMC(item.customName || item.displayName || item.name);
  if (!nombre || nombre === ' ' || nombre === 'Sin detalles') return null;

  let loreTexto = '';
  try {
    const lore = item.nbt?.value?.display?.value?.Lore?.value?.value;
    if (Array.isArray(lore) && lore.length > 0) {
      const lineas = lore.map(limpiarTextoMC).filter(Boolean).slice(0, 2);
      if (lineas.length > 0) loreTexto = ` (${lineas.join(' - ')})`;
    }
  } catch (_) {}

  return `${nombre}${loreTexto}`.slice(0, 85);
}

async function esCuentaPremium(username) {
  if (cachePremium.has(username)) return cachePremium.get(username);
  try {
    const res = await fetch(`https://api.mojang.com/users/profiles/minecraft/${username}`);
    if (res.status === 200) {
      const data = await res.json();
      const valido = Boolean(data && data.id);
      cachePremium.set(username, valido);
      return valido;
    }
    cachePremium.set(username, false);
    return false;
  } catch (_) {
    return false;
  }
}

function cargarServidores() {
  const contenido = fs.readFileSync('./servers.txt', 'utf-8');
  return contenido
    .split('\n')
    .map((linea) => linea.trim())
    .filter((linea) => linea && !linea.startsWith('#'))
    .map((linea) => {
      const [host, version, lang, comando] = linea.split('|').map((s) => s.trim());
      return {
        host,
        version: version || '1.8.9',
        lang: lang || 'es',
        comando: comando && comando.toLowerCase() !== 'ninguno' ? comando : null
      };
    });
}
async function capturarVistaCompleta(bot, estadoPantalla, trackerActividad, ultimosChatsPublicos, historialPrivado, objetivoActual, pasosRecientes) {
  const hotbar = [];
  for (let i = 0; i <= 8; i++) {
    const desc = extraerNombreItem(bot.inventory.slots[36 + i]);
    if (desc) hotbar.push(`[Slot ${i}] ${desc}`);
  }
  const hotbarStr = hotbar.length > 0 ? hotbar.join(', ') : 'Vacía';
  infoRadar.hotbar = hotbarStr;

  let menuAbierto = 'Ninguno';
  if (bot.currentWindow) {
    const titulo = limpiarTextoMC(bot.currentWindow.title) || 'Menú';
    const opciones = [];
    const limiteSlots = Math.max(0, bot.currentWindow.slots.length - 36);
    for (let i = 0; i < limiteSlots; i++) {
      const desc = extraerNombreItem(bot.currentWindow.slots[i]);
      if (desc) opciones.push(`[Casilla ${i}] ${desc}`);
    }
    menuAbierto = `Ventana "${titulo}": ${opciones.length > 0 ? opciones.join(', ') : 'Vacía'}`;
  }

  let scoreboardTexto = 'Ninguno';
  try {
    if (bot.scoreboard && bot.scoreboard.sidebar) {
      const items = Object.values(bot.scoreboard.sidebar.itemsMap || {})
        .sort((a, b) => b.value - a.value)
        .map((it) => limpiarTextoMC(it.displayName || it.name))
        .filter(Boolean);
      if (items.length > 0) scoreboardTexto = items.slice(0, 8).join(' | ');
    }
  } catch (_) {}

  const posBot = bot.entity ? bot.entity.position : null;
  const jugadoresAnalizados = [];

  for (const nick of Object.keys(bot.players)) {
    if (nick === bot.username || nick.startsWith('CIT-')) continue;
    const infoTab = bot.players[nick];
    const displayTab = limpiarTextoMC(infoTab?.displayName || nick);
    if (esStaffPorTexto(displayTab)) continue;

    const reg = trackerActividad.get(nick) || { seMovio: false, hablo: false, ultimaPos: null };
    const entidad = infoTab?.entity;
    let distStr = 'En Tab';
    let esNPCStatic = false;

    if (entidad && posBot) {
      const dist = posBot.distanceTo(entidad.position);
      distStr = `${Math.round(dist)}m`;
      if (dist <= 1.2 && !reg.seMovio && !reg.hablo) esNPCStatic = true;
    }
    if (esNPCStatic) continue;

    const estadoActividad = reg.hablo ? 'ACTIVO (habló)' : reg.seMovio ? 'ACTIVO (se mueve)' : 'QUIETO/AFK';
    const premium = await esCuentaPremium(nick);
    const yaHablado = contactadosGlobal.has(nick) ? 'SÍ' : 'NO';

    jugadoresAnalizados.push(
      `- ${nick} | ${premium ? 'PREMIUM' : 'No-Prem'} | ${estadoActividad} | ${distStr} | Contactado: ${yaHablado}`
    );
  }

  return {
    pos: posBot ? `${Math.round(posBot.x)}, ${Math.round(posBot.y)}, ${Math.round(posBot.z)}` : '0,0,0',
    vida: Math.round(bot.health || 20),
    hotbarStr,
    menuAbierto,
    scoreboardTexto,
    tituloPantalla: estadoPantalla.titulo || 'Ninguno',
    subtituloPantalla: estadoPantalla.subtitulo || 'Ninguno',
    botonesChat: estadoPantalla.botonesChat.slice(-4).join(' | ') || 'Ninguno',
    imagenCaptchaBase64: estadoPantalla.imagenCaptchaBase64,
    jugadoresLista: jugadoresAnalizados.slice(0, 18).join('\n') || 'Ningún jugador activo detectado',
    totalValidos: jugadoresAnalizados.length,
    chatPublico: ultimosChatsPublicos.slice(-12).join('\n') || 'Sin mensajes recientes',
    objetivoActual: objetivoActual || 'Ninguno',
    historialPrivado: historialPrivado.slice(-8).join('\n') || 'Sin conversación activa',
    pasosRecientes: pasosRecientes.slice(-6).join(' -> ') || 'Recién conectado'
  };
}

// --- PROMPT MAESTRO ÚNICO + VISIÓN DE CAPTCHAS Y BOTONES ---
async function ejecutarCerebroMaestro(serverConfig, vista) {
  const pass = process.env.MC_PASSWORD || '12345678';
  const PROMPT_MAESTRO = `Eres el cerebro de un jugador real de Minecraft con cuenta NO-PREMIUM ("${process.env.MC_USERNAME || 'zNoxus_'}") conectado a "${serverConfig.host}" (idioma: ${serverConfig.lang.toUpperCase()}).
Lee TODO lo que aparece en pantalla antes de actuar. NUNCA mandes /login a ciegas si el servidor te está pidiendo resolver un captcha o elegir si eres premium/no-premium.

=== VISTA COMPLETA DE LA PANTALLA ===
- Coordenadas y Vida: ${vista.pos} | ${vista.vida}/20 ❤️
- Título en pantalla (Title): ${vista.tituloPantalla}
- Subtítulo en pantalla (Subtitle): ${vista.subtituloPantalla}
- Botones clicables en el chat: ${vista.botonesChat}
- Barra lateral (Scoreboard): ${vista.scoreboardTexto}
- Hotbar (Mano): ${vista.hotbarStr}
- Menú o Cofre abierto: ${vista.menuAbierto}
- Imagen de Mapa Captcha adjunta: ${vista.imagenCaptchaBase64 ? 'SÍ (MIRA LA IMAGEN ADJUNTA, LEE EL CÓDIGO/NÚMEROS Y ESCRÍBELO CON CHAT_GLOBAL)' : 'No'}
- Jugadores visibles (sin Staff ni NPCs a 0m):
${vista.jugadoresLista}
- Chat Global y mensajes del sistema recientes:
${vista.chatPublico}
- Conversación privada activa con: ${vista.objetivoActual}
- Mensajes privados recientes:
${vista.historialPrivado}
- Últimas acciones ejecutadas: ${vista.pasosRecientes}

=== REGLAS ESTRICTAS EN ORDEN DE PRIORIDAD ===
1. CAPTCHA EN IMAGEN O TEXTO: Si hay una IMAGEN DE CAPTCHA adjunta o un Title/Subtitle/Chat pidiendo escribir un código numérico o palabra (ej. "pon el siguiente código", "escribe el código"), responde con CHAT_GLOBAL enviando ÚNICAMENTE ese código exacto. ¡NO mandes /login todavía!
2. PREGUNTA PREMIUM / NO-PREMIUM: Si en el chat o en "Botones clicables en el chat" preguntan si usas cuenta premium ("[✔ Sí] [✘ No]"), elige la opción de NO-PREMIUM ("[✘ No]") ejecutando el comando exacto que aparece en "Botones clicables en el chat" (ej. "/cracked" o "/nopremium") mediante CHAT_GLOBAL.
3. REGISTRO O LOGIN: SOLO cuando el chat o el Title pida explícitamente "/register" o "/login", usa CHAT_GLOBAL con "/register ${pass} ${pass}" (si pide registrarse) o "/login ${pass}" (si pide loguearse).
4. MENÚS Y SELECTORES: Si ya estás autenticado y tienes un menú/cofre abierto, haz CLICK_MENU en la casilla de una modalidad con gente (Survival, Practice, PvP, SkyWars, BoxPvP) o en el ítem de verificación que pida el menú. Si estás en un lobby con selector en la hotbar (MODALIDADES, SERVIDORES, JUEGOS) y sin menú abierto, ábrelo con USAR_SLOT.
5. CHARLA CON JUGADORES PREMIUM ACTIVOS: Si ya estás dentro de una modalidad con jugadores activos, habla natural en minúsculas (máx 10 palabras, sin mencionar torneos ni "chill") para pedirles su Discord:
   - Si hablas con "objetivoActual", respóndele con MSG_PRIVADO (pon "capturado": true si ya te dio su Discord; "descartar": true si rechaza; o usa DUELO si pide 1v1).
   - Si no hablas con nadie, busca un jugador PREMIUM ACTIVO (que no esté AFK) y acércate con CAMINAR_A o escríbele con MSG_PRIVADO.
6. ROTACIÓN: Si llevas varios intentos y el servidor te tiene bloqueado o en un limbo vacío sin menús ni jugadores, usa CAMBIAR_SERVER.

Responde ÚNICAMENTE con un JSON válido:
{"accion":"CHAT_GLOBAL","mensaje":"codigo o comando","razon":"motivo"}
{"accion":"USAR_SLOT","slot":0,"razon":"motivo"}
{"accion":"CLICK_MENU","slot":20,"razon":"motivo"}
{"accion":"CAMINAR_A","jugador":"Nick","razon":"motivo"}
{"accion":"MSG_PRIVADO","jugador":"Nick","mensaje":"texto","capturado":false,"descartar":false,"razon":"motivo"}
{"accion":"DUELO","jugador":"Nick","solo_puno":false,"corazones":0,"razon":"motivo"}
{"accion":"CAMBIAR_SERVER","razon":"motivo"}
{"accion":"ESPERAR","razon":"motivo"}`;

  const contenidoMultipart = [{ text: PROMPT_MAESTRO }];
  if (vista.imagenCaptchaBase64) {
    contenidoMultipart.push({
      inlineData: {
        mimeType: 'image/png',
        data: vista.imagenCaptchaBase64
      }
    });
  }

  let errorUltimo = '';
  for (const modelo of ['gemini-2.5-flash', 'gemini-2.5-flash-lite']) {
    try {
      const res = await ai.models.generateContent({
        model: modelo,
        contents: contenidoMultipart,
        config: { responseMimeType: 'application/json' }
      });
      const raw = res.text.trim().replace(/^```json/i, '').replace(/^```/i, '').replace(/```$/i, '').trim();
      return JSON.parse(raw);
    } catch (err) {
      errorUltimo = err.message || 'Error API';
    }
  }

  const matchSlot = vista.hotbarStr.match(/\[Slot (\d)\][^\[]*(MODALIDADES|JUEGOS|SERVIDORES|SELECTOR|MENÚ|MENU)/i);
  if (matchSlot && vista.menuAbierto === 'Ninguno') {
    return {
      accion: 'USAR_SLOT',
      slot: parseInt(matchSlot[1], 10),
      razon: `Respaldo abriendo selector (${errorUltimo.slice(0, 35)})`
    };
  }

  return { accion: 'ESPERAR', razon: `Esperando API: ${errorUltimo.slice(0, 55)}` };
}
function ejecutarEnServidor(serverConfig) {
  return new Promise(async (resolve) => {
    infoRadar.servidor = serverConfig.host;
    estadoChatGlobal.servidor = serverConfig.host;
    estadoChatGlobal.lineasPublicas = [`--- Conectado a ${serverConfig.host} ---`];
    programarEdicionGlobal();

    await actualizarEmbedProceso({
      servidor: serverConfig.host,
      fase: '🌐 Conectando...',
      detalle: `Entrando en \`${serverConfig.version}\` (${serverConfig.lang.toUpperCase()})`,
      lecturaEntorno: 'Esperando carga del mundo...',
      jugadoresSala: 0,
      premiumsVistos: 0,
      color: COLORES.INFO
    });

    const bot = mineflayer.createBot({
      host: serverConfig.host,
      username: process.env.MC_USERNAME || 'zNoxus_',
      version: serverConfig.version,
      auth: 'offline'
    });

    botActivoMC = bot;
    bot.loadPlugin(pathfinder);
    bot.loadPlugin(pvp);

    if (bot.pvp && bot.pvp.meleeAttackRate) bot.pvp.meleeAttackRate.max = 12;
    if (bot.pvp) bot.pvp.viewDistance = 8;

    let objetivoActual = null;
    let tiempoUltimoMsgObjetivo = 0;
    let historialPrivado = [];
    let ultimosChatsPublicos = [];
    let pasosRecientes = [];
    let activo = true;
    let entroAlMundo = false;
    let terminado = false;
    let modoCombate = { activo: false, rival: null, corazonesLimite: 0, soloPuno: false };
    let timerRotacion = null;

    const estadoPantalla = {
      titulo: '',
      subtitulo: '',
      botonesChat: [],
      imagenCaptchaBase64: null
    };

    // Extraer comandos ocultos dentro de botones clicables del chat (ej. [✘ No] -> /cracked)
    function extraerComandosClickables(nodo, acc = []) {
      if (!nodo || typeof nodo !== 'object') return acc;
      if (nodo.clickEvent && nodo.clickEvent.value) {
        const textoBtn = limpiarTextoMC(nodo.text || nodo.extra || 'Botón');
        acc.push(`"${textoBtn}" ejecuta: ${nodo.clickEvent.value}`);
      }
      if (Array.isArray(nodo.extra)) {
        nodo.extra.forEach((hijo) => extraerComandosClickables(hijo, acc));
      }
      return acc;
    }

    bot.on('message', (jsonMsg) => {
      const botones = extraerComandosClickables(jsonMsg);
      if (botones.length > 0) {
        const avisoBotones = botones.join(' | ');
        estadoPantalla.botonesChat.push(avisoBotones);
        if (estadoPantalla.botonesChat.length > 6) estadoPantalla.botonesChat.shift();
        agregarLineaChatGlobal(`🔘 [Botones] ${avisoBotones}`);
      }
    });

    // Capturar títulos y subtítulos centrales (captchas de texto o /login)
    bot.on('title', (text, type) => {
      const limpio = limpiarTextoMC(text);
      if (!limpio) return;
      if (type === 'subtitle') {
        estadoPantalla.subtitulo = limpio;
        agregarLineaChatGlobal(`📺 [Subtítulo] ${limpio}`);
      } else {
        estadoPantalla.titulo = limpio;
        agregarLineaChatGlobal(`📺 [Título] ${limpio}`);
      }
    });

    // Capturar mapas de Captcha en tiempo real y convertirlos a imagen PNG
    bot._client.on('map', (packet) => {
      if (packet && packet.data && packet.data.length > 0) {
        const b64 = convertirMapaAPngBase64(packet.columns || 128, packet.rows || 128, packet.data);
        if (b64) {
          estadoPantalla.imagenCaptchaBase64 = b64;
          registrarEventoServidor('🖼️ Mapa Captcha capturado para Visión IA');
        }
      }
    });

    const trackerActividad = new Map();
    const intervaloTracker = setInterval(() => {
      if (!activo || !bot.players) return;
      for (const nick of Object.keys(bot.players)) {
        if (nick === bot.username) continue;
        const ent = bot.players[nick]?.entity;
        if (!ent) continue;
        const reg = trackerActividad.get(nick) || { seMovio: false, hablo: false, ultimaPos: null };
        if (reg.ultimaPos && reg.ultimaPos.distanceTo(ent.position) > 0.35) {
          reg.seMovio = true;
        }
        reg.ultimaPos = ent.position.clone();
        trackerActividad.set(nick, reg);
      }
    }, 1500);

    const enviarChatConRegistro = (texto) => {
      const miNick = bot.username || process.env.MC_USERNAME || 'zNoxus_';
      bot.chat(texto);
      if (texto.startsWith('/login') || texto.startsWith('/register')) {
        agregarLineaChatGlobal(`[Yo • ${miNick}]: /login ********`);
      } else {
        agregarLineaChatGlobal(`[Yo • ${miNick}]: ${texto}`);
      }
    };

    const finalizarSesion = () => {
      if (terminado) return;
      terminado = true;
      activo = false;
      botActivoMC = null;
      forzarSaltoServer = null;
      clearTimeout(timerConexion);
      clearInterval(intervaloTracker);
      if (timerRotacion) clearTimeout(timerRotacion);
      try { bot.end(); } catch (_) {}
      resolve();
    };

    forzarSaltoServer = finalizarSesion;

    const timerConexion = setTimeout(() => {
      if (!entroAlMundo && !terminado) {
        registrarEventoServidor(`Timeout 15s en ${serverConfig.host}`);
        finalizarSesion();
      }
    }, 15000);

    bot.once('spawn', async () => {
      if (terminado) return;
      entroAlMundo = true;
      clearTimeout(timerConexion);

      const minutos = parseInt(process.env.MINUTOS_POR_SERVER || '10', 10);
      timerRotacion = setTimeout(() => {
        registrarEventoServidor(`Tiempo cumplido (${minutos}m) en ${serverConfig.host}`);
        finalizarSesion();
      }, minutos * 60 * 1000);

      bot.pathfinder.setMovements(new Movements(bot));

      // Sin comandos a ciegas: esperamos 2s a que lleguen chat/títulos/mapas y la IA decide
      await actualizarEmbedProceso({
        fase: '👁️ Leyendo pantalla inicial...',
        detalle: 'Observando chat, botones y captchas antes de escribir...',
        color: COLORES.INFO
      });

      await delay(2000);
      bucleAutonomoPrincipal();
    });

    async function bucleAutonomoPrincipal() {
      let ciclosSinAvance = 0;

      while (activo) {
        try {
          if (modoCombate.activo) {
            await delay(3000);
            continue;
          }

          if (objetivoActual && Date.now() - tiempoUltimoMsgObjetivo > 45000) {
            historialPrivado.push(`💤 ${objetivoActual} no respondió en 45s. Buscando otro...`);
            await actualizarEmbedChat({ lineasChat: [...historialPrivado] });
            objetivoActual = null;
          }

          const vista = await capturarVistaCompleta(
            bot,
            estadoPantalla,
            trackerActividad,
            ultimosChatsPublicos,
            historialPrivado,
            objetivoActual,
            pasosRecientes
          );

          const orden = await ejecutarCerebroMaestro(serverConfig, vista);
          const resumenPaso = `${orden.accion}${orden.jugador ? ':' + orden.jugador : orden.slot !== undefined ? ':' + orden.slot : orden.mensaje ? ':' + orden.mensaje.slice(0, 12) : ''}`;
          pasosRecientes.push(resumenPaso);
          if (pasosRecientes.length > 10) pasosRecientes.shift();

          await actualizarEmbedProceso({
            fase: `🤖 IA: ${orden.accion}`,
            detalle: `**Razonamiento:** ${orden.razon || 'Ejecutando acción'}`,
            lecturaEntorno: `Title: ${vista.tituloPantalla} | Sub: ${vista.subtituloPantalla}\nBotones: ${vista.botonesChat}\nMenú: ${vista.menuAbierto}\nHotbar: ${vista.hotbarStr}\nActivos:\n${vista.jugadoresLista.slice(0, 300)}`,
            jugadoresSala: vista.totalValidos,
            color: COLORES.EXITO
          });

          if (orden.accion === 'USAR_SLOT' && typeof orden.slot === 'number') {
            bot.setQuickBarSlot(orden.slot);
            await delay(300);
            bot.activateItem();
            ciclosSinAvance = 0;
          } else if (orden.accion === 'CLICK_MENU' && typeof orden.slot === 'number' && bot.currentWindow) {
            try { await bot.clickWindow(orden.slot, 0, 0); } catch (_) {}
            ciclosSinAvance = 0;
          } else if (orden.accion === 'CAMINAR_A' && orden.jugador) {
            const ent = bot.players[orden.jugador]?.entity;
            if (ent) {
              const goal = new goals.GoalNear(ent.position.x, ent.position.y, ent.position.z, 3);
              bot.pathfinder.setGoal(goal);
              await bot.lookAt(ent.position.offset(0, 1.6, 0));
            }
            ciclosSinAvance = 0;
          } else if (orden.accion === 'CHAT_GLOBAL' && orden.mensaje) {
            enviarChatConRegistro(orden.mensaje);
            // Limpiar captcha/botones ya respondidos para no repetirlos
            estadoPantalla.imagenCaptchaBase64 = null;
            estadoPantalla.botonesChat = [];
            estadoPantalla.titulo = '';
            estadoPantalla.subtitulo = '';
            ciclosSinAvance = 0;
          } else if (orden.accion === 'MSG_PRIVADO' && orden.jugador && orden.mensaje) {
            const miNick = bot.username || process.env.MC_USERNAME || 'zNoxus_';
            if (objetivoActual !== orden.jugador) {
              objetivoActual = orden.jugador;
              historialPrivado = [];
            }
            contactadosGlobal.add(orden.jugador);
            tiempoUltimoMsgObjetivo = Date.now();

            enviarChatConRegistro(`/msg ${orden.jugador} ${orden.mensaje}`);
            historialPrivado.push(`[Yo • ${miNick}]: ${orden.mensaje}`);

            if (orden.capturado) {
              historialPrivado.push(`🎯 ¡DISCORD CAPTURADO DE ${orden.jugador}!`);
              await notificarCapturado(serverConfig.host, orden.jugador, historialPrivado.slice(-3).join(' | '));
              objetivoActual = null;
            } else if (orden.descartar) {
              historialPrivado.push(`❌ ${orden.jugador} descartado.`);
              objetivoActual = null;
            }

            await actualizarEmbedChat({
              servidor: serverConfig.host,
              jugadorObjetivo: `💎 ${orden.jugador}`,
              lineasChat: [...historialPrivado]
            });
            ciclosSinAvance = 0;
          } else if (orden.accion === 'DUELO' && orden.jugador) {
            iniciarDueloChill(orden.jugador, Boolean(orden.solo_puno), Number(orden.corazones || 0));
            ciclosSinAvance = 0;
          } else if (orden.accion === 'CAMBIAR_SERVER') {
            registrarEventoServidor(`IA cambió de servidor (${orden.razon || 'sin activos'})`);
            finalizarSesion();
            return;
          } else {
            ciclosSinAvance++;
            bot.look(Math.random() * 6, (Math.random() - 0.5) * 0.4);
            if (ciclosSinAvance >= 8) {
              registrarEventoServidor(`Sin actividad en ${serverConfig.host}, rotando...`);
              finalizarSesion();
              return;
            }
          }
        } catch (err) {
          console.error('Error en ciclo autónomo:', err.message);
        }

        await delay(3500);
      }
    }

    async function iniciarDueloChill(rivalNick, soloPuno, corazonesLimite) {
      await actualizarEmbedProceso({
        fase: '⚔️ Duelo en Curso',
        detalle: `Peleando con **${rivalNick}**`,
        color: COLORES.PVP
      });

      modoCombate = { activo: true, rival: rivalNick, corazonesLimite, soloPuno };
      enviarChatConRegistro(`/duel ${rivalNick}`);
      await delay(4000);

      if (soloPuno) {
        const slotVacio = bot.inventory.slots.findIndex((item, idx) => idx >= 36 && idx <= 44 && !item);
        if (slotVacio !== -1) bot.setQuickBarSlot(slotVacio - 36);
      }

      const intervaloPelea = setInterval(async () => {
        if (!modoCombate.activo || !activo) {
          bot.pvp.stop();
          clearInterval(intervaloPelea);
          return;
        }

        const entidadRival = Object.values(bot.entities).find(
          (e) => e.type === 'player' && e.username === rivalNick
        );
        if (!entidadRival) return;

        if (corazonesLimite > 0 && bot.health <= corazonesLimite * 2) {
          bot.pvp.stop();
          modoCombate.activo = false;
          const msgParada = serverConfig.lang === 'en' ? 'gg bro nice fight' : 'gg bro buena pelea';
          enviarChatConRegistro(`/msg ${rivalNick} ${msgParada}`);
          historialPrivado.push(`[Yo • ${bot.username}]: ${msgParada}`);
          await actualizarEmbedChat({ lineasChat: [...historialPrivado] });
          clearInterval(intervaloPelea);
          return;
        }

        if (!bot.pvp.target) {
          bot.pvp.attack(entidadRival);
        }
      }, 800);

      setTimeout(() => {
        if (modoCombate.activo) {
          bot.pvp.stop();
          modoCombate.activo = false;
          clearInterval(intervaloPelea);
        }
      }, 90000);
    }

    bot.on('messagestr', async (message) => {
      const limpio = limpiarTextoMC(message);
      if (!limpio) return;

      const miNick = bot.username || process.env.MC_USERNAME || 'zNoxus_';

      for (const nick of Object.keys(bot.players)) {
        if (nick !== miNick && limpio.includes(nick)) {
          const reg = trackerActividad.get(nick) || { seMovio: false, hablo: false, ultimaPos: null };
          reg.hablo = true;
          trackerActividad.set(nick, reg);
        }
      }

      if (limpio.includes(miNick) && (limpio.includes(':') || limpio.includes('>') || limpio.includes('»'))) {
        return;
      } else if (limpio.includes(':') || limpio.includes('»') || limpio.includes('>')) {
        agregarLineaChatGlobal(`💬 ${limpio}`);
        ultimosChatsPublicos.push(limpio);
        if (ultimosChatsPublicos.length > 14) ultimosChatsPublicos.shift();
      } else {
        agregarLineaChatGlobal(`⚙️ [Sistema] ${limpio}`);
        ultimosChatsPublicos.push(`[Sistema] ${limpio}`);
        if (ultimosChatsPublicos.length > 14) ultimosChatsPublicos.shift();
      }

      const esPrivadoEntrante =
        limpio.includes('->') ||
        limpio.includes('te susurra') ||
        limpio.includes('whispers') ||
        limpio.includes('► me');

      if (esPrivadoEntrante && !limpio.startsWith('(me')) {
        const remitente = Object.keys(bot.players).find((n) => n !== miNick && limpio.includes(n));
        if (remitente && !esStaffPorTexto(limpio)) {
          objetivoActual = remitente;
          tiempoUltimoMsgObjetivo = Date.now();
          historialPrivado.push(`[De ${remitente}]: ${limpio}`);
          await actualizarEmbedChat({
            servidor: serverConfig.host,
            jugadorObjetivo: `💎 ${remitente}`,
            lineasChat: [...historialPrivado]
          });
        }
      }
    });

    bot.on('death', () => {
      if (modoCombate.activo) {
        modoCombate.activo = false;
        bot.pvp.stop();
      }
    });

    bot.on('kicked', (reason) => {
      const motivoLimpio = limpiarTextoMC(reason);
      registrarEventoServidor(`Expulsado de ${serverConfig.host}: ${motivoLimpio.slice(0, 60)}`);
      finalizarSesion();
    });

    bot.on('error', (err) => {
      registrarEventoServidor(`Error en ${serverConfig.host}: ${err.message.slice(0, 50)}`);
      finalizarSesion();
    });
  });
}

process.on('uncaughtException', (err) => {
  console.error('Error no capturado:', err.message);
});

process.on('unhandledRejection', (reason) => {
  console.error('Promesa rechazada:', reason);
});

async function iniciarAgente() {
  iniciarRadarWeb(() => botActivoMC, () => infoRadar);
  await iniciarDiscordBot(() => botActivoMC, () => forzarSaltoServer);
  while (true) {
    const listaServidores = cargarServidores();
    for (const server of listaServidores) {
      await ejecutarEnServidor(server);
      await delay(3500);
    }
    registrarEventoServidor('Ronda completa, reiniciando lista...');
  }
}

iniciarAgente();
