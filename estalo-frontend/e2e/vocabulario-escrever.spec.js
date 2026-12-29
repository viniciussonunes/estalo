/**
 * Vocabulário, fase 2 (19/12/2026): escrever a palavra na lacuna da frase.
 *
 * O que estes testes seguram (ver FrenteEscrever em pages/Vocabulario.jsx):
 *   - card "escrever": frase em português + frase em inglês com um campo no
 *     lugar da palavra; a palavra em si não aparece antes de conferir;
 *   - igual, erro de digitação e forma de dicionário são conferidos no
 *     aparelho, sem chamar a IA; o resto vai pro POST /conferir;
 *   - depois de conferir, um dos 4 botões vem sugerido e o Enter usa ele;
 *     sem a IA, a pessoa escolhe (nada sugerido);
 *   - errou ou não soube: escreve a palavra certa na lacuna antes de as
 *     notas aparecerem (29/12/2026);
 *   - card "ouvir" (22/12/2026): o app fala a frase em inglês e a pessoa
 *     digita o que ouviu; a tradução só aparece depois; devagar conta como
 *     ajuda; sem voz no aparelho, vira o card de escrever.
 *
 * Não depende do backend: a API é simulada aqui.
 */
import { test, expect } from "@playwright/test";

const CAMINHOS_API = /^\/(auth|folders|decks|cards|study|notificacoes|vocabulario)(\/|$)/;
const DECK = {
  id: 77, title: "Inglês — Trabalho", description: null, folder_id: null, formato: "vocabulario",
  created_at: "2026-12-01T00:00:00", total_cards: 3, memorization_pct: 0,
};
const ACTUALLY = {
  card_id: 1, palavra: "actually", traducao: "na verdade", fala: "ÉK·tchu·a·li", classe: "advérbio",
  frase: { en: "The system is **actually** made of a dozen repositories.", pt: "Na verdade, o sistema é feito de uma dúzia de repositórios." },
  alerta: null, combina: [], nova: false, modo: "escrever",
};
const ROLL_OUT = {
  card_id: 2, palavra: "roll out", traducao: "liberar aos poucos, lançar", fala: "RÔL ÁUT", classe: "verbo",
  frase: { en: "They **rolled out** the feature to all users yesterday.", pt: "Eles liberaram a funcionalidade para todos ontem." },
  alerta: null, combina: [], nova: false, modo: "escrever",
};
const EVENTUALLY = {
  card_id: 3, palavra: "eventually", traducao: "com o tempo", fala: "i·VÉN·tchu·a·li", classe: "advérbio",
  frase: { en: "The job will **eventually** finish.", pt: "O processo vai acabar terminando." },
  alerta: null, combina: [], nova: false, modo: "escrever",
};
const PREVISAO = { 1: 600, 2: 2 * 86400, 3: 9 * 86400, 4: 20 * 86400 };

function tokenFalso() {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "1", exp: 9999999999 })}.assinatura-de-teste`;
}

async function abrir(page, { fila, conferir = null } = {}) {
  const ref = { respostas: [], conferidos: [] };
  await page.route("**/*", async (route) => {
    const req = route.request();
    const p = new URL(req.url()).pathname;
    if (!["xhr", "fetch"].includes(req.resourceType()) || !CAMINHOS_API.test(p)) return route.continue();
    const json = (c, status = 200) => route.fulfill({ status, contentType: "application/json", body: JSON.stringify(c) });
    if (p === "/auth/me") return json({ id: 1, email: "estudante@estalo.dev" });
    if (p === "/folders") return json([]);
    if (p === "/decks") return json([DECK]);
    if (p === "/notificacoes") return json({ revisoes: { total: 0, criticos: 0 }, itens: [] });
    if (p === "/study/streak") return json({ current_streak: 0, longest_streak: 0 });
    if (p === `/vocabulario/decks/${DECK.id}/proximo`) {
      const contadores = { novas: 0, aprendendo: 0, revisar: fila.length };
      if (!fila.length) return json({ concluido: true, motivo: "sem_cards", contadores });
      return json({ concluido: false, card: fila[0], previsao: PREVISAO, contadores });
    }
    if (p === `/vocabulario/decks/${DECK.id}/conferir`) {
      ref.conferidos.push(req.postDataJSON());
      if (conferir === "erro") return json({ detail: "A IA está indisponível agora." }, 503);
      return json(conferir);
    }
    const resposta = p.match(/^\/study\/cards\/(\d+)\/answer$/);
    if (resposta) {
      ref.respostas.push({ card: Number(resposta[1]), ...req.postDataJSON() });
      fila.shift();
      return json({ card_id: Number(resposta[1]), interval: 2, ease_factor: 2.5, repetitions: 1,
        next_due: "2026-12-21T15:00:00", status: "validando", difficulty_usada: 3 });
    }
    return json({});
  });
  await page.goto("/login");
  await page.evaluate((t) => {
    localStorage.setItem("estalo_token", t);
    localStorage.setItem("estalo_ultimo_usuario", JSON.stringify({ id: 1, email: "estudante@estalo.dev" }));
  }, tokenFalso());
  await page.goto("/");
  await page.getByText(DECK.title).first().click();
  await page.getByRole("button", { name: "Revisar palavras" }).click();
  await expect(page).toHaveURL(/\/deck\/77\/vocabulario$/);
  return ref;
}

const campo = (page) => page.getByRole("textbox", { name: "Palavra que falta" });
const copia = (page) => page.getByRole("textbox", { name: "Escreva a palavra certa" });
const sugerida = (page) => page.locator(".vc-nota-sugerida");

test("card de escrever: frase em português, lacuna em inglês, e a palavra escondida", async ({ page }) => {
  await abrir(page, { fila: [ACTUALLY] });
  await expect(page.getByText("Escrever · Português → Inglês")).toBeVisible();
  await expect(page.locator(".vc-esc-pt mark")).toHaveText("Na verdade");
  await expect(page.locator(".vc-esc-en")).toContainText("The system is");
  await expect(page.locator(".vc-esc-en")).toContainText("made of a dozen repositories.");
  await expect(campo(page)).toBeFocused();
  await expect(page.getByText("actually")).toHaveCount(0);
  await expect(page.locator(".vc-notas")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Conferir" })).toBeDisabled();
  // Número digitado no campo é texto, não atalho de nota.
  await campo(page).fill("1");
  await expect(page.locator(".vc-notas")).toHaveCount(0);
});

test("resposta igual: certo na hora, sem IA, Bom sugerido e o Enter usa ele", async ({ page }) => {
  const ref = await abrir(page, { fila: [ACTUALLY, EVENTUALLY] });
  await campo(page).fill(" Actually. ");
  await campo(page).press("Enter");
  await expect(page.locator(".vc-esc-res.certo")).toContainText("Certo");
  await expect(page.locator(".vc-esc-inteira b")).toHaveText("actually");
  await expect(page.locator(".vc-fala-forte")).toHaveText("ÉK");
  await expect(sugerida(page)).toContainText("Bom");
  await expect(page.getByText("Corrigido pela IA")).toHaveCount(0);
  await page.keyboard.press("Enter");
  await expect(page.locator(".vc-esc-en")).toContainText("The job will");
  expect(ref.conferidos).toHaveLength(0);
  expect(ref.respostas).toEqual([expect.objectContaining({ card: 1, quality: 4 })]);
  await expect(campo(page)).toHaveValue("");
});

test("erro de digitação e forma de dicionário: quase, na hora, Difícil sugerido", async ({ page }) => {
  const ref = await abrir(page, { fila: [EVENTUALLY, ROLL_OUT] });
  await campo(page).fill("eventualy");
  await page.getByRole("button", { name: "Conferir" }).click();
  await expect(page.locator(".vc-esc-res.quase")).toContainText("Só a grafia");
  await expect(page.locator(".vc-esc-diff u")).toHaveText("l");
  await expect(sugerida(page)).toContainText("Difícil");
  await page.keyboard.press("Enter");

  await campo(page).fill("roll out");
  await campo(page).press("Enter");
  await expect(page.locator(".vc-esc-res.quase")).toContainText("Nesta frase a forma é rolled out");
  expect(ref.conferidos).toHaveLength(0);
  expect(ref.respostas[0]).toMatchObject({ card: 3, quality: 3 });
});

test("resposta diferente vai à IA, que explica; errado sugere Errei", async ({ page }) => {
  const ref = await abrir(page, {
    fila: [ACTUALLY],
    conferir: { veredito: "errado", explicacao: "Currently é atualmente; actually é na verdade.", aceita: "" },
  });
  await campo(page).fill("currently");
  await campo(page).press("Enter");
  await expect(page.locator(".vc-esc-res.errado")).toContainText("Não é essa");
  await expect(page.locator(".vc-esc-res s")).toHaveText("currently");
  await expect(page.getByText("Currently é atualmente; actually é na verdade.")).toBeVisible();
  await expect(page.getByText("Corrigido pela IA")).toBeVisible();
  await copia(page).fill("actually");
  await expect(sugerida(page)).toContainText("Errei");
  expect(ref.conferidos).toEqual([{
    card_id: 1, resposta: "currently", frase_en: ACTUALLY.frase.en, frase_pt: ACTUALLY.frase.pt, modo: "escrever",
  }]);
  // Dá pra escolher outra nota que não a sugerida.
  await page.keyboard.press("2");
  await expect.poll(() => ref.respostas).toEqual([expect.objectContaining({ card: 1, quality: 3 })]);
});

test("palavra curta diferente não passa como grafia: 'up' no lugar de 'out' vai à IA", async ({ page }) => {
  const ref = await abrir(page, {
    fila: [ROLL_OUT],
    conferir: { veredito: "errado", explicacao: "Roll up é enrolar.", aceita: "" },
  });
  await campo(page).fill("rolled up");
  await campo(page).press("Enter");
  await expect(page.getByText("Roll up é enrolar.")).toBeVisible();
  expect(ref.conferidos).toHaveLength(1);
});

test("outra palavra com uma letra de diferença vai à IA; espaço sobrando é só grafia", async ({ page }) => {
  const thought = {
    ...ACTUALLY, card_id: 4, palavra: "thought", traducao: "achei",
    frase: { en: "I **thought** the build was broken.", pt: "Achei que a build estava quebrada." },
  };
  const bottleneck = {
    ...ACTUALLY, card_id: 5, palavra: "bottleneck", traducao: "gargalo",
    frase: { en: "The database became the main **bottleneck**.", pt: "O banco virou o principal gargalo." },
  };
  const ref = await abrir(page, {
    fila: [thought, bottleneck],
    conferir: { veredito: "errado", explicacao: "Though é embora.", aceita: "" },
  });
  // "though" é uma palavra de verdade, não erro de digitação de "thought".
  await campo(page).fill("though");
  await campo(page).press("Enter");
  await expect(page.getByText("Though é embora.")).toBeVisible();
  expect(ref.conferidos).toHaveLength(1);
  await copia(page).fill("thought");
  await expect(sugerida(page)).toContainText("Errei");
  await page.keyboard.press("Enter");

  await campo(page).fill("bottle neck");
  await campo(page).press("Enter");
  await expect(page.locator(".vc-esc-res.quase")).toContainText("Só a grafia");
  expect(ref.conferidos).toHaveLength(1);
});

test("sinônimo aceito pela IA: certo com a explicação", async ({ page }) => {
  await abrir(page, {
    fila: [ACTUALLY],
    conferir: { veredito: "certo", explicacao: "In fact serve; a palavra estudada era actually.", aceita: "in fact" },
  });
  await campo(page).fill("in fact");
  await campo(page).press("Enter");
  await expect(page.locator(".vc-esc-res.certo")).toContainText("In fact serve");
  await expect(sugerida(page)).toContainText("Bom");
});

test("dica mostra a primeira letra, e acerto com dica sugere Difícil", async ({ page }) => {
  await abrir(page, { fila: [ROLL_OUT] });
  await page.getByRole("button", { name: "Dica" }).click();
  await expect(page.locator(".vc-esc-dica")).toHaveText("r _ _ _ _ _   _ _ _");
  await expect(page.getByRole("button", { name: "Dica" })).toBeDisabled();
  await expect(campo(page)).toBeFocused();
  await campo(page).fill("rolled out");
  await campo(page).press("Enter");
  await expect(sugerida(page)).toContainText("Difícil");
});

test("não sei mostra a resposta e sugere Errei", async ({ page }) => {
  const ref = await abrir(page, { fila: [ACTUALLY] });
  await page.getByRole("button", { name: "Não sei" }).click();
  await expect(page.locator(".vc-esc-res")).toContainText("Era esta");
  await copia(page).fill("actually");
  await expect(page.locator(".vc-esc-inteira b")).toHaveText("actually");
  await expect(sugerida(page)).toContainText("Errei");
  await page.keyboard.press("Enter");
  await expect.poll(() => ref.respostas).toEqual([expect.objectContaining({ card: 1, quality: 1 })]);
  expect(ref.conferidos).toHaveLength(0);
});

test("errou: só segue depois de escrever a palavra certa na lacuna", async ({ page }) => {
  const ref = await abrir(page, { fila: [ROLL_OUT, ACTUALLY], conferir: { veredito: "errado", explicacao: "Launch é lançar de uma vez.", aceita: "" } });
  await campo(page).fill("launched");
  await campo(page).press("Enter");
  await expect(page.locator(".vc-esc-res.errado")).toContainText("Launch é lançar de uma vez.");
  await expect(page.locator(".vc-esc-certa")).toContainText("rolled out");
  await expect(copia(page)).toBeFocused();
  await expect(page.locator(".vc-notas")).toHaveCount(0);

  // Nem Enter, nem atalho de nota fora do campo passam por cima.
  await copia(page).press("Enter");
  await copia(page).blur();
  await page.keyboard.press("1");
  await page.keyboard.press("Enter");
  await page.waitForTimeout(200);
  expect(ref.respostas).toHaveLength(0);

  await copia(page).pressSequentially("rollo");
  await expect(copia(page)).toHaveAttribute("aria-invalid", "true");
  await expect(page.getByText("Confira as letras")).toBeVisible();
  await copia(page).fill("");
  await copia(page).pressSequentially("Rolled out");
  await expect(page.locator(".vc-esc-inteira b")).toHaveText("rolled out");
  await expect(sugerida(page)).toContainText("Errei");
  await page.keyboard.press("Enter");
  await expect(page.locator(".vc-esc-pt mark")).toHaveText("Na verdade");
  expect(ref.respostas).toEqual([expect.objectContaining({ card: 2, quality: 1 })]);

  // O card seguinte começa do zero.
  await page.getByRole("button", { name: "Não sei" }).click();
  await expect(copia(page)).toHaveValue("");
  await expect(page.locator(".vc-notas")).toHaveCount(0);
});

test("escrever a certa: acento e hífen que o teclado não tem não prendem ninguém", async ({ page }) => {
  await abrir(page, { fila: [{ ...ACTUALLY, palavra: "naïve", frase: { en: "It is a **naïve‑looking** plan.", pt: "É um plano ingênuo." } }] });
  await page.getByRole("button", { name: "Não sei" }).click();
  await copia(page).fill("naive looking");
  await expect(sugerida(page)).toContainText("Errei");
});

test("no celular, escrever a palavra certa cabe na tela", async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 640 });
  await abrir(page, { fila: [ROLL_OUT] });
  await page.getByRole("button", { name: "Não sei" }).click();
  await expect(copia(page)).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test("IA fora do ar: mostra a frase certa e a pessoa escolhe a nota", async ({ page }) => {
  const ref = await abrir(page, { fila: [ACTUALLY], conferir: "erro" });
  await campo(page).fill("really");
  await campo(page).press("Enter");
  await expect(page.locator(".vc-esc-res")).toContainText("Confira você");
  await expect(page.locator(".vc-esc-res")).toContainText("A IA está indisponível agora.");
  await expect(page.locator(".vc-esc-inteira b")).toHaveText("actually");
  await expect(sugerida(page)).toHaveCount(0);
  await page.keyboard.press("Enter");
  await page.waitForTimeout(300);
  expect(ref.respostas).toHaveLength(0);
  await page.getByRole("button", { name: /Bom/ }).click();
  await expect.poll(() => ref.respostas).toEqual([expect.objectContaining({ card: 1, quality: 4 })]);
});

test("card de ler continua igual quando o servidor não manda escrever", async ({ page }) => {
  await abrir(page, { fila: [{ ...ACTUALLY, modo: "ler" }] });
  await expect(page.locator(".vc-palavra")).toHaveText("actually");
  await expect(campo(page)).toHaveCount(0);
});

test("no celular, o card de escrever cabe na tela sem rolar de lado", async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await abrir(page, { fila: [ROLL_OUT] });
  await expect(campo(page)).toBeVisible();
  const larguras = await page.evaluate(() => [document.documentElement.scrollWidth, window.innerWidth]);
  expect(larguras[0]).toBeLessThanOrEqual(larguras[1]);
  await campo(page).fill("rolled out");
  await campo(page).press("Enter");
  const notas = page.locator(".vc-notas .nota");
  const caixas = await Promise.all([0, 3].map((i) => notas.nth(i).boundingBox()));
  expect(Math.abs(caixas[0].y - caixas[1].y)).toBeLessThan(2);
  const depois = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
  expect(depois).toBe(true);
});


// ─── Ouvir (ditado) ─────────────────────────────────────────────────────────
// A voz do aparelho é trocada por um gravador: o teste vê o que seria falado.
async function gravarFalas(page, { semVoz = false } = {}) {
  await page.addInitScript((sem) => {
    if (sem) {
      delete window.speechSynthesis;
      delete Window.prototype.speechSynthesis;
      return;
    }
    window.__falas = [];
    const s = window.speechSynthesis;
    s.speak = (u) => window.__falas.push({ texto: u.text, velocidade: Math.round(u.rate * 100) / 100 });
    s.cancel = () => {};
  }, semVoz);
}
const falas = (page) => page.evaluate(() => window.__falas);
const ouvido = (page) => page.getByRole("textbox", { name: "Palavra que você ouviu" });
const OUVIR_ACTUALLY = { ...ACTUALLY, modo: "ouvir" };
const FRASE_FALADA = "The system is actually made of a dozen repositories.";

test("card de ouvir: fala a frase sozinho, mostra a lacuna e esconde a tradução", async ({ page }) => {
  await gravarFalas(page);
  await abrir(page, { fila: [OUVIR_ACTUALLY] });
  await expect(page.getByText("Ouvir · Inglês")).toBeVisible();
  await expect(page.locator(".vc-esc-en")).toContainText("The system is");
  await expect(ouvido(page)).toBeFocused();
  await expect.poll(() => falas(page)).toEqual([{ texto: FRASE_FALADA, velocidade: 0.9 }]);
  await expect(page.getByText(ACTUALLY.frase.pt)).toHaveCount(0);
  await expect(page.locator(".vc-esc-pt")).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Dica" })).toHaveCount(0);
  await page.getByRole("button", { name: "Ouvir a frase" }).click();
  await expect.poll(async () => (await falas(page)).length).toBe(2);
});

test("ouvir devagar conta como ajuda: acerto sugere Difícil, e a tradução aparece depois", async ({ page }) => {
  await gravarFalas(page);
  const ref = await abrir(page, { fila: [OUVIR_ACTUALLY] });
  await page.getByRole("button", { name: "🐢 Devagar" }).click();
  await expect(page.getByRole("button", { name: "🐢 Devagar" })).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await falas(page)).at(-1)).toEqual({ texto: FRASE_FALADA, velocidade: 0.6 });
  await expect(ouvido(page)).toBeFocused();
  await ouvido(page).fill("actually");
  await ouvido(page).press("Enter");
  await expect(page.locator(".vc-esc-res.certo")).toContainText("Certo");
  await expect(page.getByText(ACTUALLY.frase.pt)).toBeVisible();
  await expect(page.getByRole("button", { name: "🔊 Ouvir de novo" })).toBeVisible();
  await expect(sugerida(page)).toContainText("Difícil");
  expect(ref.conferidos).toHaveLength(0);
});

test("ouvir: palavra diferente vai à IA como ditado; não entendi mostra o que foi dito", async ({ page }) => {
  await gravarFalas(page);
  const ref = await abrir(page, {
    fila: [OUVIR_ACTUALLY, { ...OUVIR_ACTUALLY, card_id: 3, palavra: "eventually", frase: EVENTUALLY.frase }],
    conferir: { veredito: "quase", explicacao: "Faltou o ly no final do som.", aceita: "" },
  });
  await ouvido(page).fill("actual");
  await ouvido(page).press("Enter");
  await expect(page.locator(".vc-esc-res.quase")).toContainText("Faltou o ly no final do som.");
  await expect(sugerida(page)).toContainText("Difícil");
  expect(ref.conferidos).toEqual([expect.objectContaining({ card_id: 1, resposta: "actual", modo: "ouvir" })]);
  await page.keyboard.press("Enter");

  await page.getByRole("button", { name: "Não entendi" }).click();
  await expect(page.locator(".vc-esc-res")).toContainText("Foi dito");
  await copia(page).fill("eventually");
  await expect(page.locator(".vc-esc-inteira b")).toHaveText("eventually");
  await expect(sugerida(page)).toContainText("Errei");
});

test("sem voz no aparelho, o card de ouvir vira o de escrever", async ({ page }) => {
  await gravarFalas(page, { semVoz: true });
  const ref = await abrir(page, {
    fila: [OUVIR_ACTUALLY],
    conferir: { veredito: "quase", explicacao: "Really é realmente.", aceita: "really" },
  });
  await expect(page.getByText("Escrever · Português → Inglês")).toBeVisible();
  await expect(page.locator(".vc-esc-pt mark")).toHaveText("Na verdade");
  await campo(page).fill("really");
  await campo(page).press("Enter");
  await expect(page.locator(".vc-esc-res.quase")).toBeVisible();
  expect(ref.conferidos).toEqual([expect.objectContaining({ modo: "escrever" })]);
});

test("não posso ouvir agora: vira escrever, fica quieto nos próximos e dá para voltar", async ({ page }) => {
  await gravarFalas(page);
  const ref = await abrir(page, {
    fila: [OUVIR_ACTUALLY, { ...OUVIR_ACTUALLY, card_id: 3, palavra: "eventually", frase: EVENTUALLY.frase }],
  });
  await expect.poll(async () => (await falas(page)).length).toBe(1);
  await page.getByRole("button", { name: "🐢 Devagar" }).click();
  await ouvido(page).fill("actua");
  await page.getByRole("button", { name: "Não posso ouvir agora" }).click();

  await expect(page.getByText("Escrever · Português → Inglês")).toBeVisible();
  await expect(page.locator(".vc-esc-pt mark")).toHaveText("Na verdade");
  await expect(page.locator(".vc-esc-dica")).toHaveCount(0);
  await expect(campo(page)).toHaveValue("actua");
  await expect(campo(page)).toBeFocused();
  await expect(page.getByText("Sem áudio por 1 hora")).toBeVisible();

  const antes = (await falas(page)).length;
  await campo(page).fill("actually");
  await campo(page).press("Enter");
  await expect(page.locator(".vc-esc-res.certo")).toBeVisible();
  await expect(sugerida(page)).toContainText("Bom");
  await page.keyboard.press("Enter");
  await expect(page.locator(".vc-esc-pt")).toContainText("O processo vai acabar terminando.");
  await page.waitForTimeout(500);
  expect((await falas(page)).length).toBe(antes);
  expect(ref.respostas).toHaveLength(1);

  await page.getByRole("button", { name: "Voltar a ouvir" }).click();
  await expect(page.getByText("Ouvir · Inglês")).toBeVisible();
  await expect(page.getByText("Sem áudio por 1 hora")).toHaveCount(0);
  await expect.poll(async () => (await falas(page)).at(-1).texto).toBe("The job will eventually finish.");
});

test("sem áudio acaba sozinho depois de 1 hora", async ({ page }) => {
  await gravarFalas(page);
  await page.addInitScript(() => localStorage.setItem("estalo:vocabulario:sem-som-ate", String(Date.now() - 1000)));
  await abrir(page, { fila: [OUVIR_ACTUALLY] });
  await expect(page.getByText("Ouvir · Inglês")).toBeVisible();
});
