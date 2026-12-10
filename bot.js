require('dotenv').config();
const fs = require('fs');
const http = require('http');
const mineflayer = require('mineflayer');
const { pathfinder, Movements } = require('mineflayer-pathfinder');
const pvp = require('mineflayer-pvp').plugin;
const { GoogleGenAI } = require('@google/genai');

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY });
const delay = (ms) => new Promise((res) => setTimeout(res, ms));

const cachePremium = new Map();
const contactadosGlobal = new Set();

// --- MONITOREO EN DISCORD ---
async function logDiscord(mensaje) {
  const hora = new Date().toLocaleTimeString('es-EC', { hour12: false });
  const linea = `\`[${hora}]\` ${mensaje}`;
  console.log(linea.replace(/`/g, ''));

  if (!process.env.WEBHOOK_LOGS) return;
  try {
    await fetch(process.env.WEBHOOK_LOGS, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ content: linea })
    });
  } catch (_) {}
}

async function notificarCapturado(servidor, nickMC, mensajeDiscord) {
  if (!process.env.WEBHOOK_CAPTURADOS) return;
  try {
    await fetch(process.env.WEBHOOK_CAPTURADOS, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: `🎯 **¡NUEVO CONTACTO PREMIUM!**\n**Servidor:** \`${servidor}\`\n**Nick MC:** \`${nickMC}\`\n**Mensaje:** "${mensajeDiscord}"`
      })
    });
  } catch (err) {
    await logDiscord(`⚠️ Error enviando captura a Discord: ${err.message}`);
  }
}

// --- LEER SERVERS.TXT ---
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
        version: version || '1.20.4',
        lang: lang || 'es',
        comando: comando && comando.toLowerCase() !== 'ninguno' ? comando : null
      };
    });
}

// --- VERIFICADOR PREMIUM (API MOJANG) ---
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

// --- CEREBRO IA CON RESPALDO ---
async function pensarRespuesta(nickObjetivo, historial, idioma) {
  const instrucciones = idioma === 'en'
    ? `You are a casual Minecraft player in Practice PvP looking for a chill duo to hang out and eventually add on Discord. You are DMing (/msg) ${nickObjetivo}.
Chat history:
${historial.join('\n')}

Strict rules:
1. Write like a real young gamer: lowercase, short (max 10 words), chill slang ("yo", "bro", "gg", "down", "bet").
2. NEVER mention tournaments, servers, or send links.
3. If they want to play/practice first (e.g. "sure", "1v1", "fist only", "to 5 hearts"):
   Accept naturally and add AT THE END: [DUELO:puño=true/false:corazones=NUMBER] (use 0 if no heart limit).
4. If they seem chill or after playing, ask for their Discord username ("drop ur discord so i can add u").
5. If they give their Discord username, start with [CAPTURADO] + short bye (e.g. "[CAPTURADO] bet bro adding u rn").
6. If they say no/not interested, start with [DESCARTAR] + short bye.`
    : `Eres un jugador real de Minecraft en Practice PvP buscando gente relajada (nada de tryhards) para hacer duo y conseguir su Discord. Hablas por /msg con ${nickObjetivo}.
Historial:
${historial.join('\n')}

Reglas estrictas:
1. Habla como un jugador joven real: minúsculas, corto (máximo 10 palabras), sin signos ¿ ¡, natural ("va", "dale", "bro", "gg", "xd").
2. NUNCA menciones torneos, servidores ni mandes links.
3. Si acepta jugar/practicar primero (ej. "dale", "vamos", "1v1", "a puño", "hasta 5 corazones"):
   Acepta natural y añade AL FINAL: [DUELO:puño=true/false:corazones=NUMERO] (usa 0 si no puso límite de corazones).
4. Si responde buena onda o ya jugaron, pídele su Discord ("pasa tu ds y te agrego para jugar").
5. Si ya escribió su usuario de Discord, empieza tu respuesta con [CAPTURADO] + despedida corta (ej. "[CAPTURADO] listo bro ya te mando soli").
6. Si dice que no quiere o no le interesa, empieza con [DESCARTAR] + despedida corta.`;

  try {
    const res = await ai.models.generateContent({
      model: 'gemini-2.5-flash',
      contents: instrucciones
    });
    return res.text.trim();
  } catch (_) {
    await logDiscord(`⚠️ Flash ocupado, usando respaldo Lite...`);
  }

  try {
    const resLite = await ai.models.generateContent({
      model: 'gemini-2.5-flash-lite',
      contents: instrucciones
    });
    return resLite.text.trim();
  } catch (_) {
    await logDiscord(`⚠️ APIs de Gemini sin respuesta, usando respuesta local.`);
  }

  if (idioma === 'en') {
    return historial.length <= 2 ? 'bet bro, drop ur discord so we can vc or play' : '[CAPTURADO] alright bro got it, adding u soon';
  }
  return historial.length <= 2 ? 'va bro, pasa tu ds y te agrego para coordinar' : '[CAPTURADO] listo bro ya te mando soli en un toque';
}

// --- SESIÓN EN UN SERVIDOR ---
function ejecutarEnServidor(serverConfig) {
  return new Promise(async (resolve) => {
    await logDiscord(`🌐 Conectando a **${serverConfig.host}** (${serverConfig.version})...`);

    const bot = mineflayer.createBot({
      host: serverConfig.host,
      username: process.env.MC_USERNAME || 'DuoChillBot',
      version: serverConfig.version,
      auth: 'offline'
    });

    bot.loadPlugin(pathfinder);
    bot.loadPlugin(pvp);

    if (bot.pvp && bot.pvp.meleeAttackRate) {
      bot.pvp.meleeAttackRate.max = 12;
    }
    if (bot.pvp) {
      bot.pvp.viewDistance = 8;
    }

    let objetivoActual = null;
    let historialPrivado = [];
    let activo = true;
    let modoCombate = { activo: false, rival: null, corazonesLimite: 0, soloPuno: false };

    const minutos = parseInt(process.env.MINUTOS_POR_SERVER || '10', 10);
    const timerRotacion = setTimeout(async () => {
      await logDiscord(`⏱️ Tiempo cumplido en **${serverConfig.host}**. Cambiando de server...`);
      activo = false;
      bot.quit();
      resolve();
    }, minutos * 60 * 1000);

    bot.once('spawn', async () => {
      await logDiscord(`✅ Dentro de **${serverConfig.host}**`);
      bot.pathfinder.setMovements(new Movements(bot));

      await delay(3000);
      bot.chat(`/register ${process.env.MC_PASSWORD} ${process.env.MC_PASSWORD}`);
      await delay(1500);
      bot.chat(`/login ${process.env.MC_PASSWORD}`);
      await delay(3500);

      if (serverConfig.comando) {
        await logDiscord(`➡️ Ejecutando \`${serverConfig.comando}\``);
        bot.chat(serverConfig.comando);
        await delay(4500);
      }

      bucleBusqueda();
      bucleAntiAFK();
    });

    async function bucleBusqueda() {
      while (activo) {
        if (!objetivoActual && !modoCombate.activo) {
          const candidatos = Object.keys(bot.players).filter(
            (n) => n !== bot.username && !contactadosGlobal.has(n) && !n.startsWith('CIT-')
          );

          for (const candidato of candidatos) {
            if (!activo) break;
            contactadosGlobal.add(candidato);

            const premium = await esCuentaPremium(candidato);
            if (!premium) {
              await logDiscord(`🔍 \`${candidato}\` -> ❌ No-Premium (ignorado)`);
              await delay(600);
              continue;
            }

            await logDiscord(`💎 \`${candidato}\` -> **PREMIUM**! Iniciando charla...`);
            objetivoActual = candidato;
            historialPrivado = [];

            const msgInicial = serverConfig.lang === 'en'
              ? `yo ${candidato}, looking for a chill duo to practice with, u down?`
              : `ey ${candidato}, ando buscando duo chill para practicar un rato, te pinta?`;

            bot.chat(`/msg ${candidato} ${msgInicial}`);
            historialPrivado.push(`Yo: ${msgInicial}`);
            await logDiscord(`📤 **Bot -> ${candidato}:** ${msgInicial}`);

            setTimeout(async () => {
              if (activo && objetivoActual === candidato && historialPrivado.length === 1 && !modoCombate.activo) {
                await logDiscord(`💤 \`${candidato}\` no respondió en 45s. Buscando otro...`);
                objetivoActual = null;
              }
            }, 45000);

            break;
          }
        }
        await delay(10000);
      }
    }

    async function iniciarDueloChill(rivalNick, soloPuno, corazonesLimite) {
      await logDiscord(`⚔️ **Duelo Chill** vs \`${rivalNick}\` (Puño: ${soloPuno ? 'Sí' : 'No'} | Límite: ${corazonesLimite || 'Sin límite'})`);
      modoCombate = { activo: true, rival: rivalNick, corazonesLimite, soloPuno };

      bot.chat(`/duel ${rivalNick}`);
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
          const msgParada = serverConfig.lang === 'en'
            ? `alright bro we hit ${corazonesLimite} hearts, gg`
            : `listo bro ahi quedamos a ${corazonesLimite} corazones, gg`;
          bot.chat(`/msg ${rivalNick} ${msgParada}`);
          historialPrivado.push(`Yo: ${msgParada}`);
          await logDiscord(`🛑 Parada automática a ${corazonesLimite} corazones vs \`${rivalNick}\``);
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
      if (!objetivoActual || !activo) return;

      const esDeObjetivo =
        message.includes(objetivoActual) &&
        (message.includes('->') || message.includes('te susurra') || message.includes('whispers') || message.includes('msg'));

      if (!esDeObjetivo) return;

      await logDiscord(`📥 **${objetivoActual}:** ${message}`);
      historialPrivado.push(`${objetivoActual}: ${message}`);

      await delay(2500 + Math.random() * 2500);

      const respuesta = await pensarRespuesta(objetivoActual, historialPrivado, serverConfig.lang);

      const matchDuelo = respuesta.match(/\[DUELO:puño=(true|false):corazones=(\d+)\]/);
      if (matchDuelo) {
        const textoLimpio = respuesta.replace(matchDuelo[0], '').trim();
        bot.chat(`/msg ${objetivoActual} ${textoLimpio}`);
        historialPrivado.push(`Yo: ${textoLimpio}`);
        await logDiscord(`📤 **Bot -> ${objetivoActual}:** ${textoLimpio}`);
        iniciarDueloChill(objetivoActual, matchDuelo[1] === 'true', parseInt(matchDuelo[2], 10));
        return;
      }

      if (respuesta.startsWith('[CAPTURADO]')) {
        const textoFinal = respuesta.replace('[CAPTURADO]', '').trim();
        bot.chat(`/msg ${objetivoActual} ${textoFinal}`);
        await logDiscord(`🎯 **¡CAPTURADO!** \`${objetivoActual}\` dejó su Discord.`);
        await notificarCapturado(serverConfig.host, objetivoActual, message);
        objetivoActual = null;
        modoCombate.activo = false;
      } else if (respuesta.startsWith('[DESCARTAR]')) {
        const textoFinal = respuesta.replace('[DESCARTAR]', '').trim();
        bot.chat(`/msg ${objetivoActual} ${textoFinal}`);
        await logDiscord(`❌ \`${objetivoActual}\` descartado.`);
        objetivoActual = null;
        modoCombate.activo = false;
      } else {
        bot.chat(`/msg ${objetivoActual} ${respuesta}`);
        historialPrivado.push(`Yo: ${respuesta}`);
        await logDiscord(`📤 **Bot -> ${objetivoActual}:** ${respuesta}`);
      }
    });

    bot.on('death', async () => {
      if (modoCombate.activo && objetivoActual) {
        modoCombate.activo = false;
        bot.pvp.stop();
        await delay(2500);
        const msgPost = serverConfig.lang === 'en'
          ? 'gg bro that was fun, drop ur discord so we can play more'
          : 'gg bro estuvo buena, pasa tu ds y jugamos mas seguidos';
        bot.chat(`/msg ${objetivoActual} ${msgPost}`);
        historialPrivado.push(`Yo: ${msgPost}`);
        await logDiscord(`📤 **Bot -> ${objetivoActual}:** ${msgPost}`);
      }
    });

    function bucleAntiAFK() {
      const afkInt = setInterval(() => {
        if (!activo) return clearInterval(afkInt);
        if (!modoCombate.activo) {
          bot.look(Math.random() * 3, (Math.random() - 0.5) * 0.5);
        }
      }, 9000);
    }

    bot.on('kicked', async (reason) => {
      clearTimeout(timerRotacion);
      activo = false;
      await logDiscord(`🚫 Expulsado de **${serverConfig.host}**: ${reason}`);
      resolve();
    });

    bot.on('error', async (err) => {
      clearTimeout(timerRotacion);
      activo = false;
      await logDiscord(`💥 Error en **${serverConfig.host}**: ${err.message}`);
      resolve();
    });
  });
}

// --- SERVIDOR HTTP Y ANTI-CRASH PARA RAILWAY ---
const PORT = process.env.PORT || 3000;
http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'text/plain' });
  res.end('Bot de Minecraft activo y corriendo');
}).listen(PORT, () => {
  console.log(`Servidor de estado escuchando en puerto ${PORT}`);
});

process.on('uncaughtException', async (err) => {
  console.error('Error no capturado:', err.message);
  await logDiscord(`⚠️ Error interno recuperado: ${err.message}`);
});

process.on('unhandledRejection', async (reason) => {
  console.error('Promesa rechazada:', reason);
});

// --- ARRANQUE ---
async function iniciarAgente() {
  await logDiscord('🚀 **Iniciando Agente Reclutador de Minecraft...**');
  while (true) {
    const listaServidores = cargarServidores();
    for (const server of listaServidores) {
      await ejecutarEnServidor(server);
      await delay(5000);
    }
    await logDiscord('🔄 Ronda completa terminada. Reiniciando lista de servidores...');
  }
}

iniciarAgente();
