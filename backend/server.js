
// backend/server.js
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const xml2js = require('xml2js');
const Tesseract = require('tesseract.js');
const sharp = require('sharp');
const fs = require('fs');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 5000;

app.use(cors());
app.use(express.json({ limit: '100mb' }));
app.use(express.urlencoded({ limit: '100mb', extended: true }));

// ==========================================================
// ACCESO LOCAL RÁPIDO (1-2 OPERADORES EN SITIO)
// ==========================================================

const LOCAL_USERS = [
  {
    username: process.env.USER1_NAME || 'admin',
    password: process.env.USER1_PASS || 'admin2026'
  }
];

const activeSessions = new Set();

app.post('/api/login', (req, res) => {
  const { username, password } = req.body || {};
  const normalizedUser = String(username || '').trim().toLowerCase();

  const user = LOCAL_USERS.find(
    (u) => u.username.toLowerCase() === normalizedUser && u.password === password
  );

  if (!user) {
    return res.status(401).json({
      success: false,
      error: 'Usuario o contraseña incorrectos.'
    });
  }

  const token = crypto.randomBytes(24).toString('hex');
  activeSessions.add(token);

  return res.json({
    success: true,
    token,
    username: user.username
  });
});

function requireLocalAuth(req, res, next) {
  const authHeader = req.headers.authorization || '';
  const token = authHeader.replace(/^Bearer\s+/i, '').trim();

  if (!token || !activeSessions.has(token)) {
    return res.status(401).json({
      success: false,
      error: 'Sesión local no válida o expirada. Inicia sesión nuevamente.'
    });
  }

  return next();
}

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = './uploads';
    if (!fs.existsSync(dir)) fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    cb(null, Date.now() + '-' + file.originalname);
  }
});

// Configuración de Multer optimizada para lotes grandes de más de 1,000 archivos
const upload = multer({
  storage,
  limits: {
    fieldSize: 100 * 1024 * 1024,
    fileSize: 50 * 1024 * 1024
  }
});

// RUTA 1: Extracción de XML (CFDI 4.0) Masiva con soporte completo para múltiples conceptos
app.post('/api/xml/parse', requireLocalAuth, upload.array('xmlFiles'), async (req, res) => {
  try {
    if (!req.files || req.files.length === 0) {
      return res.status(400).json({ error: 'No se recibieron archivos XML válidos.' });
    }

    const parser = new xml2js.Parser({ explicitArray: false, ignoreAttrs: false });
    const extractedData = [];

    for (const file of req.files) {
      try {
        const xmlContent = fs.readFileSync(file.path, 'utf8');
        const result = await parser.parseStringPromise(xmlContent);

        const comprobante = result['cfdi:Comprobante'] || result['Comprobante'] || {};
        const emisor = comprobante['cfdi:Emisor'] || comprobante['Emisor'] || {};
        const receptor = comprobante['cfdi:Receptor'] || comprobante['Receptor'] || {};
        const conceptosRaw = comprobante['cfdi:Conceptos']?.['cfdi:Concepto'] || comprobante['Conceptos']?.['Concepto'] || [];
        const conceptosList = Array.isArray(conceptosRaw) ? conceptosRaw : [conceptosRaw];

        // Extraer el detalle individual de todos los conceptos del XML
        const conceptosDetalle = conceptosList
          .map((c) => {
            const attrs = c['$'] || c || {};
            const descripcion = (attrs.Descripcion || attrs.descripcion || '').trim();
            if (!descripcion) return null;

            return {
              cantidad: attrs.Cantidad || '1',
              unidad: attrs.ClaveUnidad || attrs.Unidad || '',
              descripcion,
              valorUnitario: parseFloat(attrs.ValorUnitario || 0),
              importe: parseFloat(attrs.Importe || 0)
            };
          })
          .filter(Boolean);

        // Construir texto consolidado con todos los conceptos (numerados si hay más de 1)
        const conceptosText = conceptosDetalle.length > 1
          ? conceptosDetalle.map((item, idx) => `${idx + 1}. ${item.descripcion} ($${item.importe.toFixed(2)})`).join(' | ')
          : (conceptosDetalle[0]?.descripcion || 'Sin descripción');

        const now = new Date();
        const fechaExtraccionFormatted = now.toLocaleString('es-MX', {
          year: 'numeric',
          month: '2-digit',
          day: '2-digit',
          hour: '2-digit',
          minute: '2-digit',
          second: '2-digit',
          hour12: true
        });

        extractedData.push({
          id: file.filename,
          uuid: comprobante['cfdi:Complemento']?.['tfd:TimbreFiscalDigital']?.['$']?.UUID || 'N/A',
          folio: comprobante['$']?.Folio || 'S/N',
          fechaEmision: comprobante['$']?.Fecha || 'N/A',
          fechaExtraccion: fechaExtraccionFormatted,
          emisorRfc: emisor['$']?.Rfc || 'N/A',
          emisorNombre: emisor['$']?.Nombre || 'N/A',
          receptorRfc: receptor['$']?.Rfc || 'N/A',
          receptorNombre: receptor['$']?.Nombre || 'N/A',
          subtotal: parseFloat(comprobante['$']?.SubTotal || 0),
          total: parseFloat(comprobante['$']?.Total || 0),
          concepto: conceptosText,
          conceptosDetalle
        });
      } catch (fileErr) {
        console.error(`Error leyendo el archivo individual ${file.originalname}:`, fileErr);
      } finally {
        if (fs.existsSync(file.path)) {
          fs.unlinkSync(file.path);
        }
      }
    }

    res.json({ success: true, data: extractedData });
  } catch (error) {
    console.error('Error en procesamiento masivo XML:', error);
    res.status(500).json({ error: 'Fallo al procesar el lote de comprobantes XML.' });
  }
});


// ==========================================================
// RUTA 2: OCR DE INE V3 - RECONOCIMIENTO POR REGIONES
// ==========================================================

// Configuración de regiones relativas de la credencial.
// Formato: [izquierda, arriba, derecha, abajo]
// Los valores representan porcentajes entre 0 y 1.

const INE_REGIONS = {

  nombreBeneficiario: {
    box: [0.335, 0.367, 0.650, 0.495],
    psm: '6',
    whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZÁÉÍÓÚÜÑ -'
  },

  domicilio: {
    box: [0.333, 0.598, 0.690, 0.725],
    psm: '6',
    whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZÁÉÍÓÚÜÑ0123456789 .,/#-'
  },

  claveElector: {
    box: [0.529, 0.742, 0.785, 0.788],
    psm: '7',
    whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  },

  curp: {
    box: [0.330, 0.835, 0.665, 0.882],
    psm: '7',
    whitelist: 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789'
  },

  fechaNacimiento: {
    box: [0.328, 0.927, 0.480, 0.977],
    psm: '7',
    whitelist: '0123456789/'
  },

  anioRegistro: {
    box: [0.694, 0.835, 0.840, 0.882],
    psm: '7',
    whitelist: '0123456789 '
  },

  seccion: {
    box: [0.575, 0.928, 0.675, 0.975],
    psm: '7',
    whitelist: '0123456789'
  },

  vigencia: {
    box: [0.692, 0.928, 0.835, 0.975],
    psm: '7',
    whitelist: '0123456789- '
  },

  sexo: {
    box: [0.927, 0.322, 0.960, 0.373],
    psm: '7',
    whitelist: 'HM'
  }

};

// ==========================================================
// REGIONES INDIVIDUALES PARA NOMBRE Y DOMICILIO
// ==========================================================

const INE_TEXT_LINES = {

  nombreBeneficiario: [

    [0.329, 0.369, 0.700, 0.410],

    [0.329, 0.410, 0.700, 0.451],

    [0.329, 0.451, 0.700, 0.494]

  ],

  domicilio: [

    [0.329, 0.599, 0.775, 0.640],

    [0.329, 0.640, 0.775, 0.682],

    [0.329, 0.682, 0.775, 0.724]

  ]

};

// ==========================================================
// CONFIGURACIÓN GENERAL
// ==========================================================

const INE_MIN_CONFIDENCE = 45;

// Mantener desactivado en producción.
// Solo imprime confianza y estado de los campos.
const INE_DEBUG = true;

// ==========================================================
// OCR V4.0 - DETECCIÓN DINÁMICA DE ETIQUETAS
// ==========================================================

const INE_DYNAMIC_DEBUG = true;

const INE_LABELS = {

  nombreBeneficiario: [
    'NOMBRE'
  ],

  domicilio: [
    'DOMICILIO'
  ],

  claveElector: [
    'CLAVE DE ELECTOR',
    'CLAVE ELECTOR'
  ],

  curp: [
    'CURP'
  ],

  fechaNacimiento: [
    'FECHA DE NACIMIENTO',
    'FECHA NACIMIENTO'
  ],

  anioRegistro: [
    'AÑO DE REGISTRO',
    'AÑO REGISTRO'
  ],

  seccion: [
    'SECCION'
  ],

  vigencia: [
    'VIGENCIA'
  ],

  sexo: [
    'SEXO'
  ]

};

// ==========================================================
// LIMPIEZA GENERAL DE TEXTO
// ==========================================================

function ineCleanText(text) {

  return String(text || '')
    .normalize('NFC')
    .toUpperCase()
    .replace(/\r/g, '')
    .replace(/[|_~^*©®]/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .trim();

}

// ==========================================================
// LIMPIEZA DE NOMBRE
// ==========================================================

function ineCleanName(text) {

  const lines = ineCleanText(text)
    .split('\n')
    .map(line => line
      .replace(/\bNOMBRE\b/g, '')
      .replace(/[^A-ZÁÉÍÓÚÜÑ '\-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    )
    .filter(line => line.length >= 2);

  const name = lines.join(' ').trim();

  if (name.length < 5) return '';

  if (name.split(' ').length < 2) return '';

  return name;

}

// ==========================================================
// LIMPIEZA DE DOMICILIO
// ==========================================================

function ineCleanAddress(text) {

  const lines = ineCleanText(text)
    .split('\n')
    .map(line => line
      .replace(/\bDOMICILIO\b/g, '')
      .replace(/[^A-ZÁÉÍÓÚÜÑ0-9\s.,/#\-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
    )
    .filter(line => line.length >= 3);

  return lines.join('\n').trim();

}

// ==========================================================
// CORRECCIÓN CONTEXTUAL DE IDENTIFICADORES
// ==========================================================

function ineNormalizeCode(text, mask) {

  const value = ineCleanText(text)
    .replace(/[^A-Z0-9]/g, '');

  if (value.length !== mask.length) {
    return '';
  }

  const letterMap = {
    '0': 'O',
    '1': 'I',
    '2': 'Z',
    '5': 'S',
    '6': 'G',
    '8': 'B'
  };

  const numberMap = {
    O: '0',
    Q: '0',
    D: '0',
    I: '1',
    L: '1',
    Z: '2',
    S: '5',
    G: '6',
    B: '8'
  };

  let result = '';

  for (let i = 0; i < mask.length; i++) {

    let char = value[i];

    if (mask[i] === 'L') {

      char = letterMap[char] || char;

      if (!/^[A-Z]$/.test(char)) return '';

    } else if (mask[i] === 'D') {

      char = numberMap[char] || char;

      if (!/^\d$/.test(char)) return '';

    } else if (mask[i] === 'S') {

      if (!/^[HM]$/.test(char)) return '';

    } else if (mask[i] === 'A') {

      if (!/^[A-Z0-9]$/.test(char)) return '';

    }

    result += char;

  }

  return result;

}

// ==========================================================
// VALIDACIÓN DE FECHAS
// ==========================================================

function ineValidDate(day, month, year) {

  day = Number(day);
  month = Number(month);
  year = Number(year);

  if (year < 1900) return false;

  const date = new Date(
    Date.UTC(year, month - 1, day)
  );

  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day &&
    date <= new Date()
  );

}

function ineCleanDate(text) {

  const digits = String(text || '')
    .replace(/\D/g, '');

  if (digits.length !== 8) return '';

  const day = digits.slice(0, 2);
  const month = digits.slice(2, 4);
  const year = digits.slice(4, 8);

  if (!ineValidDate(day, month, year)) {
    return '';
  }

  return `${day}/${month}/${year}`;

}

// ==========================================================
// VALIDACIÓN DE CURP
// ==========================================================

function ineCleanCURP(text) {

  const curp = ineNormalizeCode(
    text,
    'LLLLDDDDDDSLLLLLAD'
  );

  if (!curp) return '';

  const pattern =
    /^[A-Z]{4}\d{6}[HM][A-Z]{5}[A-Z0-9]\d$/;

  if (!pattern.test(curp)) return '';

  const estados = [
    'AS', 'BC', 'BS', 'CC', 'CL',
    'CM', 'CS', 'CH', 'DF', 'DG',
    'GT', 'GR', 'HG', 'JC', 'MC',
    'MN', 'MS', 'NT', 'NL', 'OC',
    'PL', 'QT', 'QR', 'SP', 'SL',
    'SR', 'TC', 'TS', 'TL', 'VZ',
    'YN', 'ZS', 'NE'
  ];

  if (!estados.includes(curp.slice(11, 13))) {
    return '';
  }

  const yy = curp.slice(4, 6);
  const mm = curp.slice(6, 8);
  const dd = curp.slice(8, 10);

  const century = /^\d$/.test(curp[16])
    ? '19'
    : '20';

  if (!ineValidDate(dd, mm, century + yy)) {
    return '';
  }

  // Validación del dígito verificador de la CURP.
  const dictionary =
    '0123456789ABCDEFGHIJKLMNÑOPQRSTUVWXYZ';

  let sum = 0;

  for (let i = 0; i < 17; i++) {

    const index = dictionary.indexOf(curp[i]);

    if (index < 0) return '';

    sum += index * (18 - i);

  }

  const checkDigit = (10 - (sum % 10)) % 10;

  if (Number(curp[17]) !== checkDigit) {
    return '';
  }

  return curp;

}

// ==========================================================
// VALIDACIÓN DE CLAVE DE ELECTOR
// ==========================================================

function ineCleanElectorKey(text) {

  const clave = ineNormalizeCode(
    text,
    'LLLLLLDDDDDDDDSDDD'
  );

  if (!clave) return '';

  return /^[A-Z]{6}\d{8}[HM]\d{3}$/.test(clave)
    ? clave
    : '';

}

// ==========================================================
// VALIDACIÓN DEL AÑO DE REGISTRO
// ==========================================================

function ineCleanRegistration(text) {

  const digits = String(text || '')
    .replace(/\D/g, '');

  if (![4, 6].includes(digits.length)) {
    return '';
  }

  const year = digits.slice(0, 4);

  if (
    Number(year) < 1900 ||
    Number(year) > new Date().getFullYear()
  ) {
    return '';
  }

  return year;

}

// ==========================================================
// VALIDACIÓN DE SECCIÓN
// ==========================================================

function ineCleanSection(text) {

  const value = String(text || '')
    .replace(/\s/g, '');

  if (!/^\d{4}$/.test(value)) return '';

  if (value === '0000') return '';

  return value;

}

// ==========================================================
// VALIDACIÓN DE VIGENCIA
// ==========================================================

function ineCleanValidity(text) {

  const digits = String(text || '')
    .replace(/\D/g, '');

  const maxYear = new Date().getFullYear() + 15;

  if (digits.length === 8) {

    const start = Number(digits.slice(0, 4));
    const end = Number(digits.slice(4, 8));

    if (
      start >= 1900 &&
      end > start &&
      end <= maxYear &&
      end - start <= 15
    ) {
      return `${start}-${end}`;
    }

  }

  if (digits.length === 4) {

    const year = Number(digits);

    if (year >= 1900 && year <= maxYear) {
      return digits;
    }

  }

  return '';

}

// ==========================================================
// VALIDACIÓN DE SEXO
// ==========================================================

function ineCleanSex(text) {

  const value = ineCleanText(text)
    .replace(/\s/g, '');

  return /^[HM]$/.test(value) ? value : '';

}

// ==========================================================
// SELECTOR DE VALIDADORES
// ==========================================================

const INE_VALIDATORS = {

  nombreBeneficiario: ineCleanName,
  domicilio: ineCleanAddress,
  claveElector: ineCleanElectorKey,
  curp: ineCleanCURP,
  fechaNacimiento: ineCleanDate,
  anioRegistro: ineCleanRegistration,
  seccion: ineCleanSection,
  vigencia: ineCleanValidity,
  sexo: ineCleanSex

};

// ==========================================================
// RECORTAR REGIÓN DE LA CREDENCIAL
// ==========================================================

async function ineCropRegion(
  buffer,
  width,
  height,
  box
) {

  const [x1, y1, x2, y2] = box;

  const left = Math.floor(width * x1);
  const top = Math.floor(height * y1);

  const right = Math.min(
    width,
    Math.ceil(width * x2)
  );

  const bottom = Math.min(
    height,
    Math.ceil(height * y2)
  );

  return sharp(buffer)
    .extract({
      left,
      top,
      width: right - left,
      height: bottom - top
    })
    .png()
    .toBuffer();

}

// ==========================================================
// PREPROCESAMIENTO INDIVIDUAL DE CADA CAMPO
// ==========================================================

async function inePrepareRegion(buffer, mode = 0, field = '') {

  const metadata = await sharp(buffer).metadata();

  const isTextField =
    field === 'nombreBeneficiario' ||
    field === 'domicilio';

  const targetWidth = Math.min(
    2400,
    Math.max(
      300,
      metadata.width * (isTextField ? 3 : 2)
    )
  );

  let pipeline = sharp(buffer)
    .grayscale()
    .resize({
      width: targetWidth,
      kernel: sharp.kernel.lanczos3
    });

  if (isTextField) {

    // Tratamiento especial para nombre y domicilio.

    if (mode === 0) {

      pipeline = pipeline
        .median(3)
        .normalize()
        .linear(1.4, -30);

    } else if (mode === 1) {

      pipeline = pipeline
        .normalize()
        .threshold(115);

    } else {

      pipeline = pipeline
        .median(3)
        .normalize()
        .threshold(140);

    }

  } else {

    // Mantener el procesamiento original de V3
    // para los campos estructurados.

    if (mode === 0) {

      pipeline = pipeline
        .normalize()
        .sharpen();

    } else if (mode === 1) {

      pipeline = pipeline
        .median(3)
        .normalize();

    } else {

      pipeline = pipeline
        .normalize()
        .linear(1.3, -25);

    }

  }

  return pipeline
    .extend({
      top: 20,
      bottom: 20,
      left: 20,
      right: 20,
      background: '#FFFFFF'
    })
    .png()
    .toBuffer();

}


// ==========================================================
// OCR V3.2 - RECONOCIMIENTO INDIVIDUAL POR LÍNEAS
// ==========================================================


async function inePrepareTextLine(buffer, mode = 0) {

  // ========================================================
  // 1. CONVERTIR A ESCALA DE GRISES
  // ========================================================

  const gray = await sharp(buffer)
    .grayscale()
    .normalize()
    .png()
    .toBuffer();

  // ========================================================
  // 2. UMBRALES DE BINARIZACIÓN
  // ========================================================

  const thresholds = [
    115,
    100,
    105,
    110,
    120,
    125,
    130
  ];

  const threshold = thresholds[mode] || 115;

  // ========================================================
  // 3. REDUCIR RUIDO Y BINARIZAR
  // ========================================================

  const binary = await sharp(gray)
    .threshold(threshold)
    .png()
    .toBuffer();

  // ========================================================
  // 4. ELIMINAR MÁRGENES BLANCOS
  // ========================================================

  let trimmed;

  try {

    trimmed = await sharp(binary)
      .trim({
        background: '#FFFFFF',
        threshold: 15
      })
      .png()
      .toBuffer();

  } catch (_) {

    trimmed = binary;

  }

  // ========================================================
  // 5. COMPROBAR DIMENSIONES
  // ========================================================

  const metadata = await sharp(trimmed).metadata();

  if (
    metadata.width < 10 ||
    metadata.height < 8
  ) {

    trimmed = binary;

  }

  // ========================================================
  // 6. AMPLIAR TEXTO Y AGREGAR MÁRGENES
  // ========================================================

  return sharp(trimmed)
    .resize({
      height: 100,
      kernel: sharp.kernel.nearest
    })
    .extend({
      top: 25,
      bottom: 25,
      left: 30,
      right: 30,
      background: '#FFFFFF'
    })
    .png()
    .toBuffer();

}


// ==========================================================
// LIMPIEZA INDIVIDUAL DE LÍNEAS
// ==========================================================

function ineCleanTextLine(text, field) {

  let value = String(text || '')
    .normalize('NFC')
    .toUpperCase()
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (field === 'nombreBeneficiario') {

    value = value
      .replace(/\bNOMBRE\b/g, '')
      .replace(/[^A-ZÁÉÍÓÚÜÑ '\-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (value.length < 2) return '';

  } else if (field === 'domicilio') {

    // Rechazar etiquetas pertenecientes a otros campos.

    const normalized = ineNormalizeLabel(value);

    if (
      /\b(CLAVE DE ELECTOR|CLAVE ELECTOR|CURP|FECHA DE NACIMIENTO|VIGENCIA|SECCION|ANO DE REGISTRO|SEXO)\b/
        .test(normalized)
    ) {

      return '';

    }

    value = value
      .replace(/\bDOMICILIO\b/g, '')
      .replace(/[^A-ZÁÉÍÓÚÜÑ0-9 .,/#\-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (value.length < 3) return '';

  }

  return value;

}


// ==========================================================
// NORMALIZACIÓN PARA COMPARAR LECTURAS
// ==========================================================

function ineCompareTextLine(text) {

  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/\s+/g, ' ')
    .trim();

}

// ==========================================================
// RECONOCER UNA SOLA LÍNEA
// ==========================================================

async function ineReadSingleLine(
  worker,
  base,
  width,
  height,
  field,
  box,
  lineIndex
) {

  const crop = await ineCropRegion(
    base,
    width,
    height,
    box
  );

  await worker.setParameters({

    tessedit_pageseg_mode: '7',

    tessedit_char_whitelist: '',

    preserve_interword_spaces: '0',

    user_defined_dpi: '300'

  });

  const candidates = [];

  // Probar cuatro tratamientos diferentes.
  for (let mode = 0; mode < 7; mode++) {

    const image = await inePrepareTextLine(
      crop,
      mode
    );

    const { data } = await worker.recognize(image);

    const value = ineCleanTextLine(
      data.text,
      field
    );

    const confidence =
      Number(data.confidence) || 0;

    if (INE_DEBUG) {

      const thresholds = [
        115, 100, 105, 110, 120, 125, 130
      ];

      console.log(
        `[INE] ${field} | ` +
        `Línea ${lineIndex + 1} | ` +
        `Umbral: ${thresholds[mode]} | ` +
        `Confianza: ${confidence.toFixed(1)}% | ` +
        `Caracteres: ${value.length} | ` +
        `Palabras: ${value ? value.split(/\s+/).length : 0}`
      );

    }

    // ==========================================================
    // DIAGNÓSTICO TEMPORAL DE MUNICIPIO Y ESTADO
    // ==========================================================

    if (
      INE_DEBUG &&
      field === 'domicilio' &&
      lineIndex === 2
    ) {

      const thresholds = [
        115, 100, 105, 110, 120, 125, 130
      ];

      console.log(
        `[INE DEBUG] Umbral ${thresholds[mode]} | ` +
        `Texto: "${value}" | ` +
        `Confianza: ${confidence.toFixed(1)}%`
      );

    }

    if (value && confidence >= 45) {

      candidates.push({
        value,
        confidence
      });

    }

  }

  // No se encontró ninguna lectura utilizable.
  if (!candidates.length) {

    return {
      value: '',
      confidence: 0,
      conflict: false,
      review: true
    };

  }

  // ========================================================
  // AGRUPAR LECTURAS COINCIDENTES
  // ========================================================

  const groups = new Map();

  for (const candidate of candidates) {

    const key = ineCompareTextLine(
      candidate.value
    );

    if (!groups.has(key)) {

      groups.set(key, {
        value: candidate.value,
        count: 0,
        confidence: 0,
        totalConfidence: 0
      });

    }

    const group = groups.get(key);

    group.count++;
    group.totalConfidence += candidate.confidence;

    if (candidate.confidence > group.confidence) {

      group.value = candidate.value;
      group.confidence = candidate.confidence;

    }

  }


  // ========================================================
  // SELECCIÓN PONDERADA DE CANDIDATOS V3.5
  // ========================================================

  const useWeightedSelection =
    field === 'domicilio' &&
    lineIndex === 2;

  const ranked = [...groups.values()]
    .map(group => {

      const averageConfidence =
        group.totalConfidence / group.count;

      const frequency =
        (group.count / candidates.length) * 100;

      const score =
        (averageConfidence * 0.50) +
        (group.confidence * 0.30) +
        (frequency * 0.20);

      return {
        ...group,
        averageConfidence,
        frequency,
        score
      };

    })
    .sort((a, b) => {

      if (useWeightedSelection) {

        return (
          b.score - a.score ||
          b.confidence - a.confidence
        );

      }

      // Conservar el criterio original para
      // el nombre y las demás líneas del domicilio.

      return (
        b.count - a.count ||
        b.confidence - a.confidence
      );

    });


  const best = ranked[0];

  const second = ranked[1];

  // ==========================================================
  // DIAGNÓSTICO DE SELECCIÓN DE LECTURAS
  // ==========================================================

  if (
    INE_DEBUG &&
    field === 'domicilio' &&
    lineIndex === 2
  ) {

    console.log(
      '[INE DEBUG] Candidatos de municipio y estado:'
    );

    console.table(
      ranked.map(candidate => ({
        texto: candidate.value,
        coincidencias: candidate.count,
        confianza: candidate.confidence
      }))
    );

  }

  const conflict = ranked.length > 1;

  // ========================================================
  // VALIDACIÓN DE SELECCIÓN PONDERADA V3.5
  // ========================================================

  if (useWeightedSelection) {

    const difference = second
      ? best.score - second.score
      : best.score;

    if (INE_DEBUG) {

      console.table(
        ranked.map((candidate, index) => ({
          candidato: index + 1,
          coincidencias: candidate.count,
          confianzaMaxima: candidate.confidence,
          confianzaPromedio:
            candidate.averageConfidence.toFixed(2),
          puntuacion:
            candidate.score.toFixed(2)
        }))
      );

    }

    if (
      best.count >= 2 &&
      best.averageConfidence >= 80 &&
      best.confidence >= 85 &&
      difference >= 3
    ) {

      console.log(
        '[INE] Municipio y estado: ' +
        'selección ponderada aceptada.'
      );

      return {
        value: best.value,
        confidence: best.confidence,
        conflict,
        review:
          conflict ||
          best.averageConfidence < 85
      };

    }

    // Evitar seleccionar arbitrariamente un resultado
    // cuando las puntuaciones son demasiado similares.

    console.log(
      '[INE] Municipio y estado: ' +
      'selección ponderada no concluyente.'
    );

    return {
      value: '',
      confidence: best.confidence,
      conflict,
      review: true
    };

  }

  // ========================================================
  // CASO 1: EXISTEN LECTURAS COINCIDENTES
  // ========================================================

  if (
    best.count >= 2 &&
    (!second || best.count > second.count)
  ) {

    return {
      value: best.value,
      confidence: best.confidence,
      conflict,
      review:
        conflict ||
        best.confidence < 80
    };

  }

  // ========================================================
  // CASO 2: UNA LECTURA DESTACA POR SU CONFIANZA
  // ========================================================

  const byConfidence = [...ranked].sort(
    (a, b) => b.confidence - a.confidence
  );

  const strongest = byConfidence[0];

  const alternative = byConfidence[1];

  const difference = alternative
    ? strongest.confidence - alternative.confidence
    : strongest.confidence;

  if (
    strongest.confidence >= 85 &&
    difference >= 10
  ) {

    // Se devuelve como propuesta de captura,
    // pero requiere confirmación manual.

    return {
      value: strongest.value,
      confidence: strongest.confidence,
      conflict,
      review: true
    };

  }

  // ========================================================
  // CASO 3: NO EXISTE UN RESULTADO SUFICIENTEMENTE CLARO
  // ========================================================

  return {
    value: '',
    confidence: strongest.confidence,
    conflict,
    review: true
  };

}

// ==========================================================
// CATÁLOGO DE ENTIDADES FEDERATIVAS
// ==========================================================

const INE_ESTADOS = [

  'AGUASCALIENTES',
  'BAJA CALIFORNIA',
  'BAJA CALIFORNIA SUR',
  'CAMPECHE',
  'CHIAPAS',
  'CHIHUAHUA',
  'CIUDAD DE MEXICO',
  'COAHUILA',
  'COLIMA',
  'DURANGO',
  'GUANAJUATO',
  'GUERRERO',
  'HIDALGO',
  'JALISCO',
  'MEXICO',
  'MICHOACAN',
  'MORELOS',
  'NAYARIT',
  'NUEVO LEON',
  'OAXACA',
  'PUEBLA',
  'QUERETARO',
  'QUINTANA ROO',
  'SAN LUIS POTOSI',
  'SINALOA',
  'SONORA',
  'TABASCO',
  'TAMAULIPAS',
  'TLAXCALA',
  'VERACRUZ',
  'YUCATAN',
  'ZACATECAS'

];


// ==========================================================
// DISTANCIA DE LEVENSHTEIN
// ==========================================================

function ineLevenshtein(a, b) {

  const matrix = Array.from(
    { length: a.length + 1 },
    () => Array(b.length + 1).fill(0)
  );

  for (let i = 0; i <= a.length; i++) {

    matrix[i][0] = i;

  }

  for (let j = 0; j <= b.length; j++) {

    matrix[0][j] = j;

  }

  for (let i = 1; i <= a.length; i++) {

    for (let j = 1; j <= b.length; j++) {

      const cost =
        a[i - 1] === b[j - 1] ? 0 : 1;

      matrix[i][j] = Math.min(

        matrix[i - 1][j] + 1,

        matrix[i][j - 1] + 1,

        matrix[i - 1][j - 1] + cost

      );

    }

  }

  return matrix[a.length][b.length];

}

// ==========================================================
// CORRECCIÓN CONTROLADA DEL ESTADO
// ==========================================================

function ineCorrectState(line) {

  const original = String(line || '').trim();

  const normalized = original
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase();

  const words = normalized.split(/\s+/);

  const matches = [];

  // Probar estados de hasta cuatro palabras.

  for (
    let count = 1;
    count <= Math.min(4, words.length);
    count++
  ) {

    const suffix = words
      .slice(-count)
      .join(' ');

    const candidate = suffix
      .replace(/[.,]+$/g, '');

    for (const estado of INE_ESTADOS) {

      const distance = ineLevenshtein(
        candidate,
        estado
      );

      matches.push({
        estado,
        distance,
        count
      });

    }

  }

  matches.sort(
    (a, b) => a.distance - b.distance
  );

  const best = matches[0];
  const second = matches[1];

  // ==========================================================
  // DIAGNÓSTICO DEL CATÁLOGO DE ESTADOS
  // ==========================================================

  if (INE_DEBUG) {

    console.log(
      '[INE DEBUG] Texto recibido por el catálogo:',
      original
    );

    console.table(matches.slice(0, 3));

  }

  // Si ya coincide, conservar el texto original.

  if (!best || best.distance === 0) {

    return {
      value: original,
      corrected: false
    };

  }

  // Corregir únicamente un carácter y evitar
  // coincidencias ambiguas.

  if (
    best.distance !== 1 ||
    (second && second.distance === best.distance)
  ) {

    return {
      value: original,
      corrected: false
    };

  }

  const originalWords = original.split(/\s+/);

  const prefix = originalWords
    .slice(0, -best.count)
    .join(' ');

  // Debe existir un municipio antes del estado.

  if (!prefix) {

    return {
      value: original,
      corrected: false
    };

  }

  return {

    value: `${prefix} ${best.estado}`,

    corrected: true

  };

}


// ==========================================================
// RECONSTRUIR EL NOMBRE O DOMICILIO COMPLETO
// ==========================================================

async function ineReadMultilineField(
  worker,
  base,
  width,
  height,
  field
) {

  const regions = INE_TEXT_LINES[field];

  const results = [];

  for (let i = 0; i < regions.length; i++) {

    const result = await ineReadSingleLine(
      worker,
      base,
      width,
      height,
      field,
      regions[i],
      i
    );

    results.push(result);

    console.log(
      `[INE] ${field} | ` +
      `Línea ${i + 1}: ` +
      `${result.value ? 'DETECTADA' : 'VACÍA'} | ` +
      `Confianza: ${result.confidence.toFixed(1)}%`
    );

  }

  // ==========================================================
  // VALIDAR EL ESTADO DEL DOMICILIO
  // ==========================================================

  if (
    field === 'domicilio' &&
    results.length === 3 &&
    results[2].value
  ) {

    const correction = ineCorrectState(
      results[2].value
    );

    if (correction.corrected) {

      results[2].value = correction.value;

      results[2].review = true;

      console.log(
        '[INE] Estado corregido mediante catálogo. ' +
        'Requiere confirmación manual.'
      );

    }

  }

  const detected = results.filter(
    result => result.value
  );

  if (!detected.length) {

    return {
      value: '',
      confidence: 0,
      conflict: results.some(r => r.conflict),
      review: true
    };

  }

  const separator =
    field === 'nombreBeneficiario'
      ? ' '
      : '\n';

  let completeValue;

  if (
    field === 'nombreBeneficiario' &&
    results.length === 3 &&
    results.every(result => result.value)
  ) {

    const primerApellido = results[0].value;
    const segundoApellido = results[1].value;
    const nombres = results[2].value;

    completeValue = [
      nombres,
      primerApellido,
      segundoApellido
    ]
      .filter(Boolean)
      .join(' ')
      .trim();

  } else {

    completeValue = detected
      .map(result => result.value)
      .join(separator)
      .trim();

  }

  const confidence =
    results.reduce(
      (sum, result) => sum + result.confidence,
      0
    ) / results.length;

  const incomplete =
    detected.length !== regions.length;

  return {

    value: completeValue,

    confidence,

    conflict: results.some(
      result => result.conflict
    ),

    review:
      incomplete ||
      results.some(result => result.review),

    incomplete

  };

}

// ==========================================================
// RECONOCIMIENTO OCR DE UN CAMPO
// ==========================================================

async function ineReadField(
  worker,
  base,
  width,
  height,
  field,
  config
) {

  // ========================================================
  // TRATAMIENTO ESPECIAL PARA NOMBRE Y DOMICILIO
  // ========================================================

  if (
    field === 'nombreBeneficiario' ||
    field === 'domicilio'
  ) {

    return ineReadMultilineField(
      worker,
      base,
      width,
      height,
      field
    );

  }

  const crop = await ineCropRegion(
    base,
    width,
    height,
    config.box
  );

  const candidates = [];

  await worker.setParameters({

    tessedit_pageseg_mode: config.psm,

    tessedit_char_whitelist:
      config.whitelist || '',

    preserve_interword_spaces: '1',

    user_defined_dpi: '300'

  });

  // Dos lecturas iniciales y una tercera si es necesario.

  for (let mode = 0; mode < 3; mode++) {

    const image = await inePrepareRegion(
      crop,
      mode,
      field
    );

    const { data } = await worker.recognize(image);

    const raw = data.text || '';

    const value = INE_VALIDATORS[field](raw);

    const confidence = Number(data.confidence) || 0;
    if (INE_DEBUG) {

      console.log(
        `[INE] ${field} | ` +
        `Variante ${mode + 1} | ` +
        `Confianza: ${confidence.toFixed(1)}% | ` +
        `Caracteres OCR: ${raw.trim().length} | ` +
        `Validación: ${value ? 'ACEPTADO' : 'RECHAZADO'}`
      );

    }

    if (value) {

      candidates.push({
        value,
        confidence
      });

    }

    // Si dos lecturas suficientemente confiables
    // coinciden, no realizar una tercera.

    if (
      candidates.length >= 2 &&
      candidates[0].value === candidates[1].value &&
      candidates[0].confidence >= INE_MIN_CONFIDENCE &&
      candidates[1].confidence >= INE_MIN_CONFIDENCE
    ) {
      break;
    }

  }

  const valid = candidates.filter(
    candidate =>
      candidate.confidence >= INE_MIN_CONFIDENCE
  );

  if (!valid.length) {

    return {
      value: '',
      confidence: 0,
      conflict: false,
      review: true
    };

  }

  // Agrupar lecturas coincidentes.

  const groups = new Map();

  for (const candidate of valid) {

    if (!groups.has(candidate.value)) {

      groups.set(candidate.value, {
        value: candidate.value,
        count: 0,
        confidence: 0
      });

    }

    const group = groups.get(candidate.value);

    group.count++;

    group.confidence = Math.max(
      group.confidence,
      candidate.confidence
    );

  }

  const ranked = [...groups.values()].sort(
    (a, b) =>
      b.count - a.count ||
      b.confidence - a.confidence
  );

  const best = ranked[0];

  const conflict = ranked.length > 1;

  // Si hay empate entre valores diferentes,
  // no elegir arbitrariamente.

  if (
    conflict &&
    best.count === ranked[1].count
  ) {

    return {
      value: '',
      confidence: best.confidence,
      conflict: true,
      review: true
    };

  }

  return {

    value: best.value,

    confidence: best.confidence,

    conflict,

    review:
      conflict ||
      best.count < 2 ||
      best.confidence < 75

  };

}

// ==========================================================
// NORMALIZAR ETIQUETAS
// ==========================================================

function ineNormalizeLabel(text) {

  return String(text || '')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toUpperCase()
    .replace(/[^A-Z0-9 ]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

}

// ==========================================================
// CONVERTIR TSV EN PALABRAS CON COORDENADAS
// ==========================================================

function ineParseTSV(tsv) {

  const rows = String(tsv || '')
    .split(/\r?\n/)
    .slice(1);

  const words = [];

  for (const row of rows) {

    const columns = row.split('\t');

    if (columns.length < 12) continue;

    const level = Number(columns[0]);

    // Nivel 5 = palabra individual.

    if (level !== 5) continue;

    const text = columns.slice(11)
      .join('\t')
      .trim();

    const confidence = Number(columns[10]);

    if (
      !text ||
      !Number.isFinite(confidence) ||
      confidence < 0
    ) continue;

    const word = {

      page: Number(columns[1]),

      block: Number(columns[2]),

      paragraph: Number(columns[3]),

      line: Number(columns[4]),

      left: Number(columns[6]),

      top: Number(columns[7]),

      width: Number(columns[8]),

      height: Number(columns[9]),

      confidence,

      text

    };

    if (
      !Number.isFinite(word.left) ||
      !Number.isFinite(word.top) ||
      !Number.isFinite(word.width) ||
      !Number.isFinite(word.height) ||
      word.width <= 0 ||
      word.height <= 0
    ) continue;

    words.push(word);

  }

  return words;

}

// ==========================================================
// AGRUPAR PALABRAS POR LÍNEAS
// ==========================================================

function ineGroupOCRLines(words) {

  const groups = new Map();

  for (const word of words) {

    const key = [

      word.page,
      word.block,
      word.paragraph,
      word.line

    ].join('-');

    if (!groups.has(key)) {

      groups.set(key, []);

    }

    groups.get(key).push(word);

  }

  return [...groups.values()].map(group => {

    group.sort((a, b) => a.left - b.left);

    return {

      words: group,

      text: group.map(w => w.text).join(' '),

      top: Math.min(...group.map(w => w.top)),

      left: Math.min(...group.map(w => w.left)),

      right: Math.max(
        ...group.map(w => w.left + w.width)
      ),

      bottom: Math.max(
        ...group.map(w => w.top + w.height)
      )

    };

  }).sort((a, b) =>

    a.top - b.top ||
    a.left - b.left

  );

}


// ==========================================================
// LOCALIZAR ETIQUETAS DENTRO DE LA IMAGEN
// ==========================================================

function ineFindLabels(lines, width, height) {

  const detected = {};

  for (const [field, aliases] of
    Object.entries(INE_LABELS)) {

    const candidates = [];

    for (const line of lines) {

      for (const alias of aliases) {

        const target = ineNormalizeLabel(alias);

        const targetWords = target.split(' ');

        const count = targetWords.length;

        for (
          let i = 0;
          i <= line.words.length - count;
          i++
        ) {

          const selected = line.words.slice(
            i,
            i + count
          );

          const text = ineNormalizeLabel(

            selected.map(w => w.text).join(' ')

          );

          if (text !== target) continue;

          const confidence =

            selected.reduce(

              (sum, w) => sum + w.confidence,

              0

            ) / selected.length;

          if (confidence < 35) continue;

          const left = Math.min(

            ...selected.map(w => w.left)

          );

          const top = Math.min(

            ...selected.map(w => w.top)

          );

          const right = Math.max(

            ...selected.map(w => w.left + w.width)

          );

          const bottom = Math.max(

            ...selected.map(w => w.top + w.height)

          );

          candidates.push({

            field,

            label: alias,

            confidence,

            box: [

              left / width,

              top / height,

              right / width,

              bottom / height

            ]

          });

        }

      }

    }

    candidates.sort(

      (a, b) => b.confidence - a.confidence

    );

    if (candidates.length) {

      detected[field] = candidates[0];

    }

  }

  return detected;

}


// ==========================================================
// ANALIZAR DISTRIBUCIÓN GENERAL DE LA INE
// ==========================================================

async function ineDetectLayout(
  worker,
  base,
  width,
  height
) {

  const variants = [

    {
      name: 'Grises normalizados',
      image: await sharp(base)
        .grayscale()
        .normalize()
        .png()
        .toBuffer()
    },

    {
      name: 'Contraste mejorado',
      image: await sharp(base)
        .grayscale()
        .normalize()
        .sharpen()
        .png()
        .toBuffer()
    }

  ];

  const detected = {};

  for (const variant of variants) {

    await worker.setParameters({

      tessedit_pageseg_mode: '11',

      tessedit_char_whitelist: '',

      preserve_interword_spaces: '1',

      user_defined_dpi: '300'

    });

    const { data } = await worker.recognize(

      variant.image,

      {},

      {
        text: true,
        tsv: true
      }

    );

    if (!data.tsv) {

      console.log(
        '[INE V4] Salida TSV no disponible.'
      );

      continue;

    }

    const words = ineParseTSV(data.tsv);

    const lines = ineGroupOCRLines(words);

    const labels = ineFindLabels(
      lines,
      width,
      height
    );

    console.log(

      `[INE V4] Variante: ${variant.name}`

    );

    console.log(

      `[INE V4] Palabras: ${words.length}`

    );

    console.log(

      `[INE V4] Líneas: ${lines.length}`

    );

    console.log(

      `[INE V4] Etiquetas: ${Object.keys(labels).length}/9`

    );

    for (const [field, label] of
      Object.entries(labels)) {

      if (

        !detected[field] ||

        label.confidence >
        detected[field].confidence

      ) {

        detected[field] = label;

      }

    }

  }

  console.log(
    '[INE V4] Distribución detectada:'
  );

  console.table(

    Object.entries(detected).map(

      ([field, item]) => ({

        campo: field,

        etiqueta: item.label,

        confianza: item.confidence.toFixed(1),

        izquierda: item.box[0].toFixed(4),

        arriba: item.box[1].toFixed(4),

        derecha: item.box[2].toFixed(4),

        abajo: item.box[3].toFixed(4)

      })

    )

  );

  console.log(

    '[INE V4] Etiquetas faltantes:',

    Object.keys(INE_LABELS).filter(

      field => !detected[field]

    )

  );

  return detected;

}

// ==========================================================
// RECUPERAR CAMPOS FALTANTES DESDE LOS IDENTIFICADORES
// ==========================================================

function ineRecoverMissingFields(data) {

  const recuperados = [];

  // Verificar nuevamente ambos identificadores.

  const curp = ineCleanCURP(data.curp);

  const clave = ineCleanElectorKey(
    data.claveElector
  );

  // No recuperar datos si alguno de los
  // identificadores no es válido.

  if (!curp || !clave) {
    return recuperados;
  }

  const curpDate = curp.slice(4, 10);
  const claveDate = clave.slice(6, 12);

  const curpSex = curp[10];
  const claveSex = clave[14];

  // Ambos identificadores deben coincidir.

  if (
    curpDate !== claveDate ||
    curpSex !== claveSex
  ) {
    return recuperados;
  }

  // ========================================================
  // RECUPERAR FECHA DE NACIMIENTO
  // ========================================================

  if (!data.fechaNacimiento) {

    const yy = curp.slice(4, 6);
    const mm = curp.slice(6, 8);
    const dd = curp.slice(8, 10);

    const century = /^\d$/.test(curp[16])
      ? '19'
      : '20';

    const year = century + yy;

    if (ineValidDate(dd, mm, year)) {

      data.fechaNacimiento =
        `${dd}/${mm}/${year}`;

      recuperados.push('fechaNacimiento');

    }

  }

  // ========================================================
  // RECUPERAR SEXO
  // ========================================================

  if (!data.sexo && /^[HM]$/.test(curpSex)) {

    data.sexo = curpSex;

    recuperados.push('sexo');

  }

  return recuperados;

}

// ==========================================================
// VALIDACIÓN CRUZADA ENTRE CAMPOS
// ==========================================================

function ineCrossValidate(data) {

  const warnings = [];

  if (data.curp && data.fechaNacimiento) {

    const [day, month, year] =
      data.fechaNacimiento.split('/');

    const dateCode =
      year.slice(-2) + month + day;

    const curpDate = data.curp.slice(4, 10);

    if (dateCode !== curpDate) {

      warnings.push({
        campos: ['curp', 'fechaNacimiento'],
        mensaje: 'La fecha de nacimiento no coincide con la CURP.'
      });

    }

  }

  if (data.claveElector && data.fechaNacimiento) {

    const [day, month, year] =
      data.fechaNacimiento.split('/');

    const dateCode =
      year.slice(-2) + month + day;

    const electorDate =
      data.claveElector.slice(6, 12);

    if (dateCode !== electorDate) {

      warnings.push({
        campos: ['claveElector', 'fechaNacimiento'],
        mensaje: 'La fecha no coincide con la clave de elector.'
      });

    }

  }

  if (data.curp && data.claveElector) {

    if (
      data.curp.slice(4, 10) !==
      data.claveElector.slice(6, 12)
    ) {

      warnings.push({
        campos: ['curp', 'claveElector'],
        mensaje: 'Los identificadores contienen fechas diferentes.'
      });

    }

  }

  if (data.curp && data.sexo) {

    if (data.curp[10] !== data.sexo) {

      warnings.push({
        campos: ['curp', 'sexo'],
        mensaje: 'El sexo no coincide con la CURP.'
      });

    }

  }

  if (data.claveElector && data.sexo) {

    if (data.claveElector[14] !== data.sexo) {

      warnings.push({
        campos: ['claveElector', 'sexo'],
        mensaje: 'El sexo no coincide con la clave de elector.'
      });

    }

  }

  return warnings;

}

// ==========================================================
// ENDPOINT PRINCIPAL DE INE
// ==========================================================

app.post(
  '/api/ine/scan',
  requireLocalAuth,
  upload.single('ineImage'),
  async (req, res) => {

    let worker = null;

    try {

      if (!req.file) {

        return res.status(400).json({
          success: false,
          error: 'No se subió ninguna imagen de INE.'
        });

      }

      console.log(
        '\n[INE] Iniciando OCR por regiones V3...'
      );

      // ====================================================
      // 1. NORMALIZAR IMAGEN
      // ====================================================

      const base = await sharp(req.file.path, {
        limitInputPixels: 40000000
      })
        .rotate()
        .flatten({
          background: '#FFFFFF'
        })
        .resize({
          width: 1800,
          height: 1800,
          fit: 'inside'
        })
        .png()
        .toBuffer();

      const { width, height } =
        await sharp(base).metadata();

      console.log(
        `[INE] Dimensiones: ${width} x ${height}`
      );

      // ====================================================
      // 2. COMPROBAR PROPORCIONES
      // ====================================================

      const ratio = width / height;

      if (ratio < 1.40 || ratio > 1.80) {

        return res.status(422).json({
          success: false,
          error:
            'La imagen debe mostrar el frente de la INE ' +
            'en horizontal y recortado a sus bordes.'
        });

      }

      // ====================================================
      // 3. CREAR UN SOLO WORKER
      // ====================================================

      worker = await Tesseract.createWorker('spa');

      // ====================================================
      // OCR V4.0 - ANALIZAR DISTRIBUCIÓN
      // ====================================================

      let detectedLayout = {};

      if (INE_DYNAMIC_DEBUG) {

        try {

          detectedLayout = await ineDetectLayout(

            worker,

            base,

            width,

            height

          );

        } catch (layoutError) {

          console.error(

            '[INE V4] Error detectando distribución:',

            layoutError.message

          );

        }

      }

      console.log('[INE] Worker OCR inicializado.');

      // ====================================================
      // 4. EXTRAER CADA CAMPO
      // ====================================================

      const ineData = {};

      const confianzaCampos = {};

      const camposEnConflicto = [];

      const camposPorRevisar = [];

      const camposIncompletos = [];

      const fields = Object.entries(INE_REGIONS);

      for (let i = 0; i < fields.length; i++) {

        const [field, config] = fields[i];

        console.log(
          `[INE] Campo ${i + 1}/${fields.length}: ${field}`
        );

        const result = await ineReadField(
          worker,
          base,
          width,
          height,
          field,
          config
        );

        ineData[field] = result.value;
        if (result.incomplete) {

          camposIncompletos.push(field);

        }

        confianzaCampos[field] =
          Math.round(result.confidence);

        if (result.conflict) {

          camposEnConflicto.push(field);

        }

        if (result.review) {

          camposPorRevisar.push(field);

        }

        if (INE_DEBUG) {

          console.log(
            `[INE] ${field}: ` +
            `${result.value ? 'DETECTADO' : 'VACÍO'} ` +
            `| Confianza: ${result.confidence.toFixed(1)}%`
          );

        }

      }

      // ====================================================
      // 5. VALIDACIONES CRUZADAS
      // ====================================================

      // Recuperar campos que no pudieron leerse directamente.

      const camposRecuperados =
        ineRecoverMissingFields(ineData);

      for (const field of camposRecuperados) {

        // El valor es derivado, no una lectura OCR directa.
        confianzaCampos[field] = 0;

        if (!camposPorRevisar.includes(field)) {

          camposPorRevisar.push(field);

        }

        console.log(
          `[INE] ${field}: RECUPERADO DESDE IDENTIFICADORES`
        );

      }

      // Comprobar consistencia entre todos los campos.

      const advertencias = ineCrossValidate(ineData);

      // ====================================================
      // 6. CAMPOS FALTANTES
      // ====================================================

      const camposFaltantes = Object.keys(ineData)
        .filter(field => !ineData[field]);

      const encontrados =
        fields.length - camposFaltantes.length;

      const completos = Object.keys(ineData)
        .filter(field =>
          ineData[field] &&
          !camposIncompletos.includes(field)
        ).length;

      console.log(
        '\n[INE] Procesamiento finalizado.'
      );

      console.log(
        `[INE] Campos encontrados: ${encontrados}/${fields.length}`
      );

      console.log(
        '[INE] Campos faltantes:',
        camposFaltantes
      );

      console.log(
        '[INE] Campos en conflicto:',
        camposEnConflicto
      );

      console.log(
        '[INE] Campos por revisar:',
        camposPorRevisar
      );

      console.log(
        '[INE] Advertencias:',
        advertencias.map(a => a.mensaje)
      );

      console.log(
        `[INE] Campos completos: ${completos}/${fields.length}`
      );

      console.log(
        '[INE] Campos incompletos:',
        camposIncompletos
      );

      if (encontrados === 0) {

        return res.status(422).json({
          success: false,
          error:
            'No se pudieron reconocer los campos de la INE.'
        });

      }

      // ====================================================
      // 7. RESPUESTA AL FRONTEND
      // ====================================================

      return res.json({

        success: true,

        ineData: {
          ...ineData,
          rawText: ''
        },

        confianzaCampos,

        camposFaltantes,

        camposIncompletos,

        camposEnConflicto,

        camposPorRevisar,

        camposRecuperados,

        advertencias,

        requiereRevision: true

      });

    } catch (error) {

      console.error('[INE] Error completo:');
      console.error('Tipo:', error.name);
      console.error('Mensaje:', error.message);
      console.error('Ubicación:', error.stack);

      return res.status(500).json({
        success: false,
        error:
          'Error al procesar los campos de la credencial INE.'
      });

    } finally {

      // ====================================================
      // 8. LIBERAR RECURSOS
      // ====================================================

      if (worker) {

        await worker.terminate()
          .catch(() => { });

      }

      if (req.file?.path) {

        await fs.promises
          .unlink(req.file.path)
          .catch(() => { });

      }

    }

  }
);

// ==========================================================
// INICIAR SERVIDOR
// ==========================================================

app.listen(PORT, () => {
  console.log(
    `Servidor Backend ejecutándose localmente en http://localhost:${PORT}`
  );
});
