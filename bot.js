require('dotenv').config();
const fs = require('fs');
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
// --- CAPTURA DE PANTALLA COMPLETA PARA LA IA ---
async function capturarPantallaCompleta(bot, trackerActividad, ultimosChatsPublicos, historialPrivado, objetivoActual, pasosRecientes) {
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

  const posBot = bot.entity ? bot.entity.position : null;
  const jugadoresAnalizados = [];

  for (const nick of Object.keys(bot.players)) {
    if (nick === bot.username || nick.startsWith('CIT-')) continue;

    const infoTab = bot.players[nick];
    const displayTab = limpiarTextoMC(infoTab?.displayName || nick);
    if (esStaffPorTexto(displayTab)) continue;

    const reg = trackerActividad.get(nick) || { seMovio: false, hablo: false, ultimaPos: null };
    const entidad = infoTab?.entity;
    let distStr = 'Fuera de rango visual';
    let esNPCStatic = false;

    if (entidad && posBot) {
      const dist = posBot.distanceTo(entidad.position);
      distStr = `${Math.round(dist)}m`;
      if (dist <= 1.2 && !reg.seMovio && !reg.hablo) {
        esNPCStatic = true;
      }
    }

    if (esNPCStatic) continue;

    const estadoActividad = reg.hablo
      ? 'ACTIVO (escribió en chat)'
      : reg.seMovio
      ? 'ACTIVO (se mueve)'
      : 'QUIETO/POSIBLE AFK';

    const premium = await esCuentaPremium(nick);
    const yaHablado = contactadosGlobal.has(nick) ? 'SÍ' : 'NO';

    jugadoresAnalizados.push(
      `- ${nick} | Cuenta: ${premium ? 'PREMIUM' : 'No-Premium'} | Estado: ${estadoActividad} | Dist: ${distStr} | Ya contactado: ${yaHablado}`
    );
  }

  return {
    pos: posBot ? `${Math.round(posBot.x)}, ${Math.round(posBot.y)}, ${Math.round(posBot.z)}` : '0,0,0',
    vida: Math.round(bot.health || 20),
    hotbarStr,
    menuAbierto,
    jugadoresLista: jugadoresAnalizados.slice(0, 18).join('\n') || 'Ningún jugador activo detectado',
    totalValidos: jugadoresAnalizados.length,
    chatPublico: ultimosChatsPublicos.slice(-8).join('\n') || 'Sin mensajes recientes',
    objetivoActual: objetivoActual || 'Ninguno',
    historialPrivado: historialPrivado.slice(-8).join('\n') || 'Sin conversación activa',
    pasosRecientes: pasosRecientes.slice(-6).join(' -> ') || 'Recién conectado'
  };
}

// --- CEREBRO AUTÓNOMO: VE TODA LA PANTALLA Y DECIDE CADA ACCIÓN ---
async function cerebroAutonomoIA(serverConfig, pantalla) {
  const prompt = `Eres el cerebro autónomo de un jugador real de Minecraft (${process.env.MC_USERNAME || 'zNoxus_'}) conectado a "${serverConfig.host}" (idioma: ${serverConfig.lang.toUpperCase()}).
Controlas cada movimiento, menú y mensaje del personaje. Tu meta es navegar hasta una modalidad con gente jugando, acercarte a jugadores PREMIUM ACTIVOS (que no estén AFK ni sean NPCs), conversar de forma natural para caerles bien y conseguir su usuario de Discord.

=== LO QUE VES EN PANTALLA AHORA MISMO ===
- Coordenadas y Vida: ${pantalla.pos} | ${pantalla.vida}/20 ❤️
- Hotbar (Barra rápida): ${pantalla.hotbarStr}
- Menú o Cofre abierto en pantalla: ${pantalla.menuAbierto}
- Jugadores detectados (ya filtrados sin Staff ni NPCs a 0m):
${pantalla.jugadoresLista}
- Últimos mensajes del chat global:
${pantalla.chatPublico}
- Jugador con el que hablas en privado ahora: ${pantalla.objetivoActual}
- Historial de chat privado actual:
${pantalla.historialPrivado}
- Tus últimas acciones: ${pantalla.pasosRecientes}

=== INSTRUCCIONES DE DECISION ===
1. NAVEGACIÓN: Si tienes un menú abierto en pantalla, elige la casilla de una modalidad con gente (Survival, Practice, PvP, SkyWars, BoxPvP) con CLICK_MENU. Si estás en un lobby con brújula/selector en la hotbar y sin menú abierto, ábrelo con USAR_SLOT. Nunca repitas una acción que acaba de fallar.
2. CONVERSACIÓN ACTIVA: Si ya tienes un "objetivoActual" y te acaba de responder en el historial privado, respóndele de forma natural, corta (máx 10 palabras), en minúsculas, sin sonar a bot ni mencionar torneos ni "chill". Si te pide 1v1, acepta con DUELO. Cuando haya confianza, pídele su Discord. Si ya te dio su usuario de Discord, responde con capturado: true. Si dice que no o te ignora tras varios mensajes, pon descartar: true.
3. BUSCAR NUEVO JUGADOR: Si no hablas con nadie ahora, busca en la lista un jugador PREMIUM que esté ACTIVO (se mueve o habla) y diga "Ya contactado: NO". Si está lejos (>12m), puedes caminar hacia él con CAMINAR_A para que te vea cerca antes o al mismo tiempo de mandarle un MSG_PRIVADO original y natural.
4. AMBIENTE / CHAT GLOBAL: Si hay gente hablando en el chat global o no ves premiums cerca aún, puedes mandar un comentario corto en CHAT_GLOBAL para interactuar como un jugador real.
5. ROTACIÓN: Si no hay ningún jugador activo/premium disponible después de revisar, cambia de servidor con CAMBIAR_SERVER.

Responde ÚNICAMENTE con un objeto JSON válido (sin markdown, sin \`\`\`, sin texto extra) con una de estas estructuras:
{"accion":"USAR_SLOT","slot":0,"razon":"motivo corto"}
{"accion":"CLICK_MENU","slot":20,"razon":"motivo corto"}
{"accion":"CAMINAR_A","jugador":"Nick","razon":"motivo corto"}
{"accion":"CHAT_GLOBAL","mensaje":"texto corto","razon":"motivo corto"}
{"accion":"MSG_PRIVADO","jugador":"Nick","mensaje":"texto corto","capturado":false,"descartar":false,"razon":"motivo corto"}
{"accion":"DUELO","jugador":"Nick","solo_puno":false,"corazones":0,"razon":"motivo corto"}
{"accion":"CAMBIAR_SERVER","razon":"motivo corto"}
{"accion":"ESPERAR","razon":"motivo corto"}`;

  try {
    const res = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: prompt
    });
    const raw = res.text.trim().replace(/^```json/i, '').replace(/^```/i, '').replace(/```$/i, '').trim();
    return JSON.parse(raw);
  } catch (_) {
    try {
      const resLite = await ai.models.generateContent({
        model: 'gemini-2.5-flash-lite',
        contents: prompt
      });
      const raw = resLite.text.trim().replace(/^```json/i, '').replace(/^```/i, '').replace(/```$/i, '').trim();
      return JSON.parse(raw);
    } catch (_) {
      return { accion: 'ESPERAR', razon: 'Analizando entorno...' };
    }
  }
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

    // Rastreador continuo de movimiento y actividad para detectar AFKs y NPCs
    const trackerActividad = new Map();
    const intervaloTracker = setInterval(() => {
      if (!activo || !bot.players) return;
      for (const nick of Object.keys(bot.players)) {
        if (nick === bot.username) continue;
        const ent = bot.players[nick]?.entity;
        if (!ent) continue;
        const reg = trackerActividad.get(nick) || { seMovio: false, hablo: false, ultimaPos: null };
        if (reg.ultimaPos) {
          const desplazamiento = reg.ultimaPos.distanceTo(ent.position);
          if (desplazamiento > 0.35) {
            reg.seMovio = true;
          }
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

      await actualizarEmbedProceso({
        fase: '🔐 Autenticando en Lobby',
        detalle: 'Ejecutando movimiento inicial y `/register` / `/login`...',
        color: COLORES.INFO
      });

      await delay(1000);
      bot.setControlState('forward', true);
      bot.setControlState('jump', true);
      await delay(800);
      bot.setControlState('forward', false);
      bot.setControlState('jump', false);

      await delay(1200);
      enviarChatConRegistro(`/register ${process.env.MC_PASSWORD} ${process.env.MC_PASSWORD}`);
      await delay(1200);
      enviarChatConRegistro(`/login ${process.env.MC_PASSWORD}`);
      await delay(2500);

      bucleAutonomoPrincipal();
    });

    // --- BUCLE AUTÓNOMO DONDE LA IA VE TODO Y GUÍA PASO A PASO ---
    async function bucleAutonomoPrincipal() {
      let ciclosSinAccion = 0;

      while (activo) {
        try {
          if (modoCombate.activo) {
            await delay(3000);
            continue;
          }

          // Si el jugador objetivo no responde en 45 segundos, liberarlo automáticamente
          if (objetivoActual && Date.now() - tiempoUltimoMsgObjetivo > 45000) {
            historialPrivado.push(`💤 ${objetivoActual} no respondió en 45s. Buscando otro...`);
            await actualizarEmbedChat({ lineasChat: [...historialPrivado] });
            objetivoActual = null;
          }

          const pantalla = await capturarPantallaCompleta(
            bot,
            trackerActividad,
            ultimosChatsPublicos,
            historialPrivado,
            objetivoActual,
            pasosRecientes
          );

          const orden = await cerebroAutonomoIA(serverConfig, pantalla);
          const resumenPaso = `${orden.accion}${orden.jugador ? ':' + orden.jugador : orden.slot !== undefined ? ':' + orden.slot : ''}`;
          pasosRecientes.push(resumenPaso);
          if (pasosRecientes.length > 10) pasosRecientes.shift();

          await actualizarEmbedProceso({
            fase: `🤖 IA: ${orden.accion}`,
            detalle: `**Razonamiento:** ${orden.razon || 'Ejecutando paso'}`,
            lecturaEntorno: `Pos: ${pantalla.pos} | Menú: ${pantalla.menuAbierto}\nHotbar: ${pantalla.hotbarStr}\nActivos:\n${pantalla.jugadoresLista.slice(0, 400)}`,
            jugadoresSala: pantalla.totalValidos,
            color: COLORES.EXITO
          });

          if (orden.accion === 'USAR_SLOT' && typeof orden.slot === 'number') {
            bot.setQuickBarSlot(orden.slot);
            await delay(300);
            bot.activateItem();
            ciclosSinAccion = 0;
          } else if (orden.accion === 'CLICK_MENU' && typeof orden.slot === 'number' && bot.currentWindow) {
            try { await bot.clickWindow(orden.slot, 0, 0); } catch (_) {}
            ciclosSinAccion = 0;
          } else if (orden.accion === 'CAMINAR_A' && orden.jugador) {
            const ent = bot.players[orden.jugador]?.entity;
            if (ent) {
              const goal = new goals.GoalNear(ent.position.x, ent.position.y, ent.position.z, 3);
              bot.pathfinder.setGoal(goal);
              await bot.lookAt(ent.position.offset(0, 1.6, 0));
            }
            ciclosSinAccion = 0;
          } else if (orden.accion === 'CHAT_GLOBAL' && orden.mensaje) {
            enviarChatConRegistro(orden.mensaje);
            ciclosSinAccion = 0;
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
            ciclosSinAccion = 0;
          } else if (orden.accion === 'DUELO' && orden.jugador) {
            iniciarDueloChill(orden.jugador, Boolean(orden.solo_puno), Number(orden.corazones || 0));
            ciclosSinAccion = 0;
          } else if (orden.accion === 'CAMBIAR_SERVER') {
            registrarEventoServidor(`IA decidió cambiar de servidor (${orden.razon || 'sin activos'})`);
            finalizarSesion();
            return;
          } else {
            ciclosSinAccion++;
            // Movimiento humano sutil mientras observa
            bot.look(Math.random() * 6, (Math.random() - 0.5) * 0.4);
            if (ciclosSinAccion >= 8) {
              registrarEventoServidor(`Sin actividad en ${serverConfig.host}, rotando...`);
              finalizarSesion();
              return;
            }
          }
        } catch (err) {
          console.error('Error en ciclo autónomo:', err.message);
        }

        await delay(4500);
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

      // Registrar actividad si algún jugador escribió en el chat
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
        if (ultimosChatsPublicos.length > 12) ultimosChatsPublicos.shift();
      } else {
        agregarLineaChatGlobal(`⚙️ [Sistema] ${limpio}`);
      }

      // Detectar si cualquier jugador nos manda un /msg privado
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

    bot.on('death', async () => {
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
