
const express = require('express');
const cors = require('cors');
const axios = require('axios');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 3000;

// Configurações básicas
app.use(cors());
app.use(express.json({ limit: '20kb' }));

// Sessões temporárias dos clientes
const sessions = new Map();

// Por segurança, este primeiro servidor aceita somente o DNS informado.
const DNS_PERMITIDO = '5tv.club';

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

// Login do cliente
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

    const dados = resposta.data;
    const usuario = dados?.user_info;

    if (!usuario || String(usuario.auth) !== '1') {
      return res.status(401).json({
        error: 'Usuário ou senha inválidos.'
      });
    }

    const token = crypto.randomBytes(32).toString('hex');

    sessions.set(token, {
      dns: servidor,
      user,
      pass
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

// Consulta de categorias, canais, filmes e séries
app.get('/api/:token/:action', async (req, res) => {
  try {
    const sessao = sessions.get(req.params.token);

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
    console.error('Erro na consulta:', error.message);

    return res.status(502).json({
      error: 'Erro ao consultar o catálogo IPTV.'
    });
  }
});

// Encerrar sessão
app.post('/api/logout/:token', (req, res) => {
  sessions.delete(req.params.token);
  res.json({ success: true });
});

// Verificação do servidor
app.get('/', (req, res) => {
  res.send('Flix TV - Servidor funcionando!');
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`Servidor Flix TV iniciado na porta ${PORT}`);
});
