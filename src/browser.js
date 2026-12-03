import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { chromium } from 'playwright-core';
import { config } from './config.js';
import { sleep } from './human.js';
import { setProfileLanguages } from './profile.js';
import { powershell } from './win.js';

/**
 * Le o DevToolsActivePort que todo Edge aberto com depuracao grava no proprio perfil: a porta real
 * na 1a linha e o caminho do navegador ("/devtools/browser/<guid>") na 2a. null se ilegivel.
 */
export function parseActivePort(text) {
  const [first = '', second = ''] = String(text).split(/\r?\n/);
  const port = Number(first.trim());
  const wsPath = second.trim();
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !wsPath.startsWith('/devtools/browser/')) return null;
  return { port, wsPath };
}

/** Linha de comando do navegador que responde por CDP nesta porta; '' se nao ha ou nao respondeu. */
async function commandLineAt(port) {
  let ws;
  try {
    const r = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(1500) });
    const { webSocketDebuggerUrl } = await r.json();
    ws = new WebSocket(webSocketDebuggerUrl);
    return await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(''), 5000);
      const done = (value) => (clearTimeout(timer), resolve(value));
      ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'SystemInfo.getInfo' }));
      ws.onmessage = (e) => done(JSON.parse(e.data).result?.commandLine ?? '');
      ws.onerror = ws.onclose = () => done('');
    });
  } catch {
    return '';
  } finally {
    ws?.close();
  }
}

/**
 * Endereco CDP do Edge do bot, ou null se ele nao esta aberto. O bot reconhece o proprio Edge
 * pelo perfil na linha de comando, nao pela porta: outro navegador com depuracao na porta
 * preferida, ou na de um DevToolsActivePort velho, nao e confundido com ele.
 */
async function botEndpoint() {
  const ports = [config.port];
  try {
    // So existe (atual) quando o Edge abriu com a porta 0; ver openBrowser.
    const active = parseActivePort(fs.readFileSync(path.join(config.profileDir, 'DevToolsActivePort'), 'utf8'));
    if (active && active.port !== config.port) ports.push(active.port);
  } catch {
    /* sem arquivo: so a porta preferida */
  }
  const profile = config.profileDir.toLowerCase();
  for (const port of ports) {
    if ((await commandLineAt(port)).toLowerCase().includes(profile)) return `http://127.0.0.1:${port}`;
  }
  return null;
}

/** Ha um Edge do bot aberto? */
export async function cdpAlive() {
  return (await botEndpoint()) !== null;
}

/** Da para o Edge escutar nesta porta? */
function portFree(port) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.once('error', () => resolve(false));
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)));
  });
}

/** User-agent que o Edge de uma versao ("157.0.4341.60") usa em modo normal; null se ilegivel. */
export function userAgentFor(version) {
  const major = Number((String(version).match(/^(\d+)\./) ?? [])[1]);
  if (!major) return null;
  return `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/${major}.0.0.0 Safari/537.36 Edg/${major}.0.0.0`;
}

/**
 * Versao do msedge.exe que vai ser aberto, lida do proprio arquivo. A pasta de instalacao nao
 * serve de fonte: com uma atualizacao do Edge pendente ela ja tem a pasta da versao seguinte, e o
 * bot anunciaria uma versao diferente da que o navegador informa nos outros cabecalhos.
 */
async function edgeVersion(exe) {
  try {
    return await powershell('(Get-Item -LiteralPath $env:MSR_EXE).VersionInfo.ProductVersion', { env: { MSR_EXE: exe }, timeout: 15000 });
  } catch {
    // Sem PowerShell: a maior pasta de versao e o melhor palpite (certo quando nao ha atualizacao pendente).
    const versions = fs.readdirSync(path.dirname(exe)).filter((d) => /^\d+\.\d+\.\d+\.\d+$/.test(d));
    return versions.sort((a, b) => Number.parseInt(a, 10) - Number.parseInt(b, 10)).at(-1) ?? '';
  }
}

/**
 * Sem janela. O headless "cru" se entrega: o user-agent vira "HeadlessChrome/..." e a tela
 * aparece como 800x600. Estas flags devolvem o user-agent normal e uma tela de verdade.
 */
async function headlessArgs(exe) {
  const ua = userAgentFor(await edgeVersion(exe));
  if (!ua) throw new Error('nao consegui descobrir a versao do Edge para o modo headless; rode com --show');
  return ['--headless=new', `--user-agent=${ua}`, '--window-size=1366,900', `--screen-info={${config.headlessScreen}}`];
}

export const findEdge = () => config.edgePaths.find((p) => fs.existsSync(p));

// O perfil do bot existe so para estar logado na conta: nada do Edge pessoal e sincronizado para
// ele e nenhuma extensao carrega. Nenhuma destas flags e visivel para os sites.
const PROFILE_ARGS = [
  '--disable-sync',
  '--disable-extensions',
  '--disable-component-update', // nao baixa componentes que o bot nao usa (centenas de MB)
  '--disk-cache-size=52428800', // cache HTTP limitado a 50 MB
  '--no-first-run',
  '--no-default-browser-check',
];

/**
 * Abre o Edge de verdade (processo normal, sem flags de automacao) com o perfil do bot
 * e conecta via CDP. Se ja houver um Edge do bot aberto, so conecta nele.
 */
export async function openBrowser({ headless = config.headless } = {}) {
  let spawned = false;
  let url = await botEndpoint();
  if (!url) {
    const exe = findEdge();
    if (!exe) throw new Error('msedge.exe nao encontrado; ajuste edgePaths em data/config.json');
    fs.mkdirSync(config.profileDir, { recursive: true });
    setProfileLanguages(config.languages); // o Edge esta fechado: e a hora de acertar o idioma
    // config.port e so a preferida. Ocupada por outro programa, o Edge abre com a porta 0 (o
    // Windows escolhe uma livre) e a porta real vem do DevToolsActivePort.
    const port = (await portFree(config.port)) ? config.port : 0;
    spawn(
      exe,
      [
        `--remote-debugging-port=${port}`,
        `--user-data-dir=${config.profileDir}`,
        ...PROFILE_ARGS,
        ...(headless ? await headlessArgs(exe) : []),
        'about:blank',
      ],
      { detached: true, stdio: 'ignore' },
    ).unref();
    spawned = true;
    const deadline = Date.now() + 30000;
    while (!(url = await botEndpoint())) {
      if (Date.now() > deadline) throw new Error('o Edge do bot nao abriu a porta de depuracao');
      await sleep(500);
    }
  }
  const browser = await chromium.connectOverCDP(url);
  const cdp = await browser.newBrowserCDPSession();
  // Segunda barreira: quem responde precisa ser o Edge do perfil do bot. Outro navegador nao pode
  // ser controlado por engano.
  const { commandLine = '' } = await cdp.send('SystemInfo.getInfo').catch(() => ({}));
  if (!commandLine.toLowerCase().includes(config.profileDir.toLowerCase())) {
    await browser.close().catch(() => {}); // so desconecta
    throw new Error(`o navegador em ${url} nao e o Edge do bot; feche-o e rode de novo`);
  }
  // O bot nunca baixa nada: nem resultado de busca, nem pagina de card.
  await cdp.send('Browser.setDownloadBehavior', { behavior: 'deny' }).catch(() => {});
  const context = browser.contexts()[0];
  return { browser, context, spawned };
}

/** Fecha o Edge se foi o bot que abriu; senao so desconecta. */
export async function closeBrowser({ browser, spawned }) {
  if (spawned) {
    try {
      const session = await browser.newBrowserCDPSession();
      await session.send('Browser.close');
      return;
    } catch {
      /* cai para o disconnect */
    }
  }
  await browser.close().catch(() => {});
}
