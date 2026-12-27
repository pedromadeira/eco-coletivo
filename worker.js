/**
 * Cloudflare Worker - Eco Coletivo
 *
 * Responsável por:
 * 1. Receber relatos de sonhos via POST /api/ingerir (autenticado via INGEST_TOKEN).
 * 2. Sintetizar o padrão coletivo usando Workers AI (Llama 3.3), tratando respostas
 *    tanto em string quanto em objeto JSON para evitar erros de ".trim is not a function".
 * 3. Armazenar o resultado mais recente no KV (ECO_KV) e servir via GET /api/eco (ou GET /).
 */

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization",
};

/**
 * Helper para devolver respostas JSON padronizadas com CORS.
 */
function jsonResponse(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...CORS_HEADERS,
    },
  });
}

/**
 * Retorna data e hora atuais no fuso de Brasília (UTC-3).
 */
function getAgoraBRT() {
  const agoraBRT = new Date(Date.now() - 3 * 60 * 60 * 1000);
  const iso = agoraBRT.toISOString();
  return {
    data: iso.slice(0, 10), // YYYY-MM-DD
    hora: iso.slice(11, 16), // HH:MM
  };
}

/**
 * Converte a resposta da Workers AI em string segura, evitando:
 * "(aiResp.response || '').trim is not a function"
 */
function normalizarRespostaIA(rawResponse) {
  if (typeof rawResponse === "string") {
    return rawResponse.trim();
  }
  if (rawResponse && typeof rawResponse === "object") {
    try {
      return JSON.stringify(rawResponse).trim();
    } catch (_) {
      return "";
    }
  }
  return "";
}

/**
 * Extrai um objeto JSON válido da resposta da IA, mesmo que venha
 * envolvida em blocos Markdown (```json ... ```) ou texto extra.
 */
function extrairJSONSeguro(texto) {
  if (!texto) return null;

  // Tenta parse direto primeiro
  try {
    return JSON.parse(texto);
  } catch (_) {
    // Segue para extração por bloco
  }

  // Remove cercas markdown se existirem
  const semCercas = texto
    .replace(/```json\s*/gi, "")
    .replace(/```/g, "")
    .trim();

  try {
    return JSON.parse(semCercas);
  } catch (_) {
    // Tenta capturar o primeiro objeto {...}
  }

  const inicio = semCercas.indexOf("{");
  const fim = semCercas.lastIndexOf("}");
  if (inicio !== -1 && fim > inicio) {
    try {
      return JSON.parse(semCercas.slice(inicio, fim + 1));
    } catch (_) {
      return null;
    }
  }

  return null;
}

export default {
  async fetch(request, env) {
    try {
      const url = new URL(request.url);
      const { pathname } = url;

      // Responde preflight CORS
      if (request.method === "OPTIONS") {
        return new Response(null, { status: 204, headers: CORS_HEADERS });
      }

      // ---------------------------------------------------------
      // ROTA 1: Leitura do último Eco Coletivo (GET / ou GET /api/eco)
      // ---------------------------------------------------------
      if (
        request.method === "GET" &&
        (pathname === "/" || pathname === "/api/eco" || pathname === "/api/status")
      ) {
        let salvo = null;
        if (env.ECO_KV) {
          try {
            const raw = await env.ECO_KV.get("ultimo_eco");
            if (raw) salvo = JSON.parse(raw);
          } catch (kvErr) {
            console.error("Erro ao ler KV:", kvErr);
          }
        }

        if (!salvo) {
          const { data, hora } = getAgoraBRT();
          return jsonResponse({
            ok: true,
            resultado: {
              data,
              atualizado_em: hora,
              status: "Aguardando primeiro envio de relatos de hoje.",
              titulo: "Eco Coletivo",
              resumo: "Ainda não há relatos processados para hoje.",
              temas: [],
              total_fontes: 0,
              fontes: [],
            },
          });
        }

        return jsonResponse({ ok: true, resultado: salvo });
      }

      // ---------------------------------------------------------
      // ROTA 2: Ingestão de relatos (POST /api/ingerir)
      // ---------------------------------------------------------
      if (request.method === "POST" && pathname === "/api/ingerir") {
        // Validação opcional do Bearer Token se INGEST_TOKEN estiver configurado no Worker
        if (env.INGEST_TOKEN) {
          const authHeader = request.headers.get("Authorization") || "";
          const esperado = `Bearer ${env.INGEST_TOKEN}`;
          if (authHeader !== esperado) {
            return jsonResponse({ ok: false, erro: "Nao autorizado." }, 401);
          }
        }

        let body;
        try {
          body = await request.json();
        } catch (_) {
          return jsonResponse({ ok: false, erro: "JSON invalido no corpo da requisicao." }, 400);
        }

        const relatos = Array.isArray(body?.relatos) ? body.relatos : [];
        const { data, hora } = getAgoraBRT();

        // Se não vier nenhum relato, não sobrescreve o KV existente
        if (relatos.length === 0) {
          return jsonResponse({
            ok: true,
            resultado: {
              data,
              atualizado_em: hora,
              status: "Nenhum relato de hoje recebido neste envio.",
            },
          });
        }

        // Prepara resumo compacto dos relatos para enviar à Workers AI
        const contexto = relatos
          .slice(0, 15)
          .map((r, i) => {
            const titulo = String(r.titulo || "").trim();
            const texto = String(r.texto || "").trim().slice(0, 450);
            const urlFonte = String(r.url || "").trim();
            return `[${i + 1}] Título: ${titulo}\nRelato: ${texto}\nFonte: ${urlFonte}`;
          })
          .join("\n\n");

        let analise = {
          titulo: "Números Sonhados Hoje",
          resumo: "",
          temas: [],
          numeros: [],
        };

        if (env.AI && typeof env.AI.run === "function") {
          const promptSistema =
            "Você é o curador do projeto Eco Coletivo focado em SONHOS COM NÚMEROS. " +
            "Analise os relatos abaixo e extraia SOMENTE números que as pessoas realmente disseram ter sonhado. " +
            "Ignore datas de publicação, horários do post ou textos fora de contexto (como notícias, loterias genéricas ou significados). " +
            "Responda SOMENTE em JSON válido com as chaves: " +
            '{"titulo": "título curto em português", "resumo": "síntese de 2 a 3 frases sobre os números mais citados e o contexto dos sonhos", "temas": ["7", "23", "11"], "numeros": [{"numero": "7", "ocorrencias": 3}]}. ' +
            "Ordene o array 'numeros' da maior para a menor ocorrência e coloque os principais números também em 'temas'.";

          const aiResp = await env.AI.run("@cf/meta/llama-3.3-70b-instruct-fp8-fast", {
            messages: [
              { role: "system", content: promptSistema },
              { role: "user", content: contexto },
            ],
            max_tokens: 512,
          });

          // Garante compatibilidade tanto se aiResp.response vier como objeto ou string
          const rawObj =
            aiResp?.response && typeof aiResp.response === "object"
              ? aiResp.response
              : null;
          const rawText = normalizarRespostaIA(aiResp?.response);
          const parsed = rawObj || extrairJSONSeguro(rawText);

          if (parsed && typeof parsed === "object") {
            const numerosNormalizados = Array.isArray(parsed.numeros)
              ? parsed.numeros
                  .map((n) => ({
                    numero: String(n?.numero ?? n).trim(),
                    ocorrencias: Math.max(1, Number(n?.ocorrencias) || 1),
                  }))
                  .filter((n) => n.numero.length > 0)
                  .sort((a, b) => b.ocorrencias - a.ocorrencias)
                  .slice(0, 12)
              : [];

            analise = {
              titulo: String(parsed.titulo || "Números Sonhados Hoje").trim(),
              resumo: String(parsed.resumo || rawText).trim(),
              temas: Array.isArray(parsed.temas)
                ? parsed.temas.map((t) => String(t).trim()).filter(Boolean).slice(0, 8)
                : numerosNormalizados.map((n) => n.numero).slice(0, 8),
              numeros: numerosNormalizados,
            };
          } else {
            analise = {
              titulo: "Números Sonhados Hoje",
              resumo: rawText || "Padrão de números sintetizado a partir dos relatos recentes.",
              temas: [],
              numeros: [],
            };
          }
        } else {
          // Fallback caso o binding env.AI não esteja vinculado
          analise = {
            titulo: "Números Sonhados Hoje",
            resumo: relatos[0]?.texto?.slice(0, 280) || "Relatos recebidos com sucesso.",
            temas: [],
            numeros: [],
          };
        }

        const resultado = {
          data,
          atualizado_em: hora,
          status: "ok",
          titulo: analise.titulo,
          resumo: analise.resumo,
          temas: analise.temas,
          numeros: analise.numeros,
          total_fontes: relatos.length,
          fontes: relatos.slice(0, 10).map((r) => ({
            autor: String(r.autor || "web"),
            sub: String(r.sub || "Web"),
            titulo: String(r.titulo || ""),
            url: String(r.url || ""),
          })),
        };

        // Salva no KV se o binding ECO_KV estiver configurado
        if (env.ECO_KV) {
          await env.ECO_KV.put("ultimo_eco", JSON.stringify(resultado));
        }

        return jsonResponse({ ok: true, resultado });
      }

      return jsonResponse({ ok: false, erro: "Rota nao encontrada." }, 404);
    } catch (err) {
      return jsonResponse(
        {
          ok: false,
          erro: err instanceof Error ? err.message : String(err),
        },
        500
      );
    }
  },
};