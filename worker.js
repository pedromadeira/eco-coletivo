export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // Rota manual para testar uma varredura imediata
    if (url.pathname === "/api/executar-agora") {
      try {
        const resultado = await processarSonhos(env);
        return Response.json({ ok: true, resultado });
      } catch (e) {
        return Response.json({ ok: false, erro: e.message }, { status: 500 });
      }
    }

    // Busca o registro mais recente (Eco do Dia) + histórico dos dias anteriores
    const { results } = await env.DB.prepare(
      "SELECT * FROM ecos_diarios ORDER BY data DESC, id DESC LIMIT 30"
    ).all();

    const ecoAtual = results[0] || null;
    const historico = results.slice(1);

    return new Response(renderHTML(ecoAtual, historico), {
      headers: { "content-type": "text/html;charset=UTF-8" },
    });
  },

  // Executa automaticamente às 00:01, 04:01, 08:01, 12:01, 16:01 e 20:01 (BRT)
  async scheduled(event, env, ctx) {
    ctx.waitUntil(processarSonhos(env));
  },
};

async function processarSonhos(env) {
  // Calcula data e hora atuais no horário de Brasília (UTC-3)
  const agoraBRT = new Date(Date.now() - 3 * 60 * 60 * 1000);
  const dataBRT = agoraBRT.toISOString().slice(0, 10);
  const horaBRT = agoraBRT.getUTCHours();
  const horaFormatada = `${String(horaBRT).padStart(2, "0")}:${String(
    agoraBRT.getUTCMinutes()
  ).padStart(2, "0")}`;

  // Buscas estritamente em primeira pessoa para relatos publicados HOJE
  const blocosBusca = [
    [
      '"eu sonhei que" OR "sonhei ontem que" -significado -dicionario -noticia -politica -como',
      '"I had a dream last night" OR "I dreamt that" -meaning -interpretation -lyrics -news',
    ],
    [
      '"tive um sonho estranho" OR "sonhei com um" relato -significado -horoscopo -entrevista',
      '"had the weirdest dream" OR "I dreamed about" -meaning -definition -song -movie',
    ],
    [
      '"eu sonhei" "acordei" relato -significado -sonho coletivo -projeto -politica',
      '"I woke up from a dream" OR "vivid dream last night" -meaning -analysis -article',
    ],
  ];

  const indiceBloco = Math.floor(horaBRT / 4) % blocosBusca.length;
  const consultas = blocosBusca[indiceBloco];

  const dominiosBloqueados = [
    "outraspalavras.net",
    "revistacontinente.com.br",
    "educacao.umcomo.com.br",
    "umcomo.com.br",
    "sonhoesignificado.com",
    "rivotravel.com",
    "dicionariodesonhos.com",
    "sonhos.com.br",
    "significadodossonhos.com.br",
    "significado.com",
    "personare.com.br",
    "astrocentro.com.br",
    "wemystic.com.br",
    "g1.globo.com",
    "uol.com.br",
    "folha.uol.com.br",
    "estadao.com.br",
    "cnnbrasil.com.br",
    "bbc.com",
    "wikipedia.org",
    "youtube.com",
    "spotify.com",
    "letras.mus.br",
    "vagalume.com.br",
  ];

  // Palavras que denunciam artigos de significado de sonhos no título ou URL
  const palavrasProibidas = [
    "significado",
    "o que significa",
    "significa sonhar",
    "dicionário de sonhos",
    "dicionario de sonhos",
    "interpretação de sonhos",
    "meaning of dreaming",
    "dream interpretation",
    "what does it mean to dream",
    "horóscopo",
    "horoscopo",
  ];

  const relatos = [];
  const urlsVistas = new Set();

  for (const query of consultas) {
    try {
      const resp = await fetch("https://api.tavily.com/search", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          api_key: env.TAVILY_API_KEY,
          query,
          search_depth: "basic",
          max_results: 15,
          days: 1,
          exclude_domains: dominiosBloqueados,
        }),
      });

      if (!resp.ok) continue;
      const json = await resp.json();
      const resultados = json?.results || [];

      for (const item of resultados) {
        if (!item.url || !item.content || urlsVistas.has(item.url)) continue;

        const tituloLower = (item.title || "").toLowerCase();
        const urlLower = item.url.toLowerCase();

        // Bloqueia na marra qualquer URL ou título de artigo de significado de sonhos
        if (
          palavrasProibidas.some(
            (p) => tituloLower.includes(p) || urlLower.includes(p.replace(/\s+/g, "-"))
          )
        ) {
          continue;
        }

        // Se a API informar data de publicação, exige que seja de hoje (dataBRT)
        if (item.published_date) {
          const dataItem = String(item.published_date).slice(0, 10);
          if (/^\d{4}-\d{2}-\d{2}$/.test(dataItem) && dataItem !== dataBRT) {
            continue;
          }
        }

        urlsVistas.add(item.url);

        let dominio = "web";
        try {
          dominio = new URL(item.url).hostname.replace("www.", "");
        } catch (_) {}

        relatos.push({
          id: relatos.length + 1,
          autor: dominio,
          sub: "Relato",
          titulo: item.title || "Relato coletado",
          texto: `${item.title || ""}. ${item.content.slice(0, 450)}`.trim(),
          url: item.url,
          data_pub: item.published_date ? String(item.published_date).slice(0, 10) : dataBRT,
        });
      }
    } catch (_) {}
  }

  if (relatos.length === 0) {
    return {
      data: dataBRT,
      atualizado_em: horaFormatada,
      status: "Nenhum relato publicado hoje passou no filtro neste ciclo.",
    };
  }

  // Verifica se já existe um "Eco do Dia" registrado para a data de hoje
  const registroHoje = await env.DB.prepare(
    "SELECT * FROM ecos_diarios WHERE chave = ?"
  )
    .bind(dataBRT)
    .first();

  let contextoDia = "";
  let fontesAnteriores = [];

  if (
    registroHoje &&
    registroHoje.titulo_padrao !== "Sonhos Coletivos" &&
    registroHoje.titulo_padrao !== "Cenas de avião e perseguição"
  ) {
    try {
      fontesAnteriores = JSON.parse(registroHoje.fontes_json || "[]");
    } catch (_) {}
    contextoDia = `
CONTEXTO DO DIA ATUAL (já registrado mais cedo hoje):
- Título atual: "${registroHoje.titulo_padrao}"
- Resumo atual: "${registroHoje.resumo}"
- Quantidade atual de relatos: ${registroHoje.quantidade}

Se os novos relatos reais em 1ª pessoa reforçarem ou ampliarem o mesmo tema, indique "mesmo_tema": true para somarmos as novas fontes.
Se surgir um padrão diferente e mais claro entre os novos relatos reais, defina "mesmo_tema": false.`;
  }

  const listaFormatada = relatos
    .map((r) => `[ID ${r.id}] (${r.autor}): ${r.texto}`)
    .join("\n\n");

  const prompt = `Você é um filtro implacável de relatos reais de sonhos publicados hoje (${dataBRT}).
Abaixo estão trechos coletados na internet.
${contextoDia}

REGRAS OBRIGATÓRIAS DE DESCARTE:
1. DESCARTE qualquer artigo de "o que significa sonhar com...", dicionário de sonhos, guia, blog explicativo ou texto que explique significados simbólicos.
2. DESCARTE textos que usem "sonho" no sentido figurado (sonho de consumo, projeto social, sonho coletivo, política, entrevista, ONG, livro, filme, música).
3. ACEITE APENAS textos em que uma pessoa real narra, em primeira pessoa ("eu sonhei", "sonhei que", "tive um sonho", "I had a dream", "I dreamt"), uma cena específica que viu dormindo.

TAREFA:
- Selecione APENAS os IDs que forem relatos reais de sonhos em primeira pessoa.
- Se NENHUM relato for válido, devolva "ids": [] e "titulo_padrao": "".
- Caso haja relatos válidos, identifique o que há de concreto neles (cenário, ação, objeto ou sensação).
- Responda ESTRITAMENTE em JSON válido, sem texto fora do JSON:
{
  "mesmo_tema": false,
  "titulo_padrao": "Título concreto e específico em português (máx 6 palavras)",
  "resumo": "Resumo direto e objetivo em português (2 a 3 frases) do que essas pessoas realmente descreveram nos sonhos selecionados.",
  "ids": [1, 4]
}

TEXTOS COLETADOS:
${listaFormatada}`;

  const aiResp = await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
    messages: [{ role: "user", content: prompt }],
    max_tokens: 450,
  });

  const textoResp = (aiResp.response || "").trim();
  const matchJson = textoResp.match(/\{[\s\S]*\}/);
  if (!matchJson) {
    throw new Error("Resposta fora do formato JSON: " + textoResp.slice(0, 150));
  }

  const dados = JSON.parse(matchJson[0]);
  const idsValidos = Array.isArray(dados.ids) ? dados.ids : [];
  const novasFontes = relatos
    .filter((r) => idsValidos.includes(r.id))
    .map((r) => ({
      autor: r.autor,
      sub: r.sub,
      titulo: r.titulo,
      url: r.url,
    }));

  if (novasFontes.length === 0) {
    return {
      data: dataBRT,
      atualizado_em: horaFormatada,
      status: "Nenhum relato real em primeira pessoa de hoje passou no filtro da IA.",
    };
  }

  let fontesFinais = novasFontes;
  if (
    registroHoje &&
    dados.mesmo_tema === true &&
    registroHoje.titulo_padrao !== "Sonhos Coletivos" &&
    registroHoje.titulo_padrao !== "Cenas de avião e perseguição"
  ) {
    const mapa = new Map();
    for (const f of [...fontesAnteriores, ...novasFontes]) {
      if (f.url) mapa.set(f.url, f);
    }
    fontesFinais = Array.from(mapa.values());
  }

  const quantidadeFinal = fontesFinais.length;
  const turnoLabel = `Atualizado às ${horaFormatada}`;

  await env.DB.prepare(
    `INSERT INTO ecos_diarios (chave, data, turno, titulo_padrao, resumo, quantidade, fontes_json, atualizado_em)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(chave) DO UPDATE SET
       turno = excluded.turno,
       titulo_padrao = excluded.titulo_padrao,
       resumo = excluded.resumo,
       quantidade = excluded.quantidade,
       fontes_json = excluded.fontes_json,
       atualizado_em = excluded.atualizado_em`
  )
    .bind(
      dataBRT,
      dataBRT,
      turnoLabel,
      dados.titulo_padrao || "Relatos do dia",
      dados.resumo || "Relatos em primeira pessoa filtrados neste ciclo.",
      quantidadeFinal,
      JSON.stringify(fontesFinais),
      horaFormatada
    )
    .run();

  return {
    data: dataBRT,
    atualizado_em: horaFormatada,
    mesmo_tema: Boolean(dados.mesmo_tema),
    total_fontes: quantidadeFinal,
    titulo_padrao: dados.titulo_padrao,
  };
}

function renderHTML(ecoAtual, historico) {
  const formatarData = (iso) => {
    if (!iso) return "";
    const [a, m, d] = iso.split("-");
    return `${d}/${m}/${a}`;
  };

  let fontesHTML = "";
  if (ecoAtual) {
    try {
      const fontes = JSON.parse(ecoAtual.fontes_json || "[]");
      fontesHTML = fontes
        .map(
          (f) => `
          <a class="fonte" href="${f.url}" target="_blank" rel="noopener noreferrer">
            <div class="fonte-topo">${f.autor}</div>
            <div class="fonte-titulo">${f.titulo}</div>
          </a>`
        )
        .join("");
    } catch (_) {}
  }

  const historicoHTML = historico
    .map(
      (item) => `
      <div class="hist-item">
        <span class="hist-data">${formatarData(item.data)}</span>
        <span class="hist-titulo">${item.titulo_padrao}</span>
        <span class="hist-qtd">${item.quantidade} relatos</span>
      </div>`
    )
    .join("");

  return `<!DOCTYPE html>
<html lang="pt-BR">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>Eco Coletivo</title>
  <style>
    :root { --bg: #07080c; --card: #11131b; --line: #232635; --txt: #f0f2f8; --muted: #8b92a8; --accent: #7c9cff; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: var(--bg); color: var(--txt); font-family: system-ui, -apple-system, sans-serif; line-height: 1.5; padding: 32px 18px 64px; }
    main { max-width: 720px; margin: 0 auto; }
    header { margin-bottom: 32px; display: flex; justify-content: space-between; align-items: baseline; border-bottom: 1px solid var(--line); padding-bottom: 14px; }
    .brand { font-size: 0.9rem; letter-spacing: 0.14em; text-transform: uppercase; color: var(--muted); }
    .status { font-size: 0.78rem; color: var(--accent); display: flex; align-items: center; gap: 6px; }
    .dot { width: 7px; height: 7px; border-radius: 50%; background: var(--accent); box-shadow: 0 0 10px var(--accent); }
    .card { background: var(--card); border: 1px solid var(--line); border-radius: 14px; padding: 26px; margin-bottom: 30px; }
    .label { font-size: 0.75rem; text-transform: uppercase; letter-spacing: 0.12em; color: var(--accent); margin-bottom: 10px; }
    h1 { font-size: 1.85rem; line-height: 1.2; margin-bottom: 14px; font-weight: 600; }
    .resumo { color: #cfd5e6; font-size: 1.02rem; margin-bottom: 20px; }
    .meta { font-size: 0.85rem; color: var(--muted); margin-bottom: 18px; }
    .fontes { display: grid; gap: 10px; }
    .fonte { display: block; text-decoration: none; color: inherit; background: rgba(255,255,255,0.02); border: 1px solid var(--line); border-radius: 10px; padding: 12px 14px; transition: border-color .2s; }
    .fonte:hover { border-color: var(--accent); }
    .fonte-topo { font-size: 0.75rem; color: var(--muted); margin-bottom: 4px; }
    .fonte-titulo { font-size: 0.92rem; color: var(--txt); }
    h2 { font-size: 0.85rem; text-transform: uppercase; letter-spacing: 0.12em; color: var(--muted); margin-bottom: 12px; }
    .hist-item { display: flex; justify-content: space-between; align-items: center; gap: 12px; padding: 12px 0; border-bottom: 1px solid var(--line); font-size: 0.92rem; }
    .hist-data { color: var(--muted); font-variant-numeric: tabular-nums; white-space: nowrap; }
    .hist-titulo { flex: 1; }
    .hist-qtd { font-size: 0.78rem; color: var(--accent); white-space: nowrap; }
  </style>
</head>
<body>
  <main>
    <header>
      <div class="brand">Eco Coletivo</div>
      <div class="status"><span class="dot"></span> Ativo</div>
    </header>

    ${
      ecoAtual
        ? `<section class="card">
            <div class="label">${formatarData(ecoAtual.data)}${
            ecoAtual.atualizado_em ? ` · atualizado às ${ecoAtual.atualizado_em}` : ""
          }</div>
            <h1>${ecoAtual.titulo_padrao}</h1>
            <p class="resumo">${ecoAtual.resumo}</p>
            <div class="meta">${ecoAtual.quantidade} relatos reais agrupados</div>
            <div class="fontes">${fontesHTML}</div>
          </section>`
        : `<section class="card">
            <div class="label">Inicializando</div>
            <h1>Aguardando primeira leitura</h1>
            <p class="resumo">O arquivo ainda não possui registros. As leituras automáticas ocorrem a cada 4 horas, virando o dia às 00:01.</p>
          </section>`
    }

    ${
      historico.length
        ? `<section>
            <h2>Arquivo anterior</h2>
            ${historicoHTML}
          </section>`
        : ""
    }
  </main>
</body>
</html>`;
}
