const express = require('express');
const axios = require('axios');
const cheerio = require('cheerio');
const cron = require('node-cron');
const { Resend } = require('resend');

const app = express();
app.use(express.json());

// ─── CONFIG ───────────────────────────────────────────────
const ANTHROPIC_KEY = process.env.ANTHROPIC_API_KEY;
const RESEND_KEY = process.env.RESEND_API_KEY;
const TWILIO_SID = process.env.TWILIO_ACCOUNT_SID;
const TWILIO_TOKEN = process.env.TWILIO_AUTH_TOKEN;
const TWILIO_WA = process.env.TWILIO_WHATSAPP_FROM; // whatsapp:+14155238886
const ADMIN_EMAIL = process.env.ADMIN_EMAIL;
const ADMIN_WA = process.env.ADMIN_WHATSAPP; // tu número: whatsapp:+573001234567

const resend = new Resend(RESEND_KEY);

// ─── BASE DE SUSCRIPTORES (en memoria, luego conectas DB) ──
let suscriptores = [
  // Ejemplo: { nombre: 'Juan', email: 'juan@gmail.com', whatsapp: 'whatsapp:+573001234567' }
];

// ─── HISTORIAL para no repetir alertas ────────────────────
let alertasEnviadas = new Set();

// ─── SCRAPING DIAN ────────────────────────────────────────
async function scrapearDIAN() {
  console.log('🔍 Revisando portal DIAN...');
  const urls = [
    { url: 'https://www.dian.gov.co/normatividad/Paginas/Resoluciones_DIAN_2025.aspx', tipo: 'Resolución' },
    { url: 'https://www.dian.gov.co/normatividad/Paginas/Circulares_2025.aspx', tipo: 'Circular' },
  ];

  let novedades = [];

  for (const fuente of urls) {
    try {
      const { data } = await axios.get(fuente.url, {
        headers: { 'User-Agent': 'Mozilla/5.0 (compatible; NormaBot/1.0)' },
        timeout: 15000
      });
      const $ = cheerio.load(data);
      
      // Extrae los primeros 3 enlaces/títulos de la página
      const items = [];
      $('a').each((i, el) => {
        const texto = $(el).text().trim();
        const href = $(el).attr('href') || '';
        if (texto.length > 20 && texto.length < 300 && 
            (texto.toLowerCase().includes('resolución') || 
             texto.toLowerCase().includes('circular') ||
             texto.toLowerCase().includes('2025'))) {
          items.push({ titulo: texto, url: href, tipo: fuente.tipo });
        }
        if (items.length >= 5) return false;
      });

      // Filtra solo los nuevos
      for (const item of items) {
        const id = item.titulo.substring(0, 50);
        if (!alertasEnviadas.has(id)) {
          alertasEnviadas.add(id);
          novedades.push(item);
        }
      }
    } catch (err) {
      console.error(`Error scraping ${fuente.url}:`, err.message);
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
      system: `Eres NormaBot, asistente tributario colombiano. 
Cuando te den el título de una resolución o circular DIAN, genera un resumen breve y práctico para contadores colombianos.
Formato EXACTO de respuesta (sin markdown):
TÍTULO: [título corto máx 60 chars]
QUÉ CAMBIÓ: [1 oración clara]
IMPACTO: [qué debe hacer el contador]
URGENCIA: [Alta / Media / Baja]`,
      messages: [{ role: 'user', content: `Resume esta novedad DIAN para contadores colombianos: "${novedad.titulo}"` }]
    }, {
      headers: {
        'x-api-key': ANTHROPIC_KEY,
        'anthropic-version': '2023-06-01',
        'Content-Type': 'application/json'
      }
    });

    return res.data.content[0].text;
  } catch (err) {
    console.error('Error IA:', err.message);
    return `TÍTULO: ${novedad.titulo}\nQUÉ CAMBIÓ: Nueva publicación en portal DIAN\nIMPACTO: Revisar el portal DIAN\nURGENCIA: Media`;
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
        <div style="font-family:Arial,sans-serif;max-width:600px;margin:0 auto;background:#0a0a0b;color:#f4f2ee;padding:32px;border-radius:16px;">
          <div style="margin-bottom:24px;">
            <span style="font-size:1.4rem;font-weight:800;">Norma<span style="color:#f5c800;">Bot</span></span>
          </div>
          <div style="background:#1c1c1f;border:1px solid #2a2a2e;border-radius:12px;padding:24px;margin-bottom:20px;">
            <div style="color:#f5c800;font-size:.75rem;font-weight:700;letter-spacing:.1em;text-transform:uppercase;margin-bottom:12px;">⚡ NUEVA ${novedad.tipo.toUpperCase()} · DIAN</div>
            <pre style="white-space:pre-wrap;font-family:Arial,sans-serif;font-size:.9rem;line-height:1.7;color:#f4f2ee;margin:0;">${resumen}</pre>
          </div>
          <p style="color:#9090a0;font-size:.8rem;margin:0;">Hola ${destinatario.nombre} — Esta alerta fue generada automáticamente por NormaBot.<br>Verifica siempre en el portal oficial DIAN antes de tomar decisiones.</p>
          <div style="margin-top:20px;padding-top:20px;border-top:1px solid #2a2a2e;">
            <a href="https://normabot.co" style="color:#f5c800;font-size:.8rem;text-decoration:none;">normabot.co</a>
            <span style="color:#2a2a2e;margin:0 8px;">·</span>
            <a href="https://normabot.co/cancelar?email=${destinatario.email}" style="color:#9090a0;font-size:.8rem;text-decoration:none;">Cancelar suscripción</a>
          </div>
        </div>
      `
    });
    console.log(`✅ Email enviado a ${destinatario.email}`);
  } catch (err) {
    console.error(`Error email ${destinatario.email}:`, err.message);
  }
}

// ─── ENVIAR WHATSAPP ──────────────────────────────────────
async function enviarWhatsApp(destinatario, resumen, novedad) {
  if (!destinatario.whatsapp) return;
  try {
    const mensaje = `⚡ *NormaBot · Nueva ${novedad.tipo} DIAN*\n\n${resumen}\n\n_Verifica en el portal oficial DIAN · normabot.co_`;
    await axios.post(
      `https://api.twilio.com/2010-04-01/Accounts/${TWILIO_SID}/Messages.json`,
      new URLSearchParams({
        From: TWILIO_WA,
        To: destinatario.whatsapp,
        Body: mensaje
      }),
      { auth: { username: TWILIO_SID, password: TWILIO_TOKEN } }
    );
    console.log(`✅ WhatsApp enviado a ${destinatario.whatsapp}`);
  } catch (err) {
    console.error(`Error WhatsApp ${destinatario.whatsapp}:`, err.message);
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
    console.log('Resumen generado:', resumen);

    // Notificar al admin primero
    if (ADMIN_EMAIL) {
      await enviarEmail({ nombre: 'Admin', email: ADMIN_EMAIL }, resumen, novedad);
    }

    // Notificar a todos los suscriptores
    for (const sus of suscriptores) {
      await enviarEmail(sus, resumen, novedad);
      await enviarWhatsApp(sus, resumen, novedad);
      await new Promise(r => setTimeout(r, 500)); // pausa entre envíos
    }
  }
}

// ─── CRON: cada hora ──────────────────────────────────────
cron.schedule('0 * * * *', () => {
  console.log('⏰ Cron ejecutando...');
  procesarAlertas();
});

// ─── ENDPOINTS ────────────────────────────────────────────
app.get('/', (req, res) => {
  res.json({ 
    status: '✅ NormaBot activo', 
    suscriptores: suscriptores.length,
    alertasDetectadas: alertasEnviadas.size
  });
});

// Agregar suscriptor (lo llama tu formulario web)
app.post('/suscribir', (req, res) => {
  const { nombre, email, whatsapp } = req.body;
  if (!nombre || !email) return res.status(400).json({ error: 'Faltan datos' });
  
  const existe = suscriptores.find(s => s.email === email);
  if (existe) return res.json({ message: 'Ya estás suscrito' });

  const waFormatted = whatsapp ? `whatsapp:+57${whatsapp.replace(/\D/g,'')}` : null;
  suscriptores.push({ nombre, email, whatsapp: waFormatted });
  console.log(`➕ Nuevo suscriptor: ${nombre} (${email})`);
  res.json({ message: '✅ Suscrito correctamente' });
});

// Ejecutar manualmente (para probar)
app.get('/ejecutar', async (req, res) => {
  res.json({ message: 'Ejecutando scraping...' });
  await procesarAlertas();
});

// Ver suscriptores
app.get('/suscriptores', (req, res) => {
  res.json({ total: suscriptores.length, lista: suscriptores.map(s => ({ nombre: s.nombre, email: s.email })) });
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`🚀 NormaBot corriendo en puerto ${PORT}`));
