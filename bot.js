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

// --- CONVERSOR NATIVO DE MAPA CAPTCHA A IMAGEN PNG REAL PARA GEMINI VISION ---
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
    const raw = Buffer.alloc(h * (1 + w * 3));
    for (let y = 0; y < h; y++) {
      raw[y * (1 + w * 3)] = 0;
      for (let x = 0; x < w; x++) {
        const val = dataBytes[y * w + x] || 0;
        // Alto contraste: fondo blanco, trazos del captcha en negro/oscuro
        const color = val > 4 ? 15 : 250;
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
    ihdr[9] = 2; // RGB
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
    imagenCaptchaBase64: estadoPantalla.imagenCaptchaBase64,
    jugadoresLista: jugadoresAnalizados.slice(0, 18).join('\n') || 'Ningún jugador activo detectado',
    totalValidos: jugadoresAnalizados.length,
    chatPublico: ultimosChatsPublicos.slice(-10).join('\n') || 'Sin mensajes recientes',
    objetivoActual: objetivoActual || 'Ninguno',
    historialPrivado: historialPrivado.slice(-8).join('\n') || 'Sin conversación activa',
    pasosRecientes: pasosRecientes.slice(-6).join(' -> ') || 'Recién conectado'
  };
}

// --- PROMPT MAESTRO ÚNICO + VISIÓN MULTIMODAL ---
async function ejecutarCerebroMaestro(serverConfig, vista) {
  const PROMPT_MAESTRO = `Eres una persona real jugando Minecraft con la cuenta "${process.env.MC_USERNAME || 'zNoxus_'}" en "${serverConfig.host}" (idioma: ${serverConfig.lang.toUpperCase()}).
Ves todo lo que ocurre en tu pantalla en tiempo real (HUD, títulos centrales, menús, captchas en imagen, chat y jugadores alrededor) y decides cada movimiento paso a paso.

Tu personalidad y misión:
- Eres un jugador joven normal, relajado y sociable que entra a jugar (Survival, Practice, PvP, SkyWars, BoxPvP) para hacer amigos con cuenta PREMIUM y pedirles su Discord para jugar juntos.
- Hablas en minúsculas, corto (máximo 10 palabras), natural ("ey", "bro", "va", "gg", "yo", "bet"). Nunca suenes robótico, nunca menciones torneos ni la palabra "chill".

=== VISTA ACTUAL DE TU PANTALLA ===
- Posición y Vida: ${vista.pos} | ${vista.vida}/20 ❤️
- Texto grande en pantalla (Title/Subtitle): ${vista.tituloPantalla}
- Barra lateral (Scoreboard): ${vista.scoreboardTexto}
- Hotbar (Mano): ${vista.hotbarStr}
- Menú o Cofre abierto: ${vista.menuAbierto}
- Imagen de Mapa Captcha adjunta: ${vista.imagenCaptchaBase64 ? 'SÍ (LEE EL CÓDIGO DE LA IMAGEN Y ESCRÍBELO CON CHAT_GLOBAL)' : 'No'}
- Jugadores visibles (sin Staff ni NPCs estáticos):
${vista.jugadoresLista}
- Chat Global reciente:
${vista.chatPublico}
- Conversación privada activa con: ${vista.objetivoActual}
- Mensajes privados recientes:
${vista.historialPrivado}
- Últimas acciones que hiciste: ${vista.pasosRecientes}

Decide tu siguiente acción exacta para avanzar hacia tu objetivo:
1. Si hay una IMAGEN DE CAPTCHA adjunta o un título/chat pidiendo escribir un código numérico o palabra de verificación, usa CHAT_GLOBAL con ese código exacto.
2. Si el servidor pide autenticarse y aún no has entrado al lobby principal, puedes usar CHAT_GLOBAL con "/login ${process.env.MC_PASSWORD}".
3. Si tienes un menú/cofre abierto, haz CLICK_MENU en la casilla de una modalidad popular (Survival, Practice, PvP, SkyWars, BoxPvP) o en el ítem de verificación que pida el menú.
4. Si estás en un lobby con brújula/selector en la hotbar (MODALIDADES, SERVIDORES, JUEGOS) y sin menú abierto, ábrelo con USAR_SLOT.
5. Si ya estás con jugadores activos y hablas con alguien en privado, respóndele natural con MSG_PRIVADO (si ya te dio su Discord pon "capturado": true; si rechaza pon "descartar": true; si pide 1v1 usa DUELO).
6. Si no hablas con nadie, elige un jugador PREMIUM ACTIVO (que no sea AFK) y acércate con CAMINAR_A o escríbele un mensaje original con MSG_PRIVADO.
7. Si tras varios intentos el servidor te tiene en un limbo bloqueado sin jugadores ni menús funcionales, usa CAMBIAR_SERVER.

Responde ÚNICAMENTE con un JSON válido:
{"accion":"USAR_SLOT","slot":0,"razon":"motivo"}
{"accion":"CLICK_MENU","slot":20,"razon":"motivo"}
{"accion":"CAMINAR_A","jugador":"Nick","razon":"motivo"}
{"accion":"CHAT_GLOBAL","mensaje":"texto o comando","razon":"motivo"}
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
      fase: '🌐 Conectando en Modo Sigilo...',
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
      imagenCaptchaBase64: null
    };

    // Capturar títulos centrales (donde muchos servers muestran /login o captchas)
    bot.on('title', (text) => {
      const limpio = limpiarTextoMC(text);
      if (limpio) {
        estadoPantalla.titulo = limpio;
        agregarLineaChatGlobal(`📺 [Pantalla] ${limpio}`);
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

      // Modo sigilo: quedarse quieto 2.5s para no disparar Anti-Bot antes de loguear
      await actualizarEmbedProceso({
        fase: '🔐 Autenticando en Sigilo',
        detalle: 'Esperando carga de paquetes y enviando login...',
        color: COLORES.INFO
      });

      await delay(2500);
      enviarChatConRegistro(`/login ${process.env.MC_PASSWORD}`);
      await delay(2500);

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
          const resumenPaso = `${orden.accion}${orden.jugador ? ':' + orden.jugador : orden.slot !== undefined ? ':' + orden.slot : ''}`;
          pasosRecientes.push(resumenPaso);
          if (pasosRecientes.length > 10) pasosRecientes.shift();

          await actualizarEmbedProceso({
            fase: `🤖 IA: ${orden.accion}`,
            detalle: `**Razonamiento:** ${orden.razon || 'Ejecutando acción'}`,
            lecturaEntorno: `Pos: ${vista.pos} | Title: ${vista.tituloPantalla}\nMenú: ${vista.menuAbierto}\nHotbar: ${vista.hotbarStr}\nActivos:\n${vista.jugadoresLista.slice(0, 350)}`,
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
            estadoPantalla.imagenCaptchaBase64 = null;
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

      // Si pide registro por primera vez en el servidor, registrarlo automáticamente
      if (limpio.toLowerCase().includes('/register')) {
        enviarChatConRegistro(`/register ${process.env.MC_PASSWORD} ${process.env.MC_PASSWORD}`);
      }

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
