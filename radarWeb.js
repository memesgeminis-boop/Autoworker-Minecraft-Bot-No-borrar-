const http = require('http');

function iniciarRadarWeb(getBotFn, getInfoFn) {
  const PORT = process.env.PORT || 8080;

  const htmlPagina = `<!DOCTYPE html>
<html lang="es">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>Radar en Vivo - Bot Minecraft</title>
<style>
  body { background:#0f1117; color:#e6edf3; font-family:system-ui,sans-serif; margin:0; padding:12px; display:flex; flex-direction:column; align-items:center; }
  h2 { margin:4px 0 8px; font-size:18px; color:#58a6ff; }
  .stats { display:flex; gap:12px; flex-wrap:wrap; justify-content:center; margin-bottom:10px; font-size:13px; background:#161b22; padding:8px 14px; border-radius:8px; border:1px solid #30363d; }
  canvas { background:#161b22; border:2px solid #30363d; border-radius:12px; max-width:100%; }
  .box { width:100%; max-width:420px; background:#161b22; border:1px solid #30363d; border-radius:8px; padding:10px; margin-top:10px; font-size:12px; }
  .titulo { font-weight:bold; color:#3fb950; margin-bottom:4px; }
</style>
</head>
<body>
  <h2>📡 Vista Radar en Vivo</h2>
  <div class="stats" id="stats">Conectando al bot...</div>
  <canvas id="radar" width="380" height="380"></canvas>
  <div class="box">
    <div class="titulo">🎒 Hotbar / Mano del Bot</div>
    <div id="hotbar">Cargando...</div>
  </div>
  <div class="box">
    <div class="titulo">👥 Jugadores Cercanos</div>
    <div id="lista">Ninguno</div>
  </div>
<script>
const canvas = document.getElementById('radar');
const ctx = canvas.getContext('2d');

async function actualizar() {
  try {
    const res = await fetch('/api/estado');
    const data = await res.json();
    document.getElementById('stats').innerHTML =
      '🌐 <b>' + data.servidor + '</b> | ❤️ ' + data.vida + '/20 | 📍 ' + data.pos;
    document.getElementById('hotbar').textContent = data.hotbar || 'Vacía';

    ctx.clearRect(0, 0, canvas.width, canvas.height);
    const cx = canvas.width / 2;
    const cy = canvas.height / 2;
    const escala = 4.5;

    // Círculos de distancia
    ctx.strokeStyle = '#21262d';
    ctx.lineWidth = 1;
    [10, 20, 30, 40].forEach(r => {
      ctx.beginPath();
      ctx.arc(cx, cy, r * escala, 0, Math.PI * 2);
      ctx.stroke();
    });

    // Ejes
    ctx.beginPath();
    ctx.moveTo(cx, 0); ctx.lineTo(cx, canvas.height);
    ctx.moveTo(0, cy); ctx.lineTo(canvas.width, cy);
    ctx.stroke();

    // Dirección de mirada del bot
    const angulo = -data.yaw - Math.PI / 2;
    ctx.strokeStyle = '#58a6ff';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.moveTo(cx, cy);
    ctx.lineTo(cx + Math.cos(angulo) * 28, cy + Math.sin(angulo) * 28);
    ctx.stroke();

    // Bot en el centro
    ctx.fillStyle = '#58a6ff';
    ctx.beginPath();
    ctx.arc(cx, cy, 6, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = '#fff';
    ctx.font = 'bold 11px sans-serif';
    ctx.fillText('TÚ (' + data.nick + ')', cx + 8, cy + 4);

    // Entidades / Jugadores alrededor
    let htmlLista = '';
    data.entidades.forEach(e => {
      const px = cx + e.dx * escala;
      const py = cy + e.dz * escala;
      if (px < 0 || px > canvas.width || py < 0 || py > canvas.height) return;

      ctx.fillStyle = e.esJugador ? '#3fb950' : '#d29922';
      ctx.beginPath();
      ctx.arc(px, py, 5, 0, Math.PI * 2);
      ctx.fill();

      ctx.fillStyle = e.esJugador ? '#7ee787' : '#e3b341';
      ctx.font = '11px sans-serif';
      ctx.fillText(e.nombre + ' (' + e.dist + 'm)', px + 7, py + 3);

      if (e.esJugador) {
        htmlLista += '• ' + e.nombre + ' (' + e.dist + 'm)<br>';
      }
    });
    document.getElementById('lista').innerHTML = htmlLista || 'Sin jugadores visibles cerca';
  } catch (e) {}
}
setInterval(actualizar, 800);
actualizar();
</script>
</body>
</html>`;

  http.createServer((req, res) => {
    if (req.url === '/api/estado') {
      const bot = getBotFn();
      const info = getInfoFn();
      if (!bot || !bot.entity) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({
          servidor: info.servidor || 'Conectando...',
          nick: process.env.MC_USERNAME || 'zNoxus_',
          vida: 20,
          pos: '0, 0, 0',
          yaw: 0,
          hotbar: 'Cargando mundo...',
          entidades: []
        }));
      }

      const pos = bot.entity.position;
      const entidades = [];
      for (const id of Object.keys(bot.entities)) {
        const ent = bot.entities[id];
        if (!ent || ent === bot.entity) continue;
        const dist = pos.distanceTo(ent.position);
        if (dist <= 40 && (ent.type === 'player' || ent.type === 'mob')) {
          const nombre = (ent.username || ent.displayName || ent.name || '').replace(/§[0-9a-fk-or]/gi, '');
          if (nombre) {
            entidades.push({
              nombre,
              esJugador: ent.type === 'player',
              dx: Math.round((ent.position.x - pos.x) * 10) / 10,
              dz: Math.round((ent.position.z - pos.z) * 10) / 10,
              dist: Math.round(dist)
            });
          }
        }
      }

      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        servidor: info.servidor,
        nick: bot.username,
        vida: Math.round(bot.health || 20),
        pos: `${Math.round(pos.x)}, ${Math.round(pos.y)}, ${Math.round(pos.z)}`,
        yaw: bot.entity.yaw || 0,
        hotbar: info.hotbar,
        entidades
      }));
    }

    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(htmlPagina);
  }).listen(PORT, () => {
    console.log(`Radar web en vivo escuchando en puerto ${PORT}`);
  });
}

module.exports = { iniciarRadarWeb };
