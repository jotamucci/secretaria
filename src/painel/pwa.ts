// Arquivos para instalar o painel na tela inicial (PWA) e receber notificações push.
// Tudo gerado aqui, sem build de front-end.

import { deflateSync } from "node:zlib";

const TINTA = [0x14, 0x21, 0x3d];
const BRONZE = [0xa8, 0x83, 0x4a];

const TABELA_CRC = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buf: Buffer) {
  let c = 0xffffffff;
  for (const b of buf) c = TABELA_CRC[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function bloco(tipo: string, dados: Buffer) {
  const tam = Buffer.alloc(4);
  tam.writeUInt32BE(dados.length);
  const td = Buffer.concat([Buffer.from(tipo, "ascii"), dados]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(td));
  return Buffer.concat([tam, td, crc]);
}

/** Ícone quadrado (fundo azul-tinta com um selo bronze), em PNG. Sem cantos transparentes: o iOS arredonda sozinho. */
export function iconePng(lado: number): Buffer {
  const linha = 1 + lado * 3;
  const px = Buffer.alloc(linha * lado);
  const c = (lado - 1) / 2;
  const externo = lado * 0.3, interno = lado * 0.24;
  for (let y = 0; y < lado; y++) {
    px[y * linha] = 0; // filtro "nenhum"
    for (let x = 0; x < lado; x++) {
      const d = Math.hypot(x - c, y - c);
      const cor = d <= externo && d >= interno ? BRONZE : d < interno * 0.55 ? BRONZE : TINTA;
      px.set(cor, y * linha + 1 + x * 3);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(lado, 0);
  ihdr.writeUInt32BE(lado, 4);
  ihdr[8] = 8; // bits por canal
  ihdr[9] = 2; // RGB
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    bloco("IHDR", ihdr),
    bloco("IDAT", deflateSync(px)),
    bloco("IEND", Buffer.alloc(0)),
  ]);
}

export const TAMANHOS_ICONE = [180, 192, 512] as const;

export const manifesto = (nome: string) => JSON.stringify({
  name: nome,
  short_name: nome,
  start_url: "/painel",
  scope: "/painel",
  display: "standalone",
  background_color: "#f5f6f8",
  theme_color: "#14213d",
  lang: "pt-BR",
  icons: [
    { src: "/painel/icone-192.png", sizes: "192x192", type: "image/png" },
    { src: "/painel/icone-512.png", sizes: "512x512", type: "image/png" },
  ],
});

// Service worker. Precisa mostrar uma notificação em todo push: o Safari cancela a inscrição de quem não mostra.
export const serviceWorker = (nome: string) => `self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (e) => e.waitUntil(self.clients.claim()));
self.addEventListener("push", (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (_) { d = { corpo: e.data ? e.data.text() : "" }; }
  e.waitUntil(self.registration.showNotification(d.titulo || ${JSON.stringify(nome)}, {
    body: d.corpo || "", tag: d.tag, renotify: !!d.tag, data: { url: d.url || "/painel" },
    icon: "/painel/icone-192.png", badge: "/painel/icone-192.png",
  }));
});
self.addEventListener("notificationclick", (e) => {
  e.notification.close();
  const url = new URL((e.notification.data && e.notification.data.url) || "/painel", self.location.origin).href;
  e.waitUntil((async () => {
    const abertas = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
    for (const c of abertas) if ("focus" in c) { await c.focus(); if ("navigate" in c) return c.navigate(url); return; }
    return self.clients.openWindow(url);
  })());
});
`;

/** Tags do <head> para instalar como app. */
export const headPwa = (nome: string) => `<link rel="manifest" href="/painel/manifest.webmanifest">
<link rel="apple-touch-icon" href="/painel/icone-180.png"><meta name="theme-color" content="#14213d">
<meta name="apple-mobile-web-app-capable" content="yes"><meta name="mobile-web-app-capable" content="yes">
<meta name="apple-mobile-web-app-title" content="${nome.replace(/"/g, "")}">
<script>if("serviceWorker" in navigator)navigator.serviceWorker.register("/painel/sw.js",{scope:"/painel"}).catch(function(){});</script>`;

/** Caminhos do PWA que o navegador busca sem a sessão do painel. */
export function caminhoPublicoPwa(url: string) {
  const p = url.split("?")[0];
  return p === "/painel/sw.js" || p === "/painel/manifest.webmanifest" || /^\/painel\/icone-\d+\.png$/.test(p);
}

/** Cartão "Lembretes no celular" da página inicial. */
export function cartaoNotificacoes(p: { disponivel: boolean; aparelhos: number; chavePublica: string | null }) {
  if (!p.disponivel)
    return `<div class="cartao"><h2 style="margin:0 0 4px">Lembretes no celular</h2><p class="suave" style="margin:0">Indisponível: defina PUBLIC_URL (https) no Render. Enquanto isso, os lembretes de consulta vão para o WhatsApp pessoal do advogado.</p></div>`;
  return `<div class="cartao" id="notif"><div style="display:flex;justify-content:space-between;align-items:center;gap:10px;flex-wrap:wrap">
<div style="max-width:640px"><h2 style="margin:0 0 4px">Lembretes no celular</h2>
<p class="suave" style="margin:0">Aviso antes de cada consulta (antecedência no cadastro do escritório). Aparelhos ativados: <b>${p.aparelhos}</b>. Sem nenhum aparelho, o lembrete vai para o WhatsApp pessoal do advogado.</p>
<p class="suave" id="notif-estado" style="margin:6px 0 0"></p></div>
<div style="display:flex;gap:8px;flex-wrap:wrap"><button type="button" id="notif-ativar">Ativar neste aparelho</button>
<button type="button" class="secundario" id="notif-teste" ${p.aparelhos ? "" : "disabled"}>Enviar teste</button></div></div></div>
<script>(function(){
var chave=${JSON.stringify(p.chavePublica ?? "")};
var estado=document.getElementById("notif-estado"),ativar=document.getElementById("notif-ativar"),teste=document.getElementById("notif-teste");
function msg(t){estado.textContent=t;}
var ios=/iPhone|iPad|iPod/.test(navigator.userAgent);
var instalado=window.matchMedia("(display-mode: standalone)").matches||navigator.standalone===true;
if(!("serviceWorker" in navigator)||!("PushManager" in window)||!("Notification" in window)){
  ativar.disabled=true;
  msg(ios&&!instalado?"No iPhone: toque em Compartilhar e em Adicionar à Tela de Início, abra o painel pelo ícone e ative aqui.":"Este navegador não aceita notificações push.");
  return;
}
if(Notification.permission==="denied")msg("As notificações estão bloqueadas para o painel. Libere nos ajustes do aparelho e tente de novo.");
navigator.serviceWorker.ready.then(function(r){return r.pushManager.getSubscription();}).then(function(s){if(s)msg("Este aparelho já recebe os lembretes.");});
function b64(s){var p="=".repeat((4-s.length%4)%4),r=atob((s+p).replace(/-/g,"+").replace(/_/g,"/")),a=new Uint8Array(r.length);for(var i=0;i<r.length;i++)a[i]=r.charCodeAt(i);return a;}
ativar.onclick=function(){
  ativar.disabled=true;msg("Ativando...");
  Notification.requestPermission().then(function(perm){
    if(perm!=="granted")throw new Error("Permissão negada. Libere as notificações do painel nos ajustes do aparelho.");
    return navigator.serviceWorker.ready;
  }).then(function(r){return r.pushManager.subscribe({userVisibleOnly:true,applicationServerKey:b64(chave)});})
  .then(function(s){return fetch("/painel/push/inscrever",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify(s)});})
  .then(function(res){if(!res.ok)throw new Error("O servidor recusou ("+res.status+").");msg("Pronto: este aparelho vai receber os lembretes.");teste.disabled=false;})
  .catch(function(e){msg(e.message||String(e));}).finally(function(){ativar.disabled=false;});
};
teste.onclick=function(){
  teste.disabled=true;
  fetch("/painel/push/teste",{method:"POST"}).then(function(r){return r.json();})
  .then(function(j){msg(j.aceitos?"Teste enviado para "+j.aceitos+" aparelho(s). Se não aparecer em 1 minuto, ative de novo neste aparelho.":"Nenhum aparelho aceitou. Ative de novo neste aparelho.");})
  .catch(function(e){msg(e.message);}).finally(function(){teste.disabled=false;});
};
})();</script>`;
}
