// Armazenamento permanente dos arquivos enviados.
//
// No Railway o disco do container é apagado a cada deploy; só um volume
// sobrevive, e cada serviço tem um volume. Os arquivos ficam em três pastas
// do projeto:
//   public/uploads    anexos (processos, contratos, fornecedores, patrimônio...)
//   public/documentos PDFs assinados
//   uploads           anexos de etapas de fluxo e de notificações
//
// Com DADOS_DIR definido (o caminho onde o volume está montado, ex.: /data),
// cada pasta vira um link para uma subpasta do volume. O resto do código
// continua usando os mesmos caminhos. Sem DADOS_DIR (desenvolvimento), nada
// muda. Tem de rodar antes de carregar as rotas, que criam subpastas.
const fs = require('fs');
const path = require('path');

const RAIZ = path.join(__dirname, '..');
const PASTAS = [
  ['public/uploads', 'public-uploads'],
  ['public/documentos', 'documentos'],
  ['uploads', 'uploads'],
];

// Copia o que existir na pasta local para o volume, sem sobrescrever
function moverConteudo(origem, destino) {
  for (const nome of fs.readdirSync(origem)) {
    const de = path.join(origem, nome);
    const para = path.join(destino, nome);
    const st = fs.lstatSync(de);
    if (st.isDirectory()) {
      fs.mkdirSync(para, { recursive: true });
      moverConteudo(de, para);
    } else if (!fs.existsSync(para)) {
      fs.copyFileSync(de, para);
    }
  }
}

function prepararArmazenamento(dadosDir = process.env.DADOS_DIR, raiz = RAIZ) {
  if (!dadosDir) return { ativo: false };
  const base = path.resolve(dadosDir);
  fs.mkdirSync(base, { recursive: true });
  const ligadas = [];
  for (const [local, noVolume] of PASTAS) {
    const caminhoLocal = path.join(raiz, local);
    const alvo = path.join(base, noVolume);
    fs.mkdirSync(alvo, { recursive: true });

    let st = null;
    try { st = fs.lstatSync(caminhoLocal); } catch (_) { /* não existe */ }
    if (st && st.isSymbolicLink()) {
      if (path.resolve(path.dirname(caminhoLocal), fs.readlinkSync(caminhoLocal)).replace(/[\\/]+$/, '') === alvo) { ligadas.push(local); continue; }
      fs.unlinkSync(caminhoLocal);
    } else if (st && st.isDirectory()) {
      // Pasta criada no build ou antes do volume: leva o conteúdo e troca pelo link
      moverConteudo(caminhoLocal, alvo);
      fs.rmSync(caminhoLocal, { recursive: true, force: true });
    } else if (st) {
      throw new Error(`Armazenamento: ${caminhoLocal} existe e não é pasta.`);
    }
    fs.mkdirSync(path.dirname(caminhoLocal), { recursive: true });
    // No Windows (testes) link de pasta sem privilégio de admin é "junction"
    fs.symlinkSync(alvo, caminhoLocal, process.platform === 'win32' ? 'junction' : 'dir');
    ligadas.push(local);
  }
  console.log(`📦 Arquivos enviados guardados em ${base} (${ligadas.join(', ')})`);
  return { ativo: true, base, ligadas };
}

module.exports = { prepararArmazenamento, PASTAS };
