const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const cron = require('node-cron');
const { Resend } = require('resend');
 
const app = express();
app.use(express.json());
 
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY;
const RESEND_KEY = process.env.RESEND_API_KEY;
const TWILIO_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TWILIO_WA = process.env.TWILIO_WHATSAPP_FROM;
const ADMIN_EMAIL = process.env.ADMIN_EMAIL;
const ADMIN_WA = process.env.ADMIN_WHATSAPP;
 
const resend = new Resend(RESEND_KEY);
let suscriptores = [];
let alertasEnviadas = new Set();
 
// ─── SCRAPING DIAN (URLs corregidas) ─────────────────────
async function scrapearDIAN() {
  console.log('🔍 Revisando portal DIAN...');
  const fuentes = [
    { url: 'https://www.dian.gov.co/normatividad/Paginas/Resoluciones.aspx', tipo: 'Resolución' },
    { url: 'https://www.dian.gov.co/normatividad/Paginas/Circulares.aspx', tipo: 'Circular' },
    { url: 'https://www.dian.gov.co/Paginas/default.aspx', tipo: 'Novedad DIAN' },
  ];
 
  let novedades = [];
 
  for (const fuente of fuentes) {
    try {
      const { data } = await axios.get(fuente.url, {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml',
          'Accept-Language': 'es-CO,es;q=0.9',
        },
        timeout: 20000
      });
 
      const $ = cheerio.load(data);
      const items = [];
 
      // Busca enlaces con texto relevante
      $('a, h2, h3, li').each((i, el) => {
        const texto = $(el).text().replace(/\s+/g, ' ').trim();
        const href = $(el).attr('href') || '';
        if (
          texto.length > 15 && texto.length < 250 &&
          (texto.match(/resolución|circular|decreto|plazo|vencimiento|formulario|retención|IVA|renta/i))
        ) {
          items.push({ titulo: texto, url: href, tipo: fuente.tipo });
        }
        if (items.length >= 8) return false;
      });
 
      for (const item of items) {
        const id = item.titulo.substring(0, 60).toLowerCase().replace(/\s/g, '');
        if (!alertasEnviadas.has(id)) {
          alertasEnviadas.add(id);
          novedades.push(item);
          if (novedades.length >= 3) break;
        }
      }
    } catch (err) {
      console.error(`Error scraping ${fuente.url}: ${err.message}`);
    }
  }
 
  return novedades;
}
 
// ─── RESUMIR CON IA ───────────────────────────────────────
async function resumirConIA(novedad) {
  try {
    const res = await axios.post('https://api.anthropic.com/v1/messages', {
      model: 'claude-sonnet-4-20250514',
      max_tokens: 400,
      system: `Eres NormaBot, asistente tributario colombiano especializado en normativa DIAN.
Cuando te den el título de una resolución, circular o novedad DIAN, genera un resumen práctico para contadores colombianos.
Responde EXACTAMENTE en este formato (sin markdown, sin asteriscos):
TITULO: [título corto máximo 60 caracteres]
QUE CAMBIO: [una oración clara sobre qué cambió]
IMPACTO: [qué debe hacer el contador concreto]
URGENCIA: Alta / Media / Baja`,
      messages: [{ role: 'user', content: `Resume esta novedad DIAN para contadores colombianos: "${novedad.titulo}" (Fuente: ${novedad.tipo})` }]
    }, {
      headers: {
        'x-api-key': ANTHROPIC_KEY,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json'
      },
      timeout: 20000
    });
    return res.data.content[0].text;
  } catch (err) {
    console.error('Error IA:', err.message);
    return `TITULO: ${novedad.titulo.substring(0, 60)}\nQUE CAMBIO: Nueva publicación en portal DIAN\nIMPACTO: Revisar portal DIAN para más detalles\nURGENCIA: Media`;
  }
}
 
// ─── ENVIAR EMAIL ─────────────────────────────────────────
async function enviarEmail(destinatario, resumen, novedad) {
  try {
    await resend.emails.send({
      from: 'NormaBot <alertas@normabot.co>',
      to: destinatario.email,
      subject: `⚡ NormaBot · Nueva ${novedad.tipo} DIAN`,
      html: `
        <div style="font-family:Arial,sans-serif;max-width:580px;margin:0 auto;background:#0a0a0b;color:#f4f2ee;padding:32px;border-radius:16px;">
          <div style="margin-bottom:24px;font-size:1.5rem;font-weight:800;">Norma<span style="color:#f5c800;">Bot</span></div>
          <div style="background:#1c1c1f;border:1px solid rgba(245,200,0,0.2);border-radius:12px;padding:24px;margin-bottom:20px;">
            <div style="color:#f5c800;font-size:.72rem;font-weight:700;letter-spacing:.1em;text-transform:uppercase;margin-bottom:14px;">⚡ NUEVA ${novedad.tipo.toUpperCase()} · DIAN</div>
            <pre style="white-space:pre-wrap;font-family:Arial,sans-serif;font-size:.9rem;line-height:1.8;color:#f4f2ee;margin:0;">${resumen}</pre>
          </div>
          <p style="color:#9090a0;font-size:.78rem;line-height:1.6;margin:0;">Hola ${destinatario.nombre} — Alerta generada automáticamente por NormaBot.<br>Verifica siempre en el portal oficial DIAN antes de tomar decisiones.</p>
          <div style="margin-top:20px;padding-top:16px;border-top:1px solid #2a2a2e;">
            <a href="https://normabot.co" style="color:#f5c800;font-size:.78rem;text-decoration:none;">normabot.co</a>
          </div>
        </div>`
    });
    console.log(`✅ Email enviado a ${destinatario.email}`);
  } catch (err) {
    console.error(`❌ Error email ${destinatario.email}:`, err.message);
  }
}
 
// ─── ENVIAR WHATSAPP ──────────────────────────────────────
async function enviarWhatsApp(destinatario, resumen, novedad) {
  if (!destinatario.whatsapp) return;
  try {
    const msg = `⚡ *NormaBot · ${novedad.tipo} DIAN*\n\n${resumen}\n\n_normabot.co_`;
    await axios.post(
      `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json`,
      new URLSearchParams({ From: TWILIO_WA, To: destinatario.whatsapp, Body: msg }),
      { auth: { username: TWILIO_SID, password: TWILIO_TOKEN }, timeout: 15000 }
    );
    console.log(`✅ WhatsApp enviado a ${destinatario.whatsapp}`);
  } catch (err) {
    console.error(`❌ Error WhatsApp:`, err.message);
  }
}
 
// ─── PROCESO PRINCIPAL ────────────────────────────────────
async function procesarAlertas() {
  const novedades = await scrapearDIAN();
  if (novedades.length === 0) {
    console.log('✓ Sin novedades nuevas en DIAN');
    return;
  }
  console.log(`📢 ${novedades.length} novedad(es) encontrada(s)`);
  for (const novedad of novedades) {
    const resumen = await resumirConIA(novedad);
    console.log('📝 Resumen:', resumen.substring(0, 80) + '...');
    if (ADMIN_EMAIL) await enviarEmail({ nombre: 'Admin', email: ADMIN_EMAIL }, resumen, novedad);
    if (ADMIN_WA) await enviarWhatsApp({ whatsapp: ADMIN_WA }, resumen, novedad);
    for (const sus of suscriptores) {
      await enviarEmail(sus, resumen, novedad);
      await enviarWhatsApp(sus, resumen, novedad);
      await new Promise(r => setTimeout(r, 500));
    }
  }
}
 
// ─── CRON: cada hora ──────────────────────────────────────
cron.schedule('0 * * * *', () => { console.log('⏰ Cron ejecutando...'); procesarAlertas(); });
 
// ─── ENDPOINTS ────────────────────────────────────────────
app.get('/', (req, res) => res.json({ status: '✅ NormaBot activo', suscriptores: suscriptores.length, alertasDetectadas: alertasEnviadas.size }));
 
app.post('/suscribir', (req, res) => {
  const { nombre, email, whatsapp } = req.body;
  if (!nombre || !email) return res.status(400).json({ error: 'Faltan datos' });
  if (suscriptores.find(s => s.email === email)) return res.json({ message: 'Ya estás suscrito' });
  const wa = whatsapp ? `whatsapp:+57${whatsapp.replace(/\D/g, '')}` : null;
  suscriptores.push({ nombre, email, whatsapp: wa });
  console.log(`➕ Nuevo suscriptor: ${nombre} (${email})`);
  res.json({ message: '✅ Suscrito correctamente' });
});
 
app.get('/ejecutar', async (req, res) => {
  res.json({ message: 'Ejecutando scraping...' });
  await procesarAlertas();
});
 
app.get('/suscriptores', (req, res) => res.json({ total: suscriptores.length, lista: suscriptores.map(s => ({ nombre: s.nombre, email: s.email })) }));
 
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 NormaBot corriendo en puerto ${PORT}`));

app.get('/suscriptores', (req, res) => res.json({ total: suscriptores.length, lista: suscriptores.map(s => ({ nombre: s.nombre, email: s.email })) }));

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 NormaBot corriendo en puerto ${PORT}`));
