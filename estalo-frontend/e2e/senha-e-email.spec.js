/**
 * Esqueci minha senha e confirmar o email. A API é simulada aqui; os
 * limites do código (validade, erros, envios) são testados no backend.
 */
import { test, expect } from "@playwright/test";
import { emailSugerido } from "../src/emailSugerido.js";

const CAMINHOS_API = /^\/(auth|folders|decks|cards|study|notificacoes)(\/|$)/;
const EU = { id: 1, email: "ana@estalo.dev", created_at: "2026-03-05T14:20:00", cards_por_sessao: 15 };
const RECUSA = "Código incorreto ou vencido. Confira o email mais recente.";

function tokenFalso() {
  const b64 = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${b64({ alg: "HS256", typ: "JWT" })}.${b64({ sub: "1", exp: 9999999999 })}.assinatura-de-teste`;
}

/** Servidor de mentira; o código certo é 482913. Devolve os pedidos de /auth. */
async function simular(page, { eu = EU, envioFalha = false } = {}) {
  const pedidos = [];
  let usuario = { ...eu };
  await page.route("**/*", async (route) => {
    const req = route.request();
    const url = new URL(req.url());
    const p = url.pathname;
    if (!["xhr", "fetch"].includes(req.resourceType()) || !CAMINHOS_API.test(p)) return route.continue();
    const json = (c, s = 200) => route.fulfill({ status: s, contentType: "application/json", body: JSON.stringify(c) });
    const vazio = () => route.fulfill({ status: 204 });
    const tipo = req.headers()["content-type"] ?? "";
    const corpo = tipo.includes("json") ? req.postDataJSON() : null;
    if (p.startsWith("/auth/") && req.method() === "POST") pedidos.push({ p: p + url.search, corpo });

    if (p === "/auth/esqueci" || p === "/auth/confirmar-email/enviar") {
      return envioFalha ? json({ detail: "Não conseguimos enviar o email agora. Tente de novo mais tarde." }, 503) : vazio();
    }
    if (p === "/auth/esqueci/conferir") return corpo.codigo === "482913" ? vazio() : json({ detail: RECUSA }, 400);
    if (p === "/auth/esqueci/trocar" || p === "/auth/login") return json({ access_token: tokenFalso(), token_type: "bearer" });
    if (p === "/auth/register") return json(usuario, 201);
    if (p === "/auth/confirmar-email") {
      if (corpo.codigo !== "482913") return json({ detail: RECUSA }, 400);
      usuario = { ...usuario, pedir_confirmacao: false, confirmar_ate: null };
      return json(usuario);
    }
    if (p === "/auth/corrigir-email") {
      if (corpo.senha !== "uma senha boa") return json({ detail: "Senha incorreta." }, 400);
      usuario = { ...usuario, email: corpo.email };
      return json(usuario);
    }
    if (p === "/auth/me") return json(usuario);
    if (p === "/folders" || p === "/decks") return json([]);
    if (p === "/study/streak") return json({ current_streak: 0, longest_streak: 0 });
    return json({});
  });
  await page.goto("/login");
  return pedidos;
}

async function logado(page, opcoes) {
  const pedidos = await simular(page, opcoes);
  await page.evaluate((t) => localStorage.setItem("estalo_token", t), tokenFalso());
  await page.goto("/");
  await expect(page.locator(".primeiro-uso")).toBeVisible();
  return pedidos;
}

const botao = (page, name) => page.getByRole("button", { name, exact: true });
const campoCodigo = (page) => page.getByLabel("Código de 6 números");

test.describe("Esqueci minha senha", () => {
  test("do pedido até entrar, com o código colado do email", async ({ page }) => {
    const pedidos = await simular(page);
    await page.getByPlaceholder("voce@email.com").fill("ana@estalo.dev");
    await botao(page, "Esqueci minha senha").click();
    // O email já digitado vem junto.
    await expect(page.getByPlaceholder("voce@email.com")).toHaveValue("ana@estalo.dev");
    await botao(page, "Enviar código").click();

    await expect(campoCodigo(page)).toBeFocused();
    await expect(campoCodigo(page)).toHaveAttribute("autocomplete", "one-time-code");
    await campoCodigo(page).fill("111111");
    await botao(page, "Continuar").click();
    await expect(page.getByRole("alert")).toHaveText(RECUSA);

    await campoCodigo(page).fill("482 913");
    await expect(campoCodigo(page)).toHaveValue("482913");
    await botao(page, "Continuar").click();

    const senha = page.getByLabel("Nova senha", { exact: true });
    await senha.fill("curta");
    await botao(page, "Salvar e entrar").click();
    await expect(page.getByRole("alert")).toContainText("8 caracteres");
    await senha.fill("uma senha nova boa");
    await botao(page, "Salvar e entrar").click();

    await expect(page.locator(".primeiro-uso")).toBeVisible();
    expect(pedidos.at(-1)).toEqual({
      p: "/auth/esqueci/trocar",
      corpo: { email: "ana@estalo.dev", codigo: "482913", senha_nova: "uma senha nova boa" },
    });
  });

  test("código incompleto nem vai ao servidor, e pedir outro espera 30 s", async ({ page }) => {
    await page.clock.install();
    const pedidos = await simular(page);
    await botao(page, "Esqueci minha senha").click();
    await page.getByPlaceholder("voce@email.com").fill("ana@estalo.dev");
    await botao(page, "Enviar código").click();
    await campoCodigo(page).fill("12");
    await botao(page, "Continuar").click();
    await expect(page.getByRole("alert")).toHaveText("O código tem 6 números.");
    expect(pedidos.map((x) => x.p)).toEqual(["/auth/esqueci"]);

    await expect(page.getByRole("button", { name: /Enviar de novo em/ })).toBeDisabled();
    await page.clock.runFor(31_000);
    await botao(page, "Enviar outro código").click();
    await expect(page.getByRole("status").filter({ hasText: "outro código" })).toBeVisible();
    await expect(campoCodigo(page)).toHaveValue("");
    expect(pedidos.map((x) => x.p)).toEqual(["/auth/esqueci", "/auth/esqueci"]);
  });

  test("se o email não sai, a frase aparece e a pessoa continua no pedido", async ({ page }) => {
    await simular(page, { envioFalha: true });
    await botao(page, "Esqueci minha senha").click();
    await page.getByPlaceholder("voce@email.com").fill("ana@estalo.dev");
    await botao(page, "Enviar código").click();
    await expect(page.getByRole("alert")).toContainText("Não conseguimos enviar o email");
    await botao(page, "Voltar").click();
    await expect(botao(page, "Esqueci minha senha")).toBeVisible();
  });
});

test.describe("Confirmar o email", () => {
  const NOVA = { ...EU, pedir_confirmacao: true, confirmar_ate: "2026-03-05" };

  test("quem cria a conta entra na hora, já com o código a caminho", async ({ page }) => {
    const pedidos = await simular(page, { eu: NOVA });
    await botao(page, "Criar conta").click();
    await page.getByPlaceholder("voce@email.com").fill("ana@estalo.dev");
    await page.locator(".campo-senha input").fill("uma senha boa");
    await botao(page, "Criar conta e entrar").click();
    await expect(page.locator(".primeiro-uso")).toBeVisible();
    expect(pedidos.map((x) => x.p)).toContain("/auth/confirmar-email/enviar");

    await botao(page, "Confirmar agora").click();
    await campoCodigo(page).fill("482913");
    await botao(page, "Confirmar").click();
    await expect(page.locator(".aviso-confirmar")).toHaveCount(0);
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("envio que falha não impede de criar a conta", async ({ page }) => {
    await simular(page, { eu: NOVA, envioFalha: true });
    await botao(page, "Criar conta").click();
    await page.getByPlaceholder("voce@email.com").fill("ana@estalo.dev");
    await page.locator(".campo-senha input").fill("uma senha boa");
    await botao(page, "Criar conta e entrar").click();
    await expect(page.locator(".primeiro-uso")).toBeVisible();
    await botao(page, "Confirmar agora").click();
    await expect(page.locator(".toast-global")).toContainText("Não conseguimos enviar");
    await expect(page.getByRole("dialog")).toHaveCount(0);
  });

  test("conta antiga vê o prazo, também na área da conta", async ({ page }) => {
    await logado(page, { eu: { ...EU, pedir_confirmacao: true, confirmar_ate: "2099-01-10" } });
    await expect(page.locator(".aviso-confirmar")).toContainText("A partir de 10/01, a IA só funciona");
    await page.goto("/conta");
    await expect(page.locator(".aviso-confirmar")).toBeVisible();
  });

  test("sem pedido do servidor, nada aparece", async ({ page }) => {
    await logado(page);
    await expect(page.locator(".aviso-confirmar")).toHaveCount(0);
  });

  test("cabe no celular", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await logado(page, { eu: NOVA });
    await botao(page, "Confirmar agora").click();
    await campoCodigo(page).fill("482913");
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    const c = await campoCodigo(page).evaluate((e) => [e.scrollWidth, e.clientWidth]);
    expect(c[0], "os 6 números cabem no campo").toBeLessThanOrEqual(c[1]);
  });
});

test.describe("Email digitado errado", () => {
  const ERRADA = { ...EU, email: "ana@gmial.com", pedir_confirmacao: true, confirmar_ate: "2026-03-05" };
  const sugestao = (page) => page.getByRole("button", { name: /Você quis dizer/ });

  test("corrige pelo aviso, com a sugestão e a senha, e confirma", async ({ page }) => {
    const pedidos = await logado(page, { eu: ERRADA });
    await expect(page.locator(".aviso-confirmar")).toContainText("ana@gmial.com");
    await botao(page, "Confirmar agora").click();
    await botao(page, "Não é esse email? Corrigir").click();
    const dialogo = page.getByRole("dialog", { name: "Corrigir o email" });
    await expect(dialogo.getByLabel("Email certo")).toBeFocused();
    await sugestao(page).click();
    await expect(dialogo.getByLabel("Email certo")).toHaveValue("ana@gmail.com");
    await expect(sugestao(page)).toHaveCount(0);

    const senha = dialogo.getByLabel("Sua senha do Estalo", { exact: true });
    await senha.fill("outra");
    await botao(page, "Salvar e enviar código").click();
    await expect(page.getByRole("alert")).toHaveText("Senha incorreta.");
    await senha.fill("uma senha boa");
    await botao(page, "Salvar e enviar código").click();

    await expect(page.locator(".auth-ok")).toContainText("Email corrigido");
    await expect(page.getByRole("dialog")).toContainText("Mandamos um código para ana@gmail.com");
    expect(pedidos.slice(-2)).toEqual([
      { p: "/auth/corrigir-email", corpo: { email: "ana@gmail.com", senha: "uma senha boa" } },
      { p: "/auth/confirmar-email/enviar", corpo: null },
    ]);
    await campoCodigo(page).fill("482913");
    await botao(page, "Confirmar").click();
    await expect(page.locator(".aviso-confirmar")).toHaveCount(0);
  });

  test("se o código não sai, a correção vale e dá pra pedir outro na hora", async ({ page }) => {
    await logado(page, { eu: ERRADA });
    await botao(page, "Confirmar agora").click();
    await botao(page, "Não é esse email? Corrigir").click();
    await page.route("**/auth/confirmar-email/enviar*", (r) => r.fulfill({
      status: 503, contentType: "application/json", body: JSON.stringify({ detail: "Não conseguimos enviar o email agora." }),
    }));
    await page.getByLabel("Email certo").fill("ana@gmail.com");
    await page.getByLabel("Sua senha do Estalo", { exact: true }).fill("uma senha boa");
    await botao(page, "Salvar e enviar código").click();
    await expect(page.getByRole("alert")).toContainText("Email corrigido, mas o código não saiu.");
    await expect(page.getByRole("dialog")).toContainText("ana@gmail.com");
    await expect(botao(page, "Enviar outro código")).toBeEnabled();
  });

  test("sugere no cadastro, não no login, e dá pra ignorar", async ({ page }) => {
    const pedidos = await simular(page);
    await page.getByPlaceholder("voce@email.com").fill("ana@gmial.com");
    await page.waitForTimeout(800);
    await expect(sugestao(page)).toHaveCount(0);
    await botao(page, "Criar conta").click();
    await expect(sugestao(page)).toBeVisible();
    await page.locator(".campo-senha input").fill("uma senha boa");
    await botao(page, "Criar conta e entrar").click();
    await expect(page.locator(".primeiro-uso")).toBeVisible();
    expect(pedidos.find((x) => x.p === "/auth/register").corpo.email).toBe("ana@gmial.com");
  });

  test("só sugere quando é um deslize de um endereço conhecido", () => {
    for (const d of ["gmial.com", "gmai.com", "gmaill.com", "gnail.com", "gmail.con", "gmail.co", "Gmail.cm"]) {
      expect(emailSugerido(`ana@${d}`), d).toBe("ana@gmail.com");
    }
    expect(emailSugerido("ana@hotmial.com")).toBe("ana@hotmail.com");
    for (const e of ["ana@gmail.com", "ana@mail.com", "ana@email.com", "ana@ymail.com", "ana@yahoo.com.br",
      "ana@yahoo.com.ar", "ana@empresa.com.br", "ana@", "ana", "", "a@b@gmial.com"]) {
      expect(emailSugerido(e), e).toBe("");
    }
  });

  test("cabe no celular", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 640 });
    await logado(page, { eu: { ...ERRADA, email: "ana.maria.de.souza.albuquerque@gmial.com" } });
    await botao(page, "Confirmar agora").click();
    await botao(page, "Não é esse email? Corrigir").click();
    await expect(sugestao(page)).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(320);
    const m = await page.locator(".modal-painel").evaluate((e) => [e.scrollWidth, e.clientWidth]);
    expect(m[0]).toBeLessThanOrEqual(m[1]);
  });
});
