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

  // Comunidades reais de sonhos no Reddit (JSON público, sem precisar de chave)
  const subreddits = ["Dreams", "Precognition", "Nightmares"];
  const relatos = [];
  const idsVistos = new Set();

  for (const sub of subreddits) {
    try {
      const resp = await fetch(`https://www.reddit.com/r/${sub}/new.json?limit=25`, {
        headers: {
          "User-Agent": "EcoColetivo/1.0 (by /u/eco_coletivo_bot)",
          Accept: "application/json",
        },
      });

      if (!resp.ok) continue;
      const json = await resp.json();
      const posts = json?.data?.children || [];

      for (const item of posts) {
        const post = item?.data;
        if (!post || !post.id || idsVistos.has(post.id)) continue;

        // Filtra apenas posts publicados HOJE no horário de Brasília (UTC-3)
        const postDateBRT = new Date(post.created_utc * 1000 - 3 * 60 * 60 * 1000)
          .toISOString()
          .slice(0, 10);

        if (postDateBRT !== dataBRT) continue;

        const titulo = (post.title || "").trim();
        const corpo = (post.selftext || "").trim();

        // Ignora posts vazios, perguntas curtas ou links sem relato
        if (!titulo || (corpo.length < 40 && titulo.length < 40)) continue;

        idsVistos.add(post.id);
        relatos.push({
          id: relatos.length + 1,
          autor: `u/${post.author || "anon"}`,
          sub: `r/${sub}`,
          titulo,
          texto: `${titulo}. ${corpo.slice(0, 450)}`.trim(),
          url: `https://www.reddit.com${post.permalink}`,
        });
      }
    } catch (_) {}
  }

  // Fallback opcional via Tavily caso o Reddit bloqueie algum IP no ciclo
  if (relatos.length === 0 && env.TAVILY_API_KEY) {
    for (const sub of ["Dreams", "Precognition"]) {
      try {
        const resp = await fetch("https://api.tavily.com/search", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            api_key: env.TAVILY_API_KEY,
            query: `site:reddit.com/r/${sub} "dream" OR "dreamt" OR "had a dream"`,
            search_depth: "basic",
            max_results: 15,
            days: 1,
          }),
        });

        if (!resp.ok) continue;
        const json = await resp.json();
        for (const item of json?.results || []) {
          if (!item.url || !item.content || idsVistos.has(item.url)) continue;
          idsVistos.add(item.url);
          relatos.push({
            id: relatos.length + 1,
            autor: `r/${sub}`,
            sub: `r/${sub}`,
            titulo: item.title || "Relato no Reddit",
            texto: `${item.title || ""}. ${item.content.slice(0, 450)}`.trim(),
            url: item.url,
          });
        }
      } catch (_) {}
    }
  }

  if (relatos.length === 0) {
    return {
      data: dataBRT,
      atualizado_em: horaFormatada,
      status: "Nenhum relato novo encontrado hoje no Reddit neste ciclo.",
    };
  }

  // Verifica se já existe um "Eco do Dia" válido registrado hoje
  const registroHoje = await env.DB.prepare(
    "SELECT * FROM ecos_diarios WHERE chave = ?"
  )
    .bind(dataBRT)
    .first();

  const titulosAntigos = new Set([
    "Sonhos Coletivos",
    "Cenas de avião e perseguição",
    "Sonhos Reais",
    "Sonhos Vividos",
  ]);

  let contextoDia = "";
  let fontesAnteriores = [];

  if (registroHoje && !titulosAntigos.has(registroHoje.titulo_padrao)) {
    try {
      fontesAnteriores = JSON.parse(registroHoje.fontes_json || "[]");
    } catch (_) {}
    contextoDia = `
CONTEXTO DO DIA ATUAL (já registrado mais cedo hoje):
- Título atual: "${registroHoje.titulo_padrao}"
- Resumo atual: "${registroHoje.resumo}"
- Quantidade atual de relatos: ${registroHoje.quantidade}

Se os novos relatos reforçarem ou ampliarem o mesmo tema, indique "mesmo_tema": true para somarmos as novas fontes.
Se surgir um padrão diferente e mais claro entre os novos relatos, defina "mesmo_tema": false.`;
  }

  // Limita a quantidade enviada para a IA para manter a resposta rápida e precisa
  const relatosParaIA = relatos.slice(0, 30);
  const listaFormatada = relatosParaIA
    .map((r) => `[ID ${r.id}] (${r.sub}): ${r.texto}`)
    .join("\n\n");

  const prompt = `Você é um analista de padrões em relatos reais de sonhos publicados hoje (${dataBRT}) em comunidades do Reddit (r/Dreams, r/Precognition, r/Nightmares).
Os relatos estão em inglês, mas sua resposta deve ser 100% em português do Brasil.
${contextoDia}

TAREFA:
1. Ignore posts que sejam apenas perguntas sobre significado de sonhos, memes, piadas ou desabafos sem sonho real.
2. Priorize relatos concretos onde a pessoa descreve o que viu dormindo.
3. Encontre o ÚNICO tema, cenário, elemento ou sensação que MAIS se repete entre relatos DIFERENTES publicados hoje.
4. NÃO use títulos genéricos como "Sonhos Coletivos", "Sonhos Reais" ou "Sonhos Vívidos". Seja concreto e específico (ex: "Fuga de enchentes e casas antigas", "Reencontro com familiares falecidos", "Perda de controle em estradas").
5. Responda ESTRITAMENTE em JSON válido, sem texto fora do JSON:
{
  "mesmo_tema": false,
  "titulo_padrao": "Título concreto em português (máx 6 palavras)",
  "resumo": "Explicação objetiva e envolvente em português (2 a 3 frases) do que essas pessoas relataram hoje em comum, citando detalhes reais das cenas.",
  "ids": [1, 4, 9]
}

RELATOS DE HOJE:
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
  const novasFontes = relatosParaIA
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
      status: "Nenhum padrão claro identificado entre os relatos analisados neste ciclo.",
    };
  }

  let fontesFinais = novasFontes;
  if (
    registroHoje &&
    dados.mesmo_tema === true &&
    !titulosAntigos.has(registroHoje.titulo_padrao)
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
      dados.titulo_padrao || "Padrão em observação",
      dados.resumo || "Padrão detectado entre os relatos coletados hoje.",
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
    total_coletados_hoje: relatos.length,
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
            <div class="fonte-topo">${f.sub ? `${f.sub} · ` : ""}${f.autor}</div>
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
