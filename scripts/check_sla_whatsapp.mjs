import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore, FieldValue } from "firebase-admin/firestore";

const PRAZO_DIAS_UTEIS = 21;

function exigirEnv(nome) {
  const val = (process.env[nome] || "").trim();
  if (!val) throw new Error(`Variável obrigatória ausente: ${nome}`);
  return val;
}

const serviceAccount = JSON.parse(exigirEnv("FIREBASE_SERVICE_ACCOUNT"));
const META_ACCESS_TOKEN = exigirEnv("META_ACCESS_TOKEN");
const META_PHONE_NUMBER_ID = exigirEnv("META_PHONE_NUMBER_ID");
const META_API_VERSION = exigirEnv("META_API_VERSION").toLowerCase();
const META_TO_NUMBERS = exigirEnv("META_TO_NUMBER")
  .split(",")
  .map((n) => n.replace(/\D/g, ""))
  .filter(Boolean);

if (META_TO_NUMBERS.length === 0) {
  throw new Error("Nenhum número válido encontrado em META_TO_NUMBER");
}

const META_TEMPLATE_NAME = (process.env.META_TEMPLATE_NAME || "resumo_sla_cirurgias").trim();
const META_TEMPLATE_LANG = (process.env.META_TEMPLATE_LANG || "pt_BR").trim();

initializeApp({ credential: cert(serviceAccount) });
const db = getFirestore();

function hojeISO() {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/Sao_Paulo",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).format(new Date());
}

function formatarDataBR(iso) {
  const m = String(iso || "").match(/^(\d{4})-(\d{2})-(\d{2})/);
  return m ? `${m[3]}/${m[2]}/${m[1]}` : hojeISO().split("-").reverse().join("/");
}

function parseISO(iso) {
  if (!iso || !/^\d{4}-\d{2}-\d{2}$/.test(iso)) return null;
  const [y, m, d] = iso.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d));
}

function contarDiasUteis(inicioISO, fimISO) {
  const inicio = parseISO(inicioISO);
  const fim = parseISO(fimISO);
  if (!inicio || !fim || fim <= inicio) return 0;

  let uteis = 0;
  const cur = new Date(inicio.getTime());
  cur.setUTCDate(cur.getUTCDate() + 1);
  while (cur <= fim) {
    const dow = cur.getUTCDay();
    if (dow !== 0 && dow !== 6) uteis++;
    cur.setUTCDate(cur.getUTCDate() + 1);
  }
  return uteis;
}

function limparTexto(valor, fallback = "Não informado") {
  const limpo = String(valor ?? "")
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s{2,}/g, " ")
    .trim();
  return limpo || fallback;
}

function montarResumoPacientes(itens) {
  const partes = itens.map((item) => {
    const dt = formatarDataBR(item.dataConfirmacaoEmail);
    return `${item.paciente} (${item.diasUteis}d úteis, ${item.cirurgiao}, ${item.cirurgia}, conf. ${dt})`;
  });
  return limparTexto(partes.join(" | ")).slice(0, 900);
}

async function enviarResumoParaNumero(toNumber, { dataBR, resumo, total }) {
  const url = `https://graph.facebook.com/${META_API_VERSION}/${META_PHONE_NUMBER_ID}/messages`;

  const res = await fetch(url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${META_ACCESS_TOKEN}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      messaging_product: "whatsapp",
      to: toNumber,
      type: "template",
      template: {
        name: META_TEMPLATE_NAME,
        language: { code: META_TEMPLATE_LANG },
        components: [
          {
            type: "body",
            parameters: [
              { type: "text", text: dataBR },
              { type: "text", text: resumo },
              { type: "text", text: String(total) }
            ]
          }
        ]
      }
    })
  });

  if (!res.ok) {
    const texto = await res.text();
    let detalhe = texto;
    try {
      const json = JSON.parse(texto);
      detalhe = `código ${json?.error?.code ?? "?"} — ${json?.error?.message ?? texto}`;
    } catch {
      // mantém texto bruto
    }
    throw new Error(`HTTP ${res.status}: ${detalhe}`);
  }
}

async function main() {
  const hoje = hojeISO();
  const snap = await db
    .collection("cirurgias_eletivas")
    .where("emailRecebidoConfirmado", "==", true)
    .get();

  const pendentesSLA = [];

  for (const docSnap of snap.docs) {
    const reg = docSnap.data() || {};
    const status = String(reg.status || "").trim().toLowerCase();

    if (!reg.dataConfirmacaoEmail) continue;
    if (reg.realizado === true) continue;
    if (status === "realizada" || status === "autorizada para outra empresa") continue;
    if (reg.abriuNip === true) continue;
    if (reg.alerta21Enviado === true) continue;

    const diasUteis = contarDiasUteis(reg.dataConfirmacaoEmail, hoje);
    if (diasUteis < PRAZO_DIAS_UTEIS) continue;

    const dados = reg.dados || {};
    pendentesSLA.push({
      ref: docSnap.ref,
      id: docSnap.id,
      diasUteis,
      dataConfirmacaoEmail: reg.dataConfirmacaoEmail,
      paciente: limparTexto(dados.nome_paciente, "Sem nome"),
      cirurgiao: limparTexto(dados.cirurgiao, "Não informado"),
      cirurgia: limparTexto(dados.cirurgia, "Não informada")
    });
  }

  if (pendentesSLA.length === 0) {
    console.log(`Resumo ${hoje}: ${snap.size} confirmados | 0 em SLA (>21d úteis sem NIP) | 0 envios.`);
    return;
  }

  const payload = {
    dataBR: formatarDataBR(hoje),
    resumo: montarResumoPacientes(pendentesSLA),
    total: pendentesSLA.length
  };

  let enviosOk = 0;
  let falhas = 0;

  for (const numero of META_TO_NUMBERS) {
    try {
      await enviarResumoParaNumero(numero, payload);
      enviosOk++;
      console.log(`Resumo enviado para final ${numero.slice(-4)} (${pendentesSLA.length} pacientes).`);
    } catch (err) {
      falhas++;
      console.error(`Falha no envio para final ${numero.slice(-4)}: ${err.message}`);
    }
  }

  if (enviosOk > 0) {
    const batch = db.batch();
    for (const item of pendentesSLA) {
      batch.update(item.ref, {
        alerta21Enviado: true,
        alerta21EnviadoEm: FieldValue.serverTimestamp(),
        alerta21DiasUteis: item.diasUteis,
        alerta21Modo: "resumo_diario"
      });
    }
    await batch.commit();
  }

  console.log(`Resumo ${hoje}: ${snap.size} confirmados | ${pendentesSLA.length} em SLA | ${enviosOk} envios ok | ${falhas} falhas.`);
  if (falhas > 0) process.exitCode = 1;
}

main().catch((err) => {
  console.error("Erro fatal:", err.message);
  process.exit(1);
});
