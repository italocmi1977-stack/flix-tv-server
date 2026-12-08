
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

app.use(cors());
app.use(express.json({ limit: '20kb' }));

const sessions = new Map();
const DNS_PERMITIDO = '5tv.club';
const API_BASE = 'https://flix-tv-server.onrender.com';

function validarDNS(dns) {
  try {
    const url = new URL(dns);
    return (
      ['http:', 'https:'].includes(url.protocol) &&
      url.hostname.toLowerCase() === DNS_PERMITIDO &&
      !url.username &&
      !url.password
    );
  } catch {
    return false;
  }
}

function obterSessao(token) {
  const sessao = sessions.get(token);
  if (!sessao) return null;

  if (Date.now() > sessao.expira) {
    sessions.delete(token);
    return null;
  }

  return sessao;
}

function validarId(id) {
  return /^\d+$/.test(String(id));
}

function validarExtensao(ext) {
  return [
    'm3u8', 'ts', 'mp4', 'mkv', 'avi', 'mov', 'm4v'
  ].includes(String(ext).toLowerCase());
}

function urlDoConteudo(sessao, tipo, id, ext) {
  const pastas = {
    live: 'live',
    movie: 'movie',
    series: 'series'
  };

  if (!pastas[tipo] || !validarId(id) || !validarExtensao(ext)) {
    throw new Error('Endereço de conteúdo inválido.');
  }

  const usuario = encodeURIComponent(sessao.user);
  const senha = encodeURIComponent(sessao.pass);

  return `${sessao.dns}/${pastas[tipo]}/${usuario}/${senha}/${id}.${ext}`;
}

function urlPermitida(valor, sessao) {
  try {
    const url = new URL(valor);

    return (
      ['http:', 'https:'].includes(url.protocol) &&
      url.hostname.toLowerCase() === DNS_PERMITIDO &&
      !url.username &&
      !url.password &&
      url.origin === new URL(sessao.dns).origin
    );
  } catch {
    return false;
  }
}

async function consultarConteudo(url, req, responseType = 'stream') {
  return axios.get(url, {
    responseType,
    timeout: 60000,
    maxRedirects: 0,
    headers: {
      'User-Agent': 'VLC/3.0 FlixTV',
      'Accept': '*/*',
      ...(req.headers.range
        ? { Range: req.headers.range }
        : {})
    },
    validateStatus: status => status >= 200 && status < 400
  });
}

function encaminharCabecalhos(origem, destino) {
  const permitidos = [
    'content-type',
    'content-length',
    'content-range',
    'accept-ranges',
    'last-modified'
  ];

  for (const nome of permitidos) {
    if (origem.headers[nome]) {
      destino.setHeader(nome, origem.headers[nome]);
    }
  }

  destino.setHeader('Cache-Control', 'no-store');
}

function reescreverPlaylist(texto, base, token) {
  const transformar = valor => {
    try {
      const absoluta = new URL(valor, base).toString();

      return `${API_BASE}/hls/${token}/resource?url=${encodeURIComponent(absoluta)}`;
    } catch {
      return valor;
    }
  };

  return texto
    .split(/\r?\n/)
    .map(linha => {
      const limpa = linha.trim();

      if (!limpa) return linha;

      if (limpa.startsWith('#')) {
        return linha.replace(
          /URI="([^"]+)"/g,
          (_, uri) => `URI="${transformar(uri)}"`
        );
      }

      return transformar(limpa);
    })
    .join('\n');
}

// LOGIN
app.post('/api/login', async (req, res) => {
  try {
    const { dns, user, pass } = req.body || {};

    if (!dns || !user || !pass) {
      return res.status(400).json({
        error: 'Informe DNS, usuário e senha.'
      });
    }

    if (!validarDNS(dns)) {
      return res.status(400).json({
        error: 'DNS inválido ou não autorizado.'
      });
    }

    const servidor = new URL(dns).origin;

    const resposta = await axios.get(
      `${servidor}/player_api.php`,
      {
        params: {
          username: user,
          password: pass
        },
        timeout: 15000,
        maxRedirects: 0
      }
    );

    const usuario = resposta.data?.user_info;

    if (!usuario || String(usuario.auth) !== '1') {
      return res.status(401).json({
        error: 'Usuário ou senha inválidos.'
      });
    }

    const token = crypto.randomBytes(32).toString('hex');

    sessions.set(token, {
      dns: servidor,
      user,
      pass,
      expira: Date.now() + 6 * 60 * 60 * 1000
    });

    return res.json({
      token,
      user: usuario
    });

  } catch (error) {
    console.error('Erro no login:', error.message);

    return res.status(502).json({
      error: 'Não foi possível conectar ao servidor IPTV.'
    });
  }
});

// CATÁLOGO
app.get('/api/:token/:action', async (req, res) => {
  try {
    const sessao = obterSessao(req.params.token);

    if (!sessao) {
      return res.status(401).json({
        error: 'Sessão expirada. Faça login novamente.'
      });
    }

    const permitidas = [
      'get_live_categories',
      'get_live_streams',
      'get_vod_categories',
      'get_vod_streams',
      'get_vod_info',
      'get_series_categories',
      'get_series',
      'get_series_info',
      'get_short_epg'
    ];

    const action = req.params.action;

    if (!permitidas.includes(action)) {
      return res.status(400).json({
        error: 'Consulta não permitida.'
      });
    }

    const resposta = await axios.get(
      `${sessao.dns}/player_api.php`,
      {
        params: {
          username: sessao.user,
          password: sessao.pass,
          action,
          ...req.query
        },
        timeout: 30000,
        maxRedirects: 0
      }
    );

    return res.json(resposta.data);

  } catch (error) {
    console.error('Erro no catálogo:', error.message);

    return res.status(502).json({
      error: 'Erro ao consultar o catálogo IPTV.'
    });
  }
});

// REPRODUÇÃO DE CANAIS, FILMES E SÉRIES
app.get('/hls/:token/:tipo/:id.:ext', async (req, res) => {
  try {
    const sessao = obterSessao(req.params.token);

    if (!sessao) {
      return res.status(401).send('Sessão expirada.');
    }

    const { tipo, id, ext } = req.params;
    const url = urlDoConteudo(sessao, tipo, id, ext);
    const resposta = await consultarConteudo(url, req);

    if (ext.toLowerCase() === 'm3u8') {
      const manifest = await new Promise((resolve, reject) => {
        let dados = '';

        resposta.data.setEncoding('utf8');
        resposta.data.on('data', parte => dados += parte);
        resposta.data.on('end', () => resolve(dados));
        resposta.data.on('error', reject);
      });

      const playlist = reescreverPlaylist(
        manifest,
        url,
        req.params.token
      );

      res.setHeader(
        'Content-Type',
        'application/vnd.apple.mpegurl'
      );

      res.setHeader('Cache-Control', 'no-store');

      return res.status(resposta.status).send(playlist);
    }

    encaminharCabecalhos(resposta, res);
    res.status(resposta.status);

    resposta.data.on('error', error => {
      console.error('Erro no fluxo:', error.message);

      if (!res.headersSent) {
        res.status(502);
      }

      res.destroy();
    });

    resposta.data.pipe(res);

  } catch (error) {
    console.error('Erro na reprodução:', error.message);

    if (!res.headersSent) {
      res.status(502).send('Não foi possível reproduzir este conteúdo.');
    }
  }
});

// SEGMENTOS, PLAYLISTS E CHAVES DO HLS
app.get('/hls/:token/resource', async (req, res) => {
  try {
    const sessao = obterSessao(req.params.token);

    if (!sessao) {
      return res.status(401).send('Sessão expirada.');
    }

    const url = req.query.url;

    if (!url || !urlPermitida(url, sessao)) {
      return res.status(403).send('Endereço de mídia não autorizado.');
    }

    const resposta = await consultarConteudo(url, req);
    const tipo = resposta.headers['content-type'] || '';

    if (
      tipo.includes('mpegurl') ||
      /\.m3u8($|\?)/i.test(new URL(url).pathname)
    ) {
      const manifest = await new Promise((resolve, reject) => {
        let dados = '';

        resposta.data.setEncoding('utf8');
        resposta.data.on('data', parte => dados += parte);
        resposta.data.on('end', () => resolve(dados));
        resposta.data.on('error', reject);
      });

      const playlist = reescreverPlaylist(
        manifest,
        url,
        req.params.token
      );

      res.setHeader(
        'Content-Type',
        'application/vnd.apple.mpegurl'
      );

      res.setHeader('Cache-Control', 'no-store');

      return res.status(resposta.status).send(playlist);
    }

    encaminharCabecalhos(resposta, res);
    res.status(resposta.status);
    resposta.data.pipe(res);

  } catch (error) {
    console.error('Erro nos segmentos:', error.message);

    if (!res.headersSent) {
      res.status(502).send('Erro ao carregar a transmissão.');
    }
  }
});

// ENCERRAR SESSÃO
app.post('/api/logout/:token', (req, res) => {
  sessions.delete(req.params.token);
  res.json({ success: true });
});

// TESTE DO SERVIDOR
app.get('/', (req, res) => {
  res.send('Flix TV - Servidor funcionando!');
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Servidor Flix TV iniciado na porta ${PORT}`);
});
