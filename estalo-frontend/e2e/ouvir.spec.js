/**
 * Tela "Ouvir": a conversa de dois locutores gerada a partir de um deck.
 *
 * O que estes testes seguram, e por que cada coisa importa:
 *
 *   - **O ciclo de vida.** Diferente dos outros modos, o áudio não
 *     existe até alguém mandar gerar. São três estados de entrada (nada,
 *     roteiro-sem-áudio, pronto) e errar qual aparece deixa a pessoa
 *     pagando IA de novo por um áudio que ela já tem.
 *   - **A fila é conduzida pelo cliente.** Um episódio não cabe no
 *     maxDuration de 60s de uma função serverless, então a tela pede
 *     bloco por bloco. Se ela pedir blocos a menos, o áudio sai cortado
 *     e ninguém percebe até ouvir.
 *   - **Offline não é erro.** Com o áudio no aparelho, falhar ao
 *     consultar o servidor não deve virar caixa vermelha: quem conta que
 *     está sem rede é a faixa do rodapé, uma vez. Esse defeito existiu e
 *     foi visto rodando -- o player tocava normalmente com um erro em
 *     cima dele.
 *
 * Não depende do backend nem da IA: a API é simulada aqui.
 */
import { test, expect } from "@playwright/test";

const CAMINHOS_API = /^\/(auth|folders|decks|cards|study|notificacoes)(\/|$)/;

const DECK = {
  id: 10, title: "Farmacologia", description: null, folder_id: null,
  created_at: "2026-01-01T00:00:00", total_cards: 4, memorization_pct: 0,
};

const CAPITULOS = [
  { indice: 0, titulo: "Penicilinas e segurança", caracteres: 566 },
  { indice: 1, titulo: "Resistência: betalactamases", caracteres: 472 },
  { indice: 2, titulo: "Inibidores de betalactamase", caracteres: 681 },
];

function tokenFalso() {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "1", exp: 9999999999 })}.assinatura-de-teste`;
}

/** Bytes de "MP3": ninguém escuta num teste, só importa que cheguem. */
function mp3Falso() {
  return Buffer.alloc(4000, 0);
}

/**
 * `estado`: "nada" (nem roteiro), "roteiro" (escrito, áudio não gravado
 * aqui), "atrasado" (roteiro existe e os cards mudaram depois).
 * `semRede`: toda chamada à API falha, pra simular o avião.
 */
async function abrirOuvir(page, { estado = "nada", semRede = false, semEspaco = false, noServidor = 0, quebrar = null, segundoPlano = false, gravacao = null } = {}) {
  // `ref` é o servidor de mentira, e também o painel de controle do teste:
  // `ref.quebrar` passa a derrubar aquele bloco, `ref.versao` finge um
  // roteiro reescrito (inclusive por outro aparelho).
  // `ref.segundoPlano` liga a gravação NO SERVIDOR (fila configurada);
  // `ref.gravacao` é o que o servidor diz da gravação em curso, e o teste
  // a faz andar mexendo nele e em `ref.noServidor`.
  const ref = { blocosPedidos: [], formatos: [], roteirosPedidos: [], gravarPedidos: [], quebrar: null,
                versao: "2026-11-05T10:00:00", noServidor: 0, segundoPlano: false, gravacao: null };

  await page.route("**/*", async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    if (!["xhr", "fetch"].includes(req.resourceType()) || !CAMINHOS_API.test(p)) return route.continue();
    if (semRede) return route.abort("failed");

    const json = (c, s = 200) => route.fulfill({ status: s, contentType: "application/json", body: JSON.stringify(c) });

    const bloco = p.match(/^\/decks\/10\/audio\/bloco\/(\d+)$/);
    if (bloco) {
      const i = Number(bloco[1]);
      ref.blocosPedidos.push(i);
      ref.formatos.push(new URL(req.url()).searchParams.get("formato"));
      // Derruba só este bloco: é o 503 do provedor no meio da fila.
      if (i === ref.quebrar) return json({ detail: "Serviço de IA indisponível." }, 503);
      return route.fulfill({
        status: 200,
        contentType: "audio/mpeg",
        headers: { "X-Taxa-Amostragem": "24000", "X-Amostras": "12000", "X-Origem": ref.noServidor ? "servidor" : "gravado" },
        body: mp3Falso(),
      });
    }
    if (p === "/decks/10/audio/roteiro") {
      ref.roteirosPedidos.push(new URL(req.url()).search);
      ref.estado = "roteiro";
      return json({ existe: true, desatualizado: false, total_blocos: 3, capitulos: CAPITULOS, criado_em: ref.versao });
    }
    if (p === "/decks/10/audio/gravar") {
      ref.gravarPedidos.push(new URL(req.url()).search);
      if (!ref.segundoPlano) return json({ em_segundo_plano: false, existe: ref.estado !== "nada" });
      const refazer = new URL(req.url()).search.includes("refazer");
      ref.gravacao = { status: "gravando", erro: null, etapa: (ref.estado === "nada" || refazer) ? "roteiro" : "audio" };
      return json({ em_segundo_plano: true, ...estadoDoServidor() });
    }
    if (p === "/decks/10/audio") {
      if (req.method() === "DELETE") return route.fulfill({ status: 204, body: "" });
      return json(estadoDoServidor());
    }
    function estadoDoServidor() {
      if (ref.estado === "nada") return { existe: false, gravacao: ref.gravacao };
      return {
        gravacao: ref.gravacao,
        existe: true,
        desatualizado: ref.estado === "atrasado",
        total_blocos: 3,
        capitulos: CAPITULOS,
        criado_em: ref.versao,
        blocos_no_servidor: ref.noServidor,
      };
    }

    if (p === "/auth/me") return json({ id: 1, email: "estudante@estalo.dev", created_at: "2026-03-05T14:20:00", is_admin: false, cards_por_sessao: 15 });
    if (p === "/auth/me/quota") return json({ consumido: 0, limite: 50000, restante: 50000, renova_em: "2026-12-01T03:00:00" });
    if (p === "/folders") return json([]);
    if (p === "/decks") return json([DECK]);
    return json({});
  });

  ref.estado = estado === "nada" ? "nada" : estado;
  ref.noServidor = noServidor;
  ref.quebrar = quebrar;
  ref.segundoPlano = segundoPlano;
  ref.gravacao = gravacao;

  // addInitScript, não page.evaluate depois do goto: o token precisa
  // existir ANTES de qualquer script da página rodar, senão o App monta
  // deslogado e o RequireAuth joga pro /login. Com evaluate havia uma
  // corrida -- a maior parte das vezes passava, e de vez em quando o
  // teste caía na tela de login sem explicação.
  await page.addInitScript((t) => {
    localStorage.setItem("estalo_token", t);
    localStorage.setItem("estalo_ultimo_usuario", JSON.stringify({ id: 1, email: "estudante@estalo.dev" }));
  }, tokenFalso());

  // Aparelho cheio: o localStorage recusa o registro do áudio. É o que um
  // iPhone perto do teto faz, e é a falha mais cruel do caminho -- chega
  // DEPOIS de a geração inteira ter sido paga.
  if (semEspaco) {
    await page.addInitScript(() => {
      const original = Storage.prototype.setItem;
      Storage.prototype.setItem = function (chave, valor) {
        if (chave === "estalo_audio_decks") {
          const e = new Error("QuotaExceededError");
          e.name = "QuotaExceededError";
          throw e;
        }
        return original.call(this, chave, valor);
      };
    });
  }

  // A tela exige o deck no state da rota (mesmo padrão das irmãs). O
  // caminho de verdade é Dashboard -> deck -> Outros modos -> Ouvir;
  // aqui vamos direto, com o state posto na mão.
  await irPraOuvir(page);
  return ref;
}

/** Entra na rota de Ouvir com o deck no history state, e espera a tela. */
async function irPraOuvir(page) {
  await page.goto("/");
  await page.waitForSelector(".pagina");
  await page.evaluate((d) => {
    window.history.replaceState({ usr: { deck: d } }, "", `/deck/${d.id}/ouvir`);
    window.dispatchEvent(new PopStateEvent("popstate", { state: { usr: { deck: d } } }));
  }, DECK);
  await page.waitForSelector(".ouvir-vazio, .ouvir-player, .ouvir-gerando");
}

test.describe("Ouvir", () => {
  test("deck sem nada oferece gerar a conversa", async ({ page }) => {
    await abrirOuvir(page, { estado: "nada" });
    await expect(page.locator(".ouvir-vazio-titulo")).toHaveText("Ouvir este deck");
    await expect(page.getByRole("button", { name: "Gerar conversa" })).toBeVisible();
    await expect(page.locator(".ouvir-vazio-fatos")).toContainText("Rafael e Beatriz");
  });

  test("roteiro pronto sem áudio aqui oferece só gravar", async ({ page }) => {
    await abrirOuvir(page, { estado: "roteiro" });
    await expect(page.locator(".ouvir-vazio-titulo")).toHaveText("Falta gravar neste aparelho");
    await expect(page.getByRole("button", { name: "Gravar áudio" })).toBeVisible();
    // Não repete a propaganda: quem chegou aqui já decidiu.
    await expect(page.locator(".ouvir-vazio-fatos")).toHaveCount(0);
  });

  test("gerar pede TODOS os blocos, em ordem, e abre o player", async ({ page }) => {
    const ref = await abrirOuvir(page, { estado: "nada" });
    await page.getByRole("button", { name: "Gerar conversa" }).click();

    await expect(page.locator(".ouvir-player")).toBeVisible({ timeout: 20000 });
    expect(ref.blocosPedidos).toEqual([0, 1, 2]);

    const capitulos = page.locator(".ouvir-capitulo-nome");
    await expect(capitulos).toHaveCount(3);
    await expect(capitulos.first()).toHaveText("Penicilinas e segurança");
  });

  test("durante a gravação mostra o progresso e avisa pra não sair", async ({ page }) => {
    await abrirOuvir(page, { estado: "nada" });
    await page.getByRole("button", { name: "Gerar conversa" }).click();
    await expect(page.locator(".ouvir-gerando")).toContainText("Mantenha esta tela aberta");
    await expect(page.locator(".ouvir-player")).toBeVisible({ timeout: 20000 });
  });

  test("card mudado depois acende o aviso de atrasado", async ({ page }) => {
    const ref = await abrirOuvir(page, { estado: "nada" });
    await page.getByRole("button", { name: "Gerar conversa" }).click();
    await expect(page.locator(".ouvir-player")).toBeVisible({ timeout: 20000 });
    await expect(page.locator(".ouvir-aviso-velho")).toHaveCount(0);

    ref.estado = "atrasado";
    await irPraOuvir(page);
    await expect(page.locator(".ouvir-aviso-velho")).toContainText("Este áudio está atrasado");
  });

  test("o áudio sobrevive a recarregar a página", async ({ page }) => {
    await abrirOuvir(page, { estado: "nada" });
    await page.getByRole("button", { name: "Gerar conversa" }).click();
    await expect(page.locator(".ouvir-player")).toBeVisible({ timeout: 20000 });

    await irPraOuvir(page);
    await expect(page.locator(".ouvir-player")).toBeVisible();
    await expect(page.locator(".ouvir-acao-desc").first()).toContainText("Toca sem internet");
  });

  test("sem rede, com cópia no aparelho, o player aparece sem caixa de erro", async ({ page }) => {
    await abrirOuvir(page, { estado: "nada" });
    await page.getByRole("button", { name: "Gerar conversa" }).click();
    await expect(page.locator(".ouvir-player")).toBeVisible({ timeout: 20000 });

    // Cai a rede e a pessoa volta pra tela: é o caso que a tela promete
    // atender, não um erro.
    await page.route("**/*", (route) => {
      const r = route.request();
      const p = new URL(r.url()).pathname;
      if (["xhr", "fetch"].includes(r.resourceType()) && CAMINHOS_API.test(p)) return route.abort("failed");
      return route.continue();
    });
    await irPraOuvir(page);

    await expect(page.locator(".ouvir-player")).toBeVisible();
    await expect(page.locator(".erro")).toHaveCount(0);
    await expect(page.locator(".selo-offline")).toBeVisible();
  });

  test("remover apaga a cópia e volta a oferecer a gravação", async ({ page }) => {
    await abrirOuvir(page, { estado: "nada" });
    await page.getByRole("button", { name: "Gerar conversa" }).click();
    await expect(page.locator(".ouvir-player")).toBeVisible({ timeout: 20000 });

    await page.getByRole("button", { name: "Remover" }).click();
    await expect(page.locator(".ouvir-player")).toHaveCount(0);
    await expect(page.locator(".ouvir-vazio-titulo")).toHaveText("Falta gravar neste aparelho");
  });

  test("bloco que falha no meio não joga fora os blocos já pagos", async ({ page }) => {
    // O defeito que este teste segura: os pedaços ficavam numa variável em
    // memória e só iam pro aparelho DEPOIS do último bloco. Falhar no
    // bloco 2 de 3 descartava os dois primeiros -- cuja cota de IA já
    // tinha sido debitada -- e tentar de novo pagava tudo outra vez.
    const ref = await abrirOuvir(page, { estado: "nada" });
    ref.quebrar = 2;
    await page.getByRole("button", { name: "Gerar conversa" }).click();

    await expect(page.locator(".erro")).toBeVisible({ timeout: 20000 });
    expect(ref.blocosPedidos).toEqual([0, 1, 2]);

    // Segunda tentativa, agora com o provedor de pé: só o bloco que
    // faltava pode ir ao servidor.
    ref.quebrar = null;
    ref.blocosPedidos.length = 0;
    await page.getByRole("button", { name: /^(Gerar conversa|Gravar áudio)$/ }).click();

    await expect(page.locator(".ouvir-player")).toBeVisible({ timeout: 20000 });
    expect(ref.blocosPedidos).toEqual([2]);
  });

  test("roteiro reescrito não herda os blocos do antigo", async ({ page }) => {
    // O outro lado da moeda: retomar é bom, retomar o roteiro ERRADO
    // seria um episódio costurado de duas conversas diferentes. Aqui o
    // roteiro é reescrito (neste ou em outro aparelho) depois da falha.
    const ref = await abrirOuvir(page, { estado: "nada" });
    ref.quebrar = 2;
    await page.getByRole("button", { name: "Gerar conversa" }).click();
    await expect(page.locator(".erro")).toBeVisible({ timeout: 20000 });

    ref.quebrar = null;
    ref.versao = "2026-11-06T09:00:00"; // roteiro novo
    ref.blocosPedidos.length = 0;
    await page.getByRole("button", { name: /^(Gerar conversa|Gravar áudio)$/ }).click();

    await expect(page.locator(".ouvir-player")).toBeVisible({ timeout: 20000 });
    expect(ref.blocosPedidos).toEqual([0, 1, 2]);
  });

  test("aparelho sem espaço diz o que fazer, em vez de erro cru", async ({ page }) => {
    // Falhar ao GUARDAR é a única falha que acontece depois de a cota já
    // ter sido gasta. Antes vazava um QuotaExceededError do navegador na
    // cara de quem esperou a geração inteira.
    await abrirOuvir(page, { estado: "nada", semEspaco: true });
    await page.getByRole("button", { name: "Gerar conversa" }).click();

    const erro = page.locator(".erro");
    await expect(erro).toBeVisible({ timeout: 20000 });
    await expect(erro).toContainText("não cabe neste aparelho");
    await expect(erro).toContainText("Libere espaço");
    await expect(erro).not.toContainText("QuotaExceeded");
    // E não finge que deu certo: o player não aparece.
    await expect(page.locator(".ouvir-player")).toHaveCount(0);
  });

  test("sem internet e sem cópia, o botão de gerar fica indisponível", async ({ page }) => {
    await abrirOuvir(page, { estado: "nada", semRede: true });
    await expect(page.getByRole("button", { name: "Gerar conversa" })).toBeDisabled();
    await expect(page.locator(".ouvir-nota-offline")).toContainText("Precisa de internet");
  });
});


/*
 * Fase 3: o áudio guardado no servidor.
 *
 * O áudio inteiro no servidor e nada neste aparelho é o "segundo
 * aparelho". A tela baixa sozinha, sem perguntar (escolha de 27/11/2026:
 * são ~2 MB e quem abre esta tela veio ouvir), e o servidor entrega os
 * blocos guardados sem gastar cota.
 */
test.describe("Ouvir — áudio no servidor", () => {
  test("pede os blocos em MP3", async ({ page }) => {
    const ref = await abrirOuvir(page, { estado: "roteiro" });
    await page.getByRole("button", { name: "Gravar áudio" }).click();
    await expect(page.locator(".ouvir-player")).toBeVisible();
    expect(ref.formatos).toEqual(["mp3", "mp3", "mp3"]);
  });

  test("áudio inteiro no servidor: baixa sozinho e abre o player, sem botão", async ({ page }) => {
    const ref = await abrirOuvir(page, { estado: "roteiro", noServidor: 3 });
    await expect(page.locator(".ouvir-player")).toBeVisible();
    expect(ref.blocosPedidos).toEqual([0, 1, 2]);
    // nunca pediu pra reescrever a conversa (isso, sim, gastaria cota)
    expect(ref.roteirosPedidos.every(q => !q.includes("refazer"))).toBe(true);
  });

  test("enquanto baixa, diz que está baixando (e não gravando)", async ({ page }) => {
    let liberar;
    const segura = new Promise(r => { liberar = r; });
    await page.route(/\/decks\/10\/audio\/bloco\/2/, async (route) => { await segura; await route.fallback(); });
    await abrirOuvir(page, { estado: "roteiro", noServidor: 3 });
    await expect(page.getByRole("heading", { name: "Baixando o áudio…" })).toBeVisible();
    await expect(page.getByText("Gravando a conversa…")).toHaveCount(0);
    liberar();
    await expect(page.locator(".ouvir-player")).toBeVisible();
  });

  test("só parte no servidor: não baixa sozinho, oferece gravar", async ({ page }) => {
    const ref = await abrirOuvir(page, { estado: "roteiro", noServidor: 1 });
    await expect(page.getByRole("button", { name: "Gravar áudio" })).toBeVisible();
    expect(ref.blocosPedidos).toEqual([]);
  });

  test("se baixar falhar, mostra o erro e o botão, sem tentar em laço", async ({ page }) => {
    const ref = await abrirOuvir(page, { estado: "roteiro", noServidor: 3, quebrar: 0 });
    await expect(page.locator(".erro")).toBeVisible();
    await expect(page.getByRole("button", { name: "Gravar áudio" })).toBeVisible();
    await page.waitForTimeout(800);
    expect(ref.blocosPedidos.filter(i => i === 0).length).toBe(1);
  });
});

// Desde 28/11/2026 quem grava é o servidor, sozinho (fila QStash): a tela
// só dá a partida e acompanha. Era o pedido: apagar a tela parava a
// gravação, porque era a tela que pedia bloco por bloco.
test.describe("Ouvir — gravação no servidor", () => {
  // A tela pergunta a cada 4s; folga pra uma ou duas perguntas.
  const ACOMPANHA = { timeout: 10000 };

  test("gerar só dá a partida: não pede bloco nenhum e diz que pode sair", async ({ page }) => {
    const ref = await abrirOuvir(page, { estado: "nada", segundoPlano: true });
    await page.getByRole("button", { name: "Gerar conversa" }).click();

    await expect(page.getByRole("heading", { name: "Gravando a conversa…" })).toBeVisible();
    await expect(page.getByText("Escrevendo o roteiro…")).toBeVisible();
    await expect(page.getByText(/Pode sair desta tela/)).toBeVisible();
    await page.waitForTimeout(500);
    expect(ref.blocosPedidos).toEqual([]);
    expect(ref.roteirosPedidos).toEqual([]); // o roteiro também é escrito lá
  });

  test("a barra anda conforme o servidor grava, e no fim o player abre sozinho", async ({ page }) => {
    const ref = await abrirOuvir(page, { estado: "roteiro", segundoPlano: true });
    await page.getByRole("button", { name: "Gravar áudio" }).click();
    await expect(page.getByText("Trecho 0 de 3")).toBeVisible();

    ref.noServidor = 2;
    await expect(page.getByText("Trecho 2 de 3")).toBeVisible(ACOMPANHA);
    expect(ref.blocosPedidos).toEqual([]); // ainda gravando: nada desce

    ref.noServidor = 3;
    ref.gravacao = null; // terminou
    await expect(page.locator(".ouvir-player")).toBeVisible(ACOMPANHA);
    expect(ref.blocosPedidos).toEqual([0, 1, 2]); // desceu do servidor, como na fase 3
  });

  test("voltar à tela com a gravação em curso mostra o progresso, sem botão", async ({ page }) => {
    await abrirOuvir(page, { estado: "roteiro", segundoPlano: true, noServidor: 1,
                             gravacao: { status: "gravando", erro: null, etapa: "audio" } });
    await expect(page.getByText("Trecho 1 de 3")).toBeVisible();
    await expect(page.getByRole("button", { name: /Gravar|Gerar/ })).toHaveCount(0);
  });

  test("gravação que parou mostra o motivo e deixa continuar", async ({ page }) => {
    const ref = await abrirOuvir(page, { estado: "roteiro", segundoPlano: true, noServidor: 1,
      gravacao: { status: "erro", erro: "O Google não está deixando gravar agora.", etapa: null } });
    await expect(page.locator(".erro")).toHaveText("O Google não está deixando gravar agora.");
    await page.getByRole("button", { name: "Gravar áudio" }).click();
    await expect(page.getByText("Trecho 1 de 3")).toBeVisible();
    expect(ref.gravarPedidos).toEqual([""]); // continua; não manda reescrever
  });

  test("gravar de novo não baixa os blocos da conversa velha", async ({ page }) => {
    // Os 3 blocos velhos ainda estão no servidor enquanto a conversa nova
    // é escrita. Baixá-los traria de volta o áudio que a pessoa mandou refazer.
    const ref = await abrirOuvir(page, { estado: "roteiro", segundoPlano: true, noServidor: 3 });
    await expect(page.locator(".ouvir-player")).toBeVisible(); // baixou o atual, como sempre
    const antes = ref.blocosPedidos.length;

    // "Gravar" em "Gravar de novo", embaixo do player (o mesmo regravar do aviso de atrasado).
    await page.locator(".ouvir-acoes").getByRole("button", { name: "Gravar", exact: true }).click();
    await expect(page.getByText("Escrevendo o roteiro…")).toBeVisible();
    expect(ref.gravarPedidos).toEqual(["?refazer=true"]);
    await page.waitForTimeout(5000); // uma volta de acompanhamento
    expect(ref.blocosPedidos.length).toBe(antes);
    await expect(page.locator(".ouvir-player")).toHaveCount(0);
  });

  test("servidor sem fila: a tela grava como antes, bloco a bloco", async ({ page }) => {
    const ref = await abrirOuvir(page, { estado: "nada", segundoPlano: false });
    await page.getByRole("button", { name: "Gerar conversa" }).click();
    await expect(page.locator(".ouvir-player")).toBeVisible({ timeout: 20000 });
    expect(ref.gravarPedidos).toEqual([""]);
    expect(ref.blocosPedidos).toEqual([0, 1, 2]);
  });
});
